import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = path => readFileSync(join(root, path), 'utf8')
const manifest = path => JSON.parse(read(path))
const pkg = manifest('package.json')
const claude = manifest('.claude-plugin/marketplace.json')
const codex = manifest('.agents/plugins/marketplace.json')
const plugin = manifest('plugin.json')
const cursor = manifest('.cursor-plugin/plugin.json')

test('Caferati catalogs and portable manifests agree on the published skill', () => {
  for (const catalog of [claude, codex]) {
    assert.equal(catalog.name, 'caferati')
    assert.deepEqual(catalog.plugins.map(entry => entry.name), [pkg.name])
  }
  for (const entry of [claude.plugins[0], plugin, cursor]) {
    assert.equal(entry.name, pkg.name)
    assert.equal(entry.version, pkg.version)
    assert.equal(entry.license, pkg.license)
    assert.equal('git+' + entry.repository + '.git', pkg.repository.url)
    assert.equal(entry.description, plugin.description)
  }
  assert.equal(plugin.extensions['com.openai'].requires_local_executor, true)
  assert.equal(codex.plugins[0].policy.installation, 'AVAILABLE')
})

test('every installer uses the same skill and Claude never adds the CLI bin directory to PATH', () => {
  const entry = claude.plugins[0]
  assert.equal(entry.source, './skills')
  assert.equal(entry.strict, false)
  assert.deepEqual(entry.skills, ['./' + pkg.name])
  assert.deepEqual(codex.plugins[0].source, { source: 'local', path: './' })
  const skill = join('skills', pkg.name, 'SKILL.md')
  assert.equal(join(entry.source, entry.skills[0], 'SKILL.md'), skill)
  const folders = readdirSync(join(root, 'skills'), { withFileTypes: true })
    .filter(file => file.isDirectory()).map(file => file.name)
  assert.deepEqual(folders, [pkg.name])
  assert.ok(pkg.files.includes('skills'))
  assert.match(read(skill), /^---\nname: creative-figma\ndescription: .+\n---/)
  assert.equal(plugin.skills, undefined)
  assert.equal(cursor.skills, undefined)
})

test('README installation commands match the public repository and plugin selector', () => {
  const readme = read('README.md')
  const repo = plugin.repository.replace('https://github.com/', '')
  const selector = pkg.name + '@' + codex.name
  for (const line of [
    'claude plugin marketplace add ' + repo,
    'claude plugin install ' + selector,
    'codex plugin marketplace add ' + repo,
    'codex plugin add ' + selector,
    'npx skills add ' + repo + ' --skill ' + pkg.name + ' -a cursor'
  ]) assert.ok(readme.split('\n').includes(line), line)
})
