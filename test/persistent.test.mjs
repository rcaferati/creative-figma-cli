import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryHome } from './support/home.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { simulate } from './support/driver.mjs'
import { parse } from '../src/commands.mjs'
import { initialize, paths, ready } from '../src/local.mjs'
import { present, run } from '../src/main.mjs'
import { start } from '../src/session.mjs'
import { reuse } from '../src/socket.mjs'

const title = ['--title', 'Last Light']
const pair = ['pair', ...title, '--persistent']
const read = ['read', ...title]

function setup(t, options = {}) {
  const { root, cleanup } = temporaryHome('cf-')
  initialize(root)
  const driver = simulate(root, options)
  driver.document.fileKey = undefined
  const launch = job => start(job, { root, driver, number: 0, idle: options.idle ?? 15000,
    pairing: 15000, claimTimeout: 5000, onError: options.onError })
  const cli = (...args) => run(parse(args), { root, driver, launch, number: 0 })
  t.after(async () => {
    try { await cli('end-reads') } catch { /* may have closed under test */ }
    await Promise.all(driver.plugins)
    cleanup()
  })
  return { root, cli, driver, p: paths(root) }
}

// Exercise the stdin handoff from a second process while the simulated worker owns the socket.
function firstRead(root, code) {
  const bin = fileURLToPath(new URL('../bin/creative-figma', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [bin, ...read, '--pair-code', '-'], {
      env: { ...process.env, CREATIVE_FIGMA_HOME: root }, timeout: 15000
    }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin.end(code + '\n')
  }).then(JSON.parse)
}

test('persistent pairing and session flags are explicit and cannot mix bindings', () => {
  const id = randomUUID()
  const session = ['--session', id]
  assert.deepEqual(parse(pair), { action: 'pair', target: { title: title[1] }, persistent: true })
  assert.equal(parse([...read, ...session]).session, id)
  assert.deepEqual(parse(['end-reads', ...session]), { action: 'end-reads', session: id })
  for (const args of [
    [...pair, '--file-key', 'SampleKey'], [...pair, ...session], [...pair, '--persistent'],
    [...read, '--persistent'], [...read, ...session, ...session], ['read', ...session],
    [...read, ...session, '--file-key', 'SampleKey'], [...read, ...session, '--pair-code', '00000000'],
    [...read, ...session, '--once'], ['probe', ...title, ...session], ['init', ...session],
    [...read, '--session', 'malformed'], ['end-reads', '--session', 'malformed']
  ]) assert.throws(() => parse(args), args.join(' '))
})

test('the desktop helper closes after the first verified read and one paired plugin serves later reads', async t => {
  const { cli, driver, p, root } = setup(t)
  const launch = driver.launch
  const panel = [], states = []
  driver.document.showUI = (html, options) => panel.push(options.title)
  driver.document.ui = { postMessage:state => states.push(state) }
  const releases = []
  driver.launch = async options => {
    const desktop = await launch(options)
    return { ...desktop, close() {
      releases.push({ checks: driver.checks, results: driver.endpoints.filter(e => e === '/result').length })
      desktop.close()
    } }
  }
  const pending = await cli(...pair)
  assert.equal(panel.length, 0)
  assert.equal(pending.contentRead, false)
  assert.equal(pending.persistent, true)
  assert.deepEqual(releases, [])
  const first = await firstRead(root, driver.code)
  assert.equal(first.reader, 'persistent')
  assert.equal(first.binding, 'paired-instance')
  assert.equal(first.desktopReleased, true)
  assert.ok(Date.parse(first.expiresAt) > Date.parse(first.observedAt))
  assert.equal(first.read, 1)
  assert.equal(first.data.children[0].name, 'Reference poster')
  assert.deepEqual(releases, [{ checks: 3, results: 1 }])
  assert.ok(driver.dismissed)
  const session = ['--session', first.session]
  for (let n = 2; n <= 6; n++) {
    const receipt = await cli('read', '1:2', ...title, ...session, '--scope', 'text')
    assert.deepEqual(panel, ['Bridge'])
    assert.ok(states.includes('Reading'))
    assert.equal(receipt.session, first.session)
    assert.equal(receipt.reader, 'persistent')
    assert.equal(receipt.binding, 'paired-instance')
    assert.equal(receipt.documentWrites, 0)
    assert.equal(receipt.read, n)
    assert.equal(receipt.expiresAt, first.expiresAt)
    assert.equal(receipt.remainingReads, first.remainingReads - n + 1)
    assert.equal(receipt.reused, true)
    assert.equal(present(receipt).data.texts[0].characters, 'Last Light')
  }
  assert.equal(driver.closed, 0)
  assert.equal(driver.checks, 3)
  assert.equal(driver.endpoints.filter(e => e === '/result').length, 6)
  assert.equal((await cli('end-reads', ...session)).ended, true)
  await Promise.all(driver.plugins)
  assert.equal(driver.closed, 1)
  assert.equal(releases.length, 1)
  assert.equal(existsSync(p.socket), false)
  assert.ok(ready(root))
  await assert.rejects(cli(...read, ...session), /reader-session-unavailable/)
  assert.equal(driver.launches, 1)
})

test('an idle connection can be replaced without pairing, observing or renewing the lease', async t => {
  const polls = []
  const { cli, driver, root } = setup(t, {
    fetch(url, options) {
      if (!url.endsWith('/next')) return
      const { poll, retry } = JSON.parse(options.body)
      if (poll !== undefined) polls.push({ poll, retry })
    }
  })
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  const session = ['--session', first.session]
  const before = await cli('session-status', ...session)
  assert.equal(before.kind, 'reader')
  assert.equal(before.state, 'connected')
  assert.equal(before.writeAuthority, false)
  assert.equal(before.reconnects, 0)
  assert.equal(before.expiresAt, first.expiresAt)
  assert.equal(before.remainingReads, first.remainingReads)
  assert.ok(Date.parse(before.idleExpiresAt) < Date.parse(before.expiresAt))
  for (const action of ['session-status', 'reconnect']) {
    await assert.rejects(cli(action, '--session', randomUUID()), /reader-session-mismatch/)
  }
  // This closes the actual HTTP stream in the disposable worker. The
  // original plugin must retry its poll before the control request returns.
  const after = await cli('reconnect', ...session)
  assert.deepEqual(after, { ...before, reconnects: 1 })
  assert.deepEqual(await cli('session-status', ...session), after)
  assert.deepEqual(polls, [{ poll: 1, retry: false }, { poll: 2, retry: true }])
  assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
  const second = await cli('read', '1:2', ...title, ...session, '--scope', 'text')
  assert.equal(second.read, 2)
  assert.equal(second.session, first.session)
  assert.equal(second.documentWrites, 0)
  assert.equal(second.remainingReads, first.remainingReads - 1)
  assert.equal(second.expiresAt, first.expiresAt)
  assert.equal(present(second).data.texts[0].characters, 'Last Light')
  assert.equal(driver.launches, 1)
  assert.equal(driver.checks, 3)
  assert.equal(driver.endpoints.filter(e => e === '/result').length, 2)
  await cli('end-reads', ...session)
  await assert.rejects(cli('reconnect', ...session), /session-unavailable/)
})

test('reconnecting refuses a changed continuation credential without issuing a read', async t => {
  const { cli, driver, root } = setup(t, {
    fetch(url, options) {
      if (!url.endsWith('/next')) return
      const data = JSON.parse(options.body)
      if (data.retry) {
        data.token = (data.token[0] === 'a' ? 'b' : 'a') + data.token.slice(1)
        options.body = JSON.stringify(data)
      }
    }
  })
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  await assert.rejects(cli('reconnect', '--session', first.session), /invalid-continuation/)
  await Promise.all(driver.plugins)
  assert.equal(driver.closed, 1)
  assert.equal(driver.launches, 1)
  assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
  assert.ok(ready(root))
})

test('idle zoom and page changes survive reconnect and later reads without moving the view', async t => {
  const { cli, driver, root } = setup(t)
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  const session = ['--session', first.session]
  const figma = driver.document
  const [original, other] = figma.root.children
  figma.viewport.zoom++
  const zoom = figma.viewport.zoom
  const status = await cli('reconnect', ...session)
  assert.equal(status.reconnects, 1)
  assert.equal(status.remainingReads, first.remainingReads)
  assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
  assert.equal(present(await cli(...read, ...session)).data.pageId, original.id)
  assert.equal(figma.viewport.zoom, zoom)
  figma.currentPage = other
  other.selection = [other.children[0]]
  figma.viewport.center = { x: 14, y: 20 }
  const view = structuredClone(figma.viewport)
  const index = present(await cli(...read, ...session))
  assert.equal(index.data.pageId, other.id)
  assert.equal(index.data.children[0].id, other.children[0].id)
  assert.equal(index.read, 3)
  assert.equal(index.session, first.session)
  assert.equal(index.expiresAt, first.expiresAt)
  const text = present(await cli('read', '1:2', ...title, ...session, '--scope', 'text'))
  assert.equal(text.data.texts[0].characters, 'Last Light')
  assert.equal(text.documentWrites, 0)
  assert.equal(figma.currentPage, other)
  assert.deepEqual(other.selection, [other.children[0]])
  assert.deepEqual(figma.viewport, view)
  assert.equal(driver.launches, 1)
  assert.equal(driver.checks, 3)
  await cli('end-reads', ...session)
})

test('reconnecting still refuses a changed document identity during an idle interval', async t => {
  const { cli, driver, root } = setup(t)
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  driver.document.root.name = 'Another file'
  await assert.rejects(cli('reconnect', '--session', first.session), /plugin-read-refused/)
  await Promise.all(driver.plugins)
  assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
  assert.equal(driver.launches, 1)
  assert.equal(driver.closed, 1)
  assert.ok(ready(root))
})

test('a missing, wrong or stale session cannot read or close another worker', async t => {
  const { cli, driver, p } = setup(t)
  const other = ['--session', randomUUID()]
  await assert.rejects(cli(...read, ...other), /reader-session-unavailable/)
  assert.equal(driver.launches, 0)
  await cli(...pair)
  await assert.rejects(cli(...read, ...other), /reader-session-mismatch/)
  await assert.rejects(cli(...read), /pairing-required/)
  await assert.rejects(cli(...read, '--pair-code', driver.code, '--once'), /conflicting-session/)
  const first = await cli(...read, '--pair-code', driver.code)
  const session = ['--session', first.session]
  await assert.rejects(cli(...read), /reader-session-required/)
  await assert.rejects(cli(...read, ...other), /reader-session-mismatch/)
  await assert.rejects(cli('read', '--title', 'Another', ...session), /reader-target-mismatch/)
  await assert.rejects(cli('end-reads', ...other), /reader-session-mismatch/)
  const job = parse([...read, ...session])
  for (const command of [
    { ...job, code: driver.code }, { ...job, once: true }, { ...job, persistent: true },
    { ...job, action: 'write' }, { ...job, request: { kind: 'index', script: 'untrusted' } }
  ]) await assert.rejects(reuse(p.socket, command), /conflicting-session|unexpected-options|invalid-reader-session|invalid-read-scope/)
  assert.equal((await cli(...read, ...session)).read, 2)
  assert.equal((await cli('end-reads')).ended, true)
  assert.equal(driver.launches, 1)
  assert.equal(driver.endpoints.filter(e => e === '/result').length, 2)
})

test('failed desktop restoration withholds the first receipt and retires the plugin', async t => {
  const { cli, driver, root, p } = setup(t)
  const launch = driver.launch
  driver.launch = async options => {
    const desktop = await launch(options)
    return { ...desktop, closed: desktop.closed.then(() => { throw new Error('restoration-failed') }) }
  }
  await cli(...pair)
  await assert.rejects(cli(...read, '--pair-code', driver.code), /restoration-failed/)
  assert.equal(driver.endpoints.includes('/result'), true)
  assert.equal(existsSync(join(root, 'reads')), false)
  assert.equal(existsSync(p.socket), false)
  await Promise.all(driver.plugins)
  assert.equal(driver.endpoints.filter(p => p === '/next').length, 2)
  assert.ok(ready(root))
})

test('the original view must hold from pairing through the first read', async t => {
  const { cli, driver, root, p } = setup(t)
  await cli(...pair)
  driver.document.currentPage = driver.document.root.children[1]
  await assert.rejects(cli(...read, '--pair-code', driver.code), /plugin-read-refused/)
  assert.equal(existsSync(join(root, 'reads')), false)
  assert.equal(existsSync(p.socket), false)
  assert.equal(driver.launches, 1)
})

for (const [what, change] of [
  ['a different file key between reads', figma => { figma.fileKey = 'UnexpectedKey' }],
  ['a different root ID between reads', figma => { figma.root.id = '7:1' }],
  ['page navigation during a read', figma => {
    const lookup = figma.getNodeByIdAsync
    figma.getNodeByIdAsync = async id => {
      const node = await lookup(id)
      figma.currentPage = figma.root.children[1]
      return node
    }
  }]
]) test(what + ' retires the reader without replay or evidence', async t => {
  const { cli, driver, root, p } = setup(t)
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  const session = ['--session', first.session]
  change(driver.document)
  await assert.rejects(cli('read', '1:2', ...title, ...session, '--scope', 'text'), /plugin-read-refused/)
  assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
  assert.equal(existsSync(p.socket), false)
  assert.ok(ready(root))
  await assert.rejects(cli(...read, ...session), /reader-session-unavailable/)
  assert.equal(driver.launches, 1)
})

test('the view remains pinned while the host acknowledges a later result', async t => {
  let results = 0
  const { cli, driver, root } = setup(t, {
    fetch(url, options, state) {
      if (url.endsWith('/result') && ++results === 2) state.document.viewport.zoom++
    }
  })
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  await assert.rejects(cli(...read, '--session', first.session), /plugin-read-refused/)
  assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
  assert.equal(results, 2)
  assert.equal(driver.launches, 1)
})

test('a wrong code never produces a persistent reader or evidence', async t => {
  const { cli, driver, root, p } = setup(t)
  await cli(...pair)
  const wrong = driver.code === '00000000' ? '11111111' : '00000000'
  await assert.rejects(cli(...read, '--pair-code', wrong), /pairing-failed/)
  assert.equal(driver.endpoints.includes('/result'), false)
  assert.equal(existsSync(join(root, 'reads')), false)
  assert.equal(existsSync(p.socket), false)
  assert.ok(ready(root))
})

test('idle expiry stops the persistent plugin and invalidates its session', { timeout: 10000 }, async t => {
  const { cli, driver, root, p } = setup(t, { idle: 50 })
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  assert.equal(first.idleTimeoutMs, 50)
  await Promise.all(driver.plugins)
  assert.equal(driver.closed, 1)
  assert.equal(existsSync(p.socket), false)
  assert.ok(ready(root))
  await assert.rejects(cli(...read, '--session', first.session), /reader-session-unavailable/)
  assert.equal(driver.launches, 1)
})

// Hold the third /next before it reaches the server. The first two polls
// deliver the initial read and then wait ten seconds for its idle renewal.
async function renewing(t, idle) {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let polls = 0
  const fixture = setup(t, {
    idle,
    fetch(url) {
      if (url.endsWith('/next') && ++polls === 3) {
        entered.resolve()
        return resume.promise
      }
    }
  })
  const { cli, driver } = fixture
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  await entered.promise
  return { ...fixture, first, resume: resume.resolve }
}

describe('persistent poll renewal', { concurrency: true, timeout: 25000 }, () => {
  test('an idle renewal reads nothing and a request in transit waits for the new poll', async t => {
    const { cli, driver, root, first, resume } = await renewing(t, 20000)
    const session = ['--session', first.session]
    let pending
    try {
      assert.deepEqual(driver.endpoints, ['/claim', '/next', '/result', '/next', '/next'])
      assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
      pending = cli(...read, ...session)
      // A second caller must find the worker occupied before the new poll arrives.
      await assert.rejects(cli('end-reads', '--session', randomUUID()), /reader-busy/)
    } finally { resume() }
    const second = await pending
    assert.equal(second.read, 2)
    assert.equal(second.session, first.session)
    assert.equal(second.expiresAt, first.expiresAt)
    assert.equal(second.remainingReads, first.remainingReads - 1)
    assert.equal(driver.endpoints.filter(e => e === '/result').length, 2)
    assert.equal(driver.launches, 1)
    assert.equal(driver.checks, 3)
  })

  test('idle expiry during renewal waits for the returning poll to stop the plugin', async t => {
    const { cli, driver, root, p, first, resume } = await renewing(t, 11000)
    try {
      const signal = AbortSignal.timeout(4000)
      while (existsSync(p.socket)) await sleep(10, undefined, { signal })
      assert.equal(driver.closed, 0)
    } finally { resume() }
    await Promise.all(driver.plugins)
    assert.equal(driver.endpoints.at(-1), '/stopped')
    assert.equal(driver.closed, 1)
    assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
    assert.ok(ready(root))
    await assert.rejects(cli(...read, '--session', first.session), /reader-session-unavailable/)
  })
})

test('a broken idle poll tears down the worker without replay', { timeout: 10000 }, async t => {
  const controller = new AbortController()
  const stopped = Promise.withResolvers()
  const { cli, driver, root, p } = setup(t, {
    onError: stopped.resolve,
    fetch(url, options) { if (url.endsWith('/next')) options.signal = controller.signal }
  })
  await cli(...pair)
  const first = await cli(...read, '--pair-code', driver.code)
  controller.abort()
  assert.match((await stopped.promise).message, /bridge-disconnected|plugin-read-refused/)
  await Promise.all(driver.plugins)
  assert.equal(driver.closed, 1)
  assert.equal(existsSync(p.socket), false)
  assert.deepEqual(readdirSync(join(root, 'reads')), [first.id])
  assert.ok(ready(root))
  await assert.rejects(cli(...read, '--session', first.session), /reader-session-unavailable/)
  assert.equal(driver.launches, 1)
})

test('ordinary pairing keeps desktop checks and the four-read limit, even with a known session ID', async t => {
  const { cli, driver, p } = setup(t)
  await cli('pair', ...title)
  const first = await cli(...read, '--pair-code', driver.code)
  assert.equal(first.reader, 'reusable')
  await assert.rejects(cli(...read, '--session', first.session), /reader-session-mismatch/)
  assert.equal((await cli(...read)).read, 2)
  assert.equal((await cli(...read)).read, 3)
  assert.equal((await cli(...read)).reader, 'closed')
  assert.equal(driver.checks, 9)
  assert.equal(driver.launches, 1)
  assert.equal(existsSync(p.socket), false)
})
