import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fstatSync, openSync, linkSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { privateAddress, privateDir, privateFile, readPrivate, sameFile, windowsPath, writePrivate } from '../src/private-platform.mjs'
import { record } from '../src/local.mjs'
import { once, read } from '../src/plan.mjs'
import { openSocket, reuse } from '../src/socket.mjs'

const windows = process.platform === 'win32'
function home(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf ')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return privateDir(join(root, 'private home'), true)
}

test('private file identity checks distinguish a missing volume number from a changed file', t => {
  const dir = home(t)
  const file = join(dir, 'first')
  const other = join(dir, 'second')
  writePrivate(file, 'one')
  writePrivate(other, 'two')
  const entry = privateFile(file)
  const fd = openSync(file, 'r')
  try {
    const info = fstatSync(fd)
    assert.equal(sameFile(file, entry, fd, info), true)
    assert.equal(sameFile(other, privateFile(other), fd, info), false)
    assert.equal(sameFile(file, { ...entry, dev: info.dev + 1 }, fd, info), false)
    if (windows) {
      const missing = { ...entry, dev: 0 }
      assert.equal(sameFile(file, missing, fd, info), true)
      assert.equal(sameFile(other, missing, fd, info), false)
    }
  } finally { closeSync(fd) }
})

function share(path, directory = false) {
  if (windows) {
    execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [path, '/grant', '*S-1-5-18:R'],
      { windowsHide: true, stdio: 'ignore' })
  } else chmodSync(path, directory ? 0o750 : 0o640)
}

test('Windows storage accepts local paths with spaces and rejects aliases, alternate streams and traversal', () => {
  assert.equal(windowsPath('D:/Private Folder/Art/'), 'D:\\Private Folder\\Art')
  assert.equal(windowsPath('D:/Édition/✨/𝒜'), 'D:\\Édition\\✨\\𝒜')
  for (const name of ['C:relative', '/root', '\\\\share\\home', '//?/C:/Users/name', 'C:/app/../home',
    'C:/app/..\\folder', 'C:/folder/trail ', 'C:/folder/file.', 'C:/folder/file:metadata', 'C:/nul',
    'C:/aux.js', 'C:/COM1/child', 'C:/bad|char', 'C:/bad\x00name', 'C:/bad\ud800name', 'C:/bad\udc00name']) {
    assert.throws(() => windowsPath(name), /unsafe-private-path/)
  }
})

test('a fresh CLI with uppercase SYSTEMROOT can read the original private ACL and create a private file',
  { skip: !windows && 'Requires Windows PowerShell and NTFS' }, t => {
    const dir = privateDir(join(home(t), 'Édition 𝒜'), true)
    const file = join(dir, 'source.json')
    const copy = join(dir, 'output.json')
    const bytes = randomBytes(32)
    writePrivate(file, bytes, true)
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'SYSTEMROOT'))
    env.SYSTEMROOT = process.env.SystemRoot
    const src = new URL('../src/private-platform.mjs', import.meta.url)
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'import { readPrivate, writePrivate } from ' + JSON.stringify(src.href) + '\n' +
      'writePrivate(process.argv[2], readPrivate(process.argv[1]), true)', file, copy],
    { env, windowsHide: true, timeout: 20000 })
    assert.deepEqual(readPrivate(copy), bytes)
    assert.throws(() => writePrivate(copy, 'overwritten'), { code: 'EEXIST' })
    assert.deepEqual(readPrivate(copy), bytes)
  })

test('private files are exclusive, survive a fresh reader and reject traversal, hardlinks or broad access', t => {
  const dir = home(t)
  const file = join(dir, 'issued.json')
  const value = { operation: randomUUID() }
  once(dir, 'issued.json', value)
  assert.throws(() => once(dir, 'issued.json', {}), /operation-already-used/)
  assert.deepEqual(read(file), value)
  for (const name of ['../escape', '..\\escape', 'receipt.json:stream']) {
    assert.throws(() => once(dir, name, {}), /unsafe-private-path/)
  }
  assert.throws(() => record({ base: dir }, { id: '../outside' }, { data: {} }), /invalid-receipt/)
  const other = join(dir, 'other.json')
  linkSync(file, other)
  assert.throws(() => read(other), /unsafe-private-file/)
  rmSync(other)
  share(file)
  assert.throws(() => read(file), /unsafe-private-file/)
  share(dir, true)
  assert.throws(() => privateDir(dir, true), /unsafe-private-directory/)
  assert.throws(() => writePrivate(other, 'secret'), /unsafe-private-directory/)
  assert(!existsSync(other))
})

test('a symlink or junction is never a private directory or an IPC home', async t => {
  const base = home(t)
  const real = privateDir(join(base, 'real'), true)
  const alias = join(base, 'alias')
  symlinkSync(real, alias, windows ? 'junction' : 'dir')
  assert.throws(() => privateDir(alias), /unsafe-private-directory/)
  await assert.rejects(openSocket(privateAddress(alias), () => ({})), /unsafe-private-directory/)
  assert.deepEqual(readdirSync(real), [])
  if (windows) {
    assert.throws(() => privateDir(join(alias, 'new'), true), /unsafe-private-directory/)
    assert.deepEqual(readdirSync(real), [])
  }
})

test('a competing worker cannot displace the server and a clean shutdown removes its address', async t => {
  const base = home(t)
  const path = privateAddress(base, 'browser.sock')
  assert.notEqual(path, privateAddress(base))
  assert.throws(() => privateAddress(base, '../other.sock'), /unsafe-reader-socket/)
  assert.equal(await reuse(path, {}), null)
  const close = await openSocket(path, x => ({ seen: x.action }))
  try {
    if (windows) {
      const alias = path.replaceAll('\\', '/')
      const credential = readPrivate(path)
      assert.deepEqual(await reuse(alias, { action: 'alias' }), { seen: 'alias' })
      await assert.rejects(openSocket(alias, () => ({})), /worker-already-running/)
      assert.deepEqual(readPrivate(path), credential)
    }
    await assert.rejects(openSocket(path, () => ({})), /worker-already-running/)
    assert.deepEqual(await reuse(path, { action: 'status' }), { seen: 'status' })
  } finally { close() }
  assert.equal(await reuse(path, {}), null)
  assert(!existsSync(path))
})

test('a stale owner can be replaced after a process exits without running shutdown', async t => {
  const path = privateAddress(home(t), 'browser.sock')
  const source = new URL('../src/socket.mjs', import.meta.url)
  execFileSync(process.execPath, ['--input-type=module', '-e',
    'import { openSocket } from ' + JSON.stringify(source.href) + '\n' +
    'await openSocket(process.argv[1], () => ({}))\nprocess.exit(0)', path], { windowsHide: true, timeout: 15000 })
  assert.equal(await reuse(path, {}), null)
  const close = await openSocket(path, () => ({ started: true }))
  try { assert.deepEqual(await reuse(path, {}), { started: true }) } finally { close() }
})

test('an ordinary file never becomes an owner socket or a control credential', async t => {
  const path = privateAddress(home(t), 'browser.sock')
  const data = randomBytes(32)
  writePrivate(path, data)
  for (const options of [{}, { authenticated: true }]) {
    await assert.rejects(openSocket(path, () => ({}), 4096, options), /unsafe-reader-socket/)
    await assert.rejects(reuse(path, {}, options), /unsafe-reader-socket/)
  }
  assert.deepEqual(readFileSync(path), data)
})

test('authenticated IPC rejects a wrong or previous worker key before delivering any job', async t => {
  const path = privateAddress(home(t), 'browser.sock')
  const options = { authenticated: true }
  const jobs = []
  const start = () => openSocket(path, job => ({ count: jobs.push(job) }), 4096, options)
  const send = () => reuse(path, { action: 'status' }, options)
  const stop = await start()
  const previous = readPrivate(path)
  try {
    assert.equal(privateFile(path).size, previous.length)
    writeFileSync(path, Buffer.concat([previous.subarray(0, -32), randomBytes(32)]))
    await assert.rejects(send(), /unsafe-reader-socket/)
    assert.deepEqual(jobs, [])
    writeFileSync(path, previous)
    assert.deepEqual(await send(), { count: 1 })
  } finally { await stop() }
  const close = await start()
  const current = readPrivate(path)
  try {
    assert.notDeepEqual(current, previous)
    writeFileSync(path, previous)
    await assert.rejects(send(), /unsafe-reader-socket/)
    assert.equal(jobs.length, 1)
    writeFileSync(path, current)
    assert.deepEqual(await send(), { count: 2 })
  } finally { close() }
  assert(!existsSync(path))
})
