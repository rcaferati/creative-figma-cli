import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extraReader, temporaryHome } from './support/home.mjs'
import { privateFile } from '../src/private-platform.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { simulate } from './support/driver.mjs'
import { initialize, ready, paths, digest } from '../src/local.mjs'
import { start } from '../src/session.mjs'
import { parse } from '../src/commands.mjs'
import { present, run } from '../src/main.mjs'
import { reason, reuse } from '../src/socket.mjs'

const title = ['--title', 'Last Light']
const keyed = [...title, '--file-key', 'SampleKey']
const read = ['read', '1:2', ...keyed]
const text = [...read, '--scope', 'text']

function setup(t, opts = {}) {
  const { root, cleanup } = temporaryHome('cf-')
  const manifest = initialize(root).manifest
  const driver = simulate(root, opts)
  const launch = job => start(job, { root, driver, number: 0, onError: opts.onError, idle: opts.idle ?? 5000,
    pairing: opts.pairing ?? 5000, claimTimeout: opts.claimTimeout ?? 2500 })
  const cli = (...args) => run(parse(args), { root, driver, launch, number: 0 })
  t.after(async () => {
    try { await cli('end-reads') } catch { /* may have closed under test */ }
    await Promise.all(driver.plugins)
    cleanup()
  })
  return { root, manifest, cli, driver, p: paths(root) }
}

test('local init is idempotent, checks permissions and never takes ownership of another plugin', async t => {
  const { cli, manifest, driver, p, root } = setup(t)
  assert.equal((await cli('init')).manifest, manifest)
  const source = JSON.parse(readFileSync(manifest))
  assert.equal(source.name, 'Creative Figma Bridge')
  assert.deepEqual(source.menu.map(item => item.command), ['read', 'pair'])
  assert.deepEqual(source.networkAccess, { allowedDomains: ['none'], devAllowedDomains: ['http://localhost:47859'] })
  assert.equal((await cli('health')).ready, false)
  assert.equal((await cli('health', ...title)).identityVerified, false)
  assert.equal(driver.launches, 0)
  extraReader(p.code, true)
  assert.throws(() => ready(root), /unsafe-bridge/)
  extraReader(p.code, false)
  writeFileSync(p.code, 'unrelated')
  await assert.rejects(cli('init'), /different-plugin/)
  assert.equal(readFileSync(p.code, 'utf8'), 'unrelated')
})

test('explicit config and aliases reject ambiguity, scripts, implicit selection and unknown actions', async t => {
  const { cli, root, driver } = setup(t)
  const path = join(root, 'target.json')
  writeFileSync(path, JSON.stringify({ title: 'Last Light', fileKey: 'SampleKey', aliases: { poster: '1:2' } }))
  for (const args of [
    ['read', '--config', path, ...title], ['read', 'poster', ...keyed], ['read', ...keyed, '--scope', 'text'],
    [...read, '--script', 'foo'], [...read, '--scope', 'write'], [...read, ...title],
    ['read', 'selection', ...title], ['read'], ['explore'], ['promote'], ['pair', ...keyed]
  ]) assert.throws(() => parse(args))
  assert.equal(reason(new Error('pairing-required')), 'pairing-required')
  assert.equal(reason(new Error('do not expose a path')), 'local-operation-failed')
  assert.equal(driver.launches, 0)
  const receipt = await cli('read', 'poster', '--config', path, '--once')
  assert.equal(receipt.request.target, '1:2')
  assert.equal(receipt.reader, 'closed')
})

test('real bridge script through localhost and private socket matches separate read, verifies files, retires after four', async t => {
  const { cli, driver, p } = setup(t)
  const original = JSON.stringify(driver.document.root)
  const fresh = await cli(...text, '--once')
  const index = await cli('read', ...keyed)
  const pooled = await cli(...text)
  assert.deepEqual(present(pooled).data, present(fresh).data)
  assert.equal(present(pooled).data.texts[0].characters, 'Last Light')
  assert.equal(present(index).data.children[0].name, 'Reference poster')
  assert.notEqual(fresh.session, pooled.session)
  assert.equal(pooled.session, index.session)
  assert.equal(pooled.read, 2)
  assert.equal(pooled.binding, 'plugin-key')
  if (process.platform === 'win32') privateFile(p.socket)
  else assert.equal(statSync(p.socket).mode & 0o777, 0o600)
  const layers = await cli(...read)
  const render = await cli(...read, '--scope', 'render')
  assert.equal(layers.read, 3)
  assert.equal(render.read, 4)
  assert.equal(render.reader, 'closed')
  for (const [name, info] of Object.entries(render.files)) {
    const file = join(render.directory, name)
    assert.equal(info.sha256, digest(readFileSync(file)))
    if (process.platform === 'win32') privateFile(file)
    else assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  assert.ok(render.files['render.png'])
  assert.equal(driver.launches, 2)
  assert.equal(driver.checks, 12)
  assert.equal(driver.endpoints.filter(e => e === '/result').length, 5)
  assert.equal(existsSync(p.socket), false)
  assert.doesNotMatch(readFileSync(p.code, 'utf8'), /SampleKey|ticket|Last Light/)
  assert.equal(JSON.stringify(driver.document.root), original)
  assert.deepEqual(await cli('end-reads'), { ended: false })
})

test('unverified probe returns no content and missing keys never fall back to title', async t => {
  const { cli, driver, root } = setup(t)
  driver.document.fileKey = undefined
  const probe = await cli('probe', ...keyed)
  assert.deepEqual(probe, { desktopKey: 'unavailable', pluginKey: 'unavailable',
    binding: 'unverified', verified: false, contentRead: false })
  await assert.rejects(cli('read', ...title), /pairing-required/)
  await assert.rejects(cli(...text), /pairing-required/)
  assert.ok(!driver.endpoints.includes('/result'))
  assert.equal(existsSync(join(root, 'reads')), false)
  assert.ok(ready(root))
})

test('a restricted file key getter still permits a content-free diagnostic', async t => {
  const { cli, driver } = setup(t)
  Object.defineProperty(driver.document, 'fileKey', { get() { throw new Error('unavailable') } })
  assert.equal((await cli('probe', ...keyed)).binding, 'unverified')
  assert.equal(driver.endpoints.includes('/result'), false)
})

test('matching desktop key can corroborate a keyless plugin, conflicting plugin key always wins', async t => {
  const { cli, driver } = setup(t, { desktopKey: 'matching' })
  driver.document.fileKey = undefined
  assert.equal((await cli(...read, '--once')).binding, 'desktop-key')
  driver.document.fileKey = 'Copy123'
  await assert.rejects(cli(...read), /document-mismatch/)
})

test('same-title duplicate between preflight and plugin claim, wrong document and interrupted dispatch all fail closed', async t => {
  for (const change of [
    s => { s.document.fileKey = 'Copy123' },
    s => { s.document.root.name = 'Other' },
    () => { throw new Error('dispatch-interrupted') }
  ]) {
    const { cli, driver, root } = setup(t, { beforeDispatch: change })
    await assert.rejects(cli(...read), /document-mismatch|plugin-context-mismatch|dispatch-interrupted/)
    assert.equal(driver.endpoints.includes('/result'), false)
    assert.ok(ready(root))
  }
})

test('pairing binds one instance only, never leaks the code, and cannot outlive explicit shutdown', async t => {
  const { cli, driver, p } = setup(t)
  driver.document.fileKey = undefined
  const answer = await cli('pair', ...title)
  assert.equal(answer.contentRead, false)
  assert.match(driver.code, /^\d{8}$/)
  assert.equal(JSON.stringify(answer).includes(driver.code), false)
  assert.equal(readFileSync(p.code, 'utf8').includes(driver.code), false)
  const result = await cli('read', ...title, '--pair-code', driver.code)
  assert.equal(result.binding, 'paired-instance')
  assert.ok(driver.dismissed)
  assert.equal((await cli('read', '1:2', ...title)).read, 2)
  assert.equal((await cli('end-reads')).ended, true)
  await assert.rejects(cli('read', ...title, '--pair-code', driver.code), /pairing-required/)
  assert.equal(driver.launches, 1)
})

test('paired reader keeps the staged file stable from dispatch through the final stop', async t => {
  // Replacing even an identical file can trigger a development plugin reload.
  function snapshot() {
    const { ino, mtimeNs } = statSync(p.code, { bigint: true })
    return { ino, mtimeNs, hash: digest(readFileSync(p.code)) }
  }
  let staged, stopping
  const { cli, driver, p } = setup(t, {
    beforeDispatch() { staged = snapshot() },
    fetch(url) { if (url.endsWith('/stopped')) stopping = snapshot() }
  })
  driver.document.fileKey = undefined
  const idle = snapshot()
  await cli('pair', ...title)
  assert.notEqual(staged.hash, idle.hash)
  assert.deepEqual(snapshot(), staged)
  await cli('read', ...title, '--pair-code', driver.code)
  assert.deepEqual(snapshot(), staged)
  await cli('read', '1:2', ...title)
  assert.deepEqual(snapshot(), staged)
  await cli('end-reads')
  assert.deepEqual(stopping, staged)
  assert.equal(snapshot().hash, idle.hash)
})

// The worker removes its endpoint before the final plugin stop handshake
// resets the entry. Wait for both, including on a loaded Windows runner.
async function waitForShutdown({ p, root }) {
  const deadline = performance.now() + 5000
  while (performance.now() < deadline) {
    if (!existsSync(p.socket)) {
      try { ready(root); break } catch (error) {
        if (error.message !== 'bridge-not-idle') throw error
      }
    }
    await sleep(10)
  }
  assert.ok(!existsSync(p.socket))
  assert.ok(ready(root))
}

test('a wrong code rejects the first read and closes the session', async t => {
  // Give the Windows ACL checks and authenticated pipe handshake the
  // normal pairing window. This case must fail on the code, not expiry.
  const { cli, driver, p, root } = setup(t)
  await cli('pair', ...title)
  const wrong = driver.code === '00000000' ? '11111111' : '00000000'
  await assert.rejects(cli('read', ...title, '--pair-code', wrong), /pairing-failed/)
  assert.ok(!existsSync(p.socket))
  assert.ok(ready(root))
  assert.ok(!driver.endpoints.includes('/result'))
})

test('expiry prevents the first read and closes the session', async t => {
  const reader = setup(t, { pairing: 90 })
  const { cli, driver } = reader
  await cli('pair', ...title)
  await waitForShutdown(reader)
  await assert.rejects(cli('read', ...title, '--pair-code', driver.code), /pairing-required/)
  assert.ok(!driver.endpoints.includes('/result'))
})

test('reader socket rejects unrecognized fields, scripts, wrong targets and independent launches', async t => {
  const { cli, p, driver } = setup(t)
  await cli(...read)
  for (const command of [
    { action: 'write' }, { action: 'probe', target: { title: 'Last Light' } },
    { ...parse(text), request: { kind: 'index', script: 'untrusted' } }
  ]) await assert.rejects(reuse(p.socket, command), /unsupported-command|read-only-session|invalid-read-scope/)
  await assert.rejects(cli('read', '--title', 'Another'), /reader-target-mismatch/)
  await assert.rejects(cli(...read, '--once'), /end-reads-before-once/)
  assert.equal((await cli(...text)).read, 2)
  assert.equal(driver.launches, 1)
})

test('concurrent callers cannot interrupt, replace or replay a busy request', async t => {
  const { cli, driver } = setup(t)
  await cli('read', ...keyed)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const lookup = driver.document.getNodeByIdAsync
  driver.document.getNodeByIdAsync = async id => {
    entered.resolve()
    await resume.promise
    return lookup(id)
  }
  const pending = cli(...text)
  await entered.promise
  try {
    await assert.rejects(cli(...text), /reader-busy/)
    await assert.rejects(cli('end-reads'), /reader-busy/)
  } finally { resume.resolve() }
  assert.equal((await pending).read, 2)
  assert.equal(driver.launches, 1)
  assert.equal(driver.endpoints.filter(e => e === '/result').length, 2)
})

test('a forged read receipt or reply from another step releases no files', async t => {
  for (const invalidate of [
    data => { data.id = 'stale' },
    data => { data.result.layers[0].id = '9:9' }
  ]) {
    const { cli, root } = setup(t, {
      async fetch(url, options) {
        if (!url.endsWith('/result')) return
        const data = JSON.parse(options.body)
        invalidate(data)
        options.body = JSON.stringify(data)
      }
    })
    await assert.rejects(cli(...read), /unexpected-bridge-message|invalid-read-evidence/)
    assert.equal(existsSync(join(root, 'reads')), false)
  }
})

test('context changes and desktop takeover interrupt an active read with no automatic replay', async t => {
  const { cli, driver } = setup(t)
  await cli(...read)
  driver.document.viewport.zoom++
  await assert.rejects(cli(...text), /plugin-read-refused/)
  await cli(...read)
  driver.document.getNodeByIdAsync = async () => {
    driver.takeover()
    return driver.document.currentPage.children[0]
  }
  await assert.rejects(cli(...text), /desktop-context-lost/)
  assert.equal(driver.launches, 2)
})

test('loss of desktop context retires an idle paired reader and reports the interruption', { timeout: 5000 }, async t => {
  const stopped = Promise.withResolvers()
  const { cli, root, p, driver } = setup(t, { onError: stopped.resolve })
  driver.document.fileKey = undefined
  await cli('pair', ...title)
  const args = ['read', ...title, '--pair-code', driver.code]
  const first = await cli(...args)
  assert.equal(first.reader, 'reusable')
  driver.takeover()
  assert.equal(reason(await stopped.promise), 'desktop-context-lost')
  assert.ok(ready(root))
  assert.equal(existsSync(p.socket), false)
  await assert.rejects(cli(...args), /pairing-required/)
  assert.equal(driver.launches, 1)
  assert.equal(driver.endpoints.filter(e => e === '/result').length, 1)
})

test('no evidence is released if the final independent desktop check fails', async t => {
  const { cli, driver, root } = setup(t, {
    check(state) { if (state.checks === 3) throw new Error('context-interrupted') }
  })
  await assert.rejects(cli(...read), /context-interrupted/)
  assert.equal(driver.endpoints.includes('/result'), true)
  assert.equal(existsSync(join(root, 'reads')), false)
})

test('claim timeout, idle shutdown and invalid receiver credentials leave no active registration', async t => {
  const { cli: missing, root } = setup(t, { noPlugin: true, claimTimeout: 60 })
  await assert.rejects(missing(...read), /bridge-timeout/)
  assert.ok(ready(root))
  let status
  const reader = setup(t, {
    idle: 50,
    async fetch(url) {
      if (url.endsWith('/claim')) status = (await fetch(url.replace('localhost', '127.0.0.1'), {
        method: 'POST', headers: { 'X-Creative-Figma': 'wrong' }, body: '{}'
      })).status
    }
  })
  await reader.cli(...read)
  assert.equal(status, 403)
  await waitForShutdown(reader)
})
