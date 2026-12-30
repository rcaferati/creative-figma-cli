import test from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { skillCommand } from '../src/skill.mjs'
import { parse } from '../src/commands.mjs'
import { privateDir, privateFile } from '../src/private-platform.mjs'

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'creative-skill-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

const install = dir => skillCommand(['install', '--dir', dir])

test('the recovery examples parse as keyed children reads of the held page', () => {
  for (const path of [skillCommand([]).path, new URL('../docs/recovery.md',import.meta.url)]) {
    const line = readFileSync(path,'utf8').split('\n').find(s => s.includes('appendPageId') && s.includes('--scope children'))
    const sample = line.split('`').find(s => s.includes('--scope children'))
    const args = sample.replace(/^creative-figma /,'').replace(/["$]/g,'').split(' ')
    const values = {PAGE_ID:'18:2', TITLE:'Example', KEY:'ExpectedFile'}
    const job = parse(args.map(s => values[s] ?? s))
    assert.equal(job.action,'read')
    assert.deepEqual(job.request,{kind:'children',target:'18:2'})
    assert.equal(job.target.fileKey,values.KEY)
  }
})

test('the bundled skill is self-contained and keeps creative work and approval separate', () => {
  const info = skillCommand([])
  assert.equal(info.status, 'packaged')
  assert.equal(info.name, 'creative-figma')
  assert.equal(info.path, join(info.directory, 'SKILL.md'))
  const source = readFileSync(info.path, 'utf8')
  assert.match(source, /^---\r?\nname: creative-figma\r?\ndescription: .+\r?\n---\r?\n/)
  for (const phrase of ['Maximize expressive freedom. Minimize uncertainty about the consequences of actions.',
    'creative-figma guide', '--from-node', '--blank', 'draw(api, page, options, check)',
    'without relaunching the plugin', 'resident hold --resident "$RESIDENT"', 'creativeHoldUntil',
    'resident release --resident "$RESIDENT"', 'A hold grants no write authority', 'actual Figma measurements',
    'Never approve your own proposal', 'creative-figma context', 'creative-figma reconcile',
    'creative-figma apply', 'creative-figma auth status', 'Autonomous', 'Scoped', 'Manual']) {
    assert.ok(source.includes(phrase), phrase)
  }
  assert.doesNotMatch(source, /--auto-import|--apply|new recipe (?:needs|requires) fresh pairing/i)
})

test('an explicit local root receives one private copy and repeated installs are read-only', t => {
  const base = fixture(t)
  const literal = 'skills $(echo harmless) with spaces'
  const root = join(base, literal)
  mkdirSync(root)
  const copy = install(root)
  assert.deepEqual(copy, { name: 'creative-figma', directory: join(root, 'creative-figma'),
    path: join(root, 'creative-figma', 'SKILL.md'), status: 'installed' })
  assert.deepEqual(readdirSync(base), [literal])
  assert.deepEqual(readdirSync(root), [copy.name])
  assert.deepEqual(readdirSync(copy.directory), ['SKILL.md'])
  assert.deepEqual(readFileSync(copy.path), readFileSync(skillCommand([]).path))
  const before = lstatSync(copy.path)
  if (process.platform === 'win32') {
    privateDir(copy.directory)
    privateFile(copy.path)
  } else {
    assert.equal(lstatSync(copy.directory).mode & 0o077, 0)
    assert.equal(before.mode & 0o077, 0)
  }
  assert.deepEqual(install(root), { ...copy, status: 'unchanged' })
  assert.equal(lstatSync(copy.path).ino, before.ino)
  assert.equal(lstatSync(copy.path).mtimeMs, before.mtimeMs)
})

test('ambiguous options and missing or invalid roots have no effects', t => {
  const root = fixture(t)
  for (const args of [['install'], ['--dir', root], ['install', '--dir'], ['delete', '--dir', root],
    ['install', '--dir', root, '--force'], ['install', '--dir', root, '--dir', root]]) {
    assert.throws(() => skillCommand(args), /unexpected-options/)
  }
  for (const dir of ['', ' ', '--force', root + '\n', root + '/missing/..', join(root, 'missing')]) {
    assert.throws(() => install(dir), /invalid-skill-directory/)
  }
  assert.deepEqual(readdirSync(root), [])
})

test('never merge with or overwrite an existing local skill', t => {
  const root = fixture(t)
  const dir = join(root, 'creative-figma')
  mkdirSync(dir)
  assert.throws(() => install(root), /skill-conflict/)
  assert.deepEqual(readdirSync(dir), [])
  const path = join(dir, 'SKILL.md')
  const edited = Buffer.alloc(lstatSync(skillCommand([]).path).size, 65)
  writeFileSync(path, edited)
  assert.throws(() => install(root), /skill-conflict/)
  assert.deepEqual(readFileSync(path), edited)
})

test('reject directory links at every level including Windows junctions', t => {
  const base = fixture(t)
  const outside = join(base, 'outside')
  const nested = join(outside, 'nested')
  mkdirSync(nested, { recursive: true })
  const alias = join(base, 'alias')
  symlinkSync(outside, alias, 'junction')
  const root = join(base, 'root')
  mkdirSync(root)
  symlinkSync(outside, join(root, 'creative-figma'), 'junction')
  for (const dir of [alias, join(alias, 'nested'), root]) {
    assert.throws(() => install(dir), /unsafe-skill-path/)
  }
  assert.deepEqual(readdirSync(outside), ['nested'])
  assert.deepEqual(readdirSync(nested), [])
})

test('reject a linked skill file even with identical contents', t => {
  const base = fixture(t)
  const copy = install(fixture(t))
  const dir = join(base, 'creative-figma')
  mkdirSync(dir)
  const linked = join(dir, 'SKILL.md')
  try { symlinkSync(copy.path, linked) } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM')
      return t.skip('Windows has not granted file symlink creation to this user')
    throw error
  }
  assert.throws(() => install(base), /unsafe-skill-path/)
  assert.ok(lstatSync(linked).isSymbolicLink())
})
