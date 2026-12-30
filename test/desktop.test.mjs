import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { health, importBridge, launch, restartHealth, routeHealth, setupTitle } from '../desktop/mac.mjs'
import { compiledHelper } from '../desktop/swift-helper.mjs'
import { initialize } from '../src/local.mjs'

const target = { title: 'Poster study', fileKey: 'File123' }
const manifest = '/private/Example Folder/bridge/manifest.json'

// Test the real launcher protocol without invoking Accessibility or Figma.
function desktop() {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  const writes = []
  child.stdin.on('data', chunk => writes.push(chunk.toString()))
  const calls = []
  const runtime = {
    platform: 'darwin',
    compiledHelper: async () => ({ cache: 'hit', executable: () => '/cache/helper' }),
    spawn(executable, args, options) {
      calls.push({ executable, args, options })
      return child
    }
  }
  const raw = chunk => child.stdout.write(chunk)
  const send = line => raw(line + '\n')
  const finish = (code = 0) => {
    child.stdout.end()
    child.emit('close', code)
  }
  return { runtime, calls, writes, send, raw, finish, ended: () => child.stdin.writableEnded }
}

test('passive probe returns diagnostics without launching a command or exposing target arguments', async () => {
  const d = desktop()
  const response = health(target, d.runtime)
  await tick()
  assert.deepEqual(d.calls[0].args, ['Health'])
  assert.equal(d.calls[0].options.shell, false)
  assert.deepEqual(d.writes, [JSON.stringify(target) + '\n'])
  const status = { ready: false, reportingRequired: true, reason: 'tab-unavailable' }
  d.send('HEALTH ' + JSON.stringify(status))
  d.finish()
  assert.deepEqual(await response, { ...status, cache: 'hit' })
})

test('unbound health can inspect prerequisites but a plugin launch still needs a target', async () => {
  const d = desktop()
  const pending = health({}, d.runtime)
  await tick()
  assert.deepEqual(d.calls[0].args, ['Health'])
  assert.deepEqual(d.writes, ['{"title":""}\n'])
  const status = { ready: false, inactive: true, registered: true, selected: false, reason: 'target-required' }
  d.send('HEALTH ' + JSON.stringify(status))
  d.finish()
  assert.deepEqual(await pending, { ...status, cache: 'hit' })
  await assert.rejects(launch({ onReady() {} }, d.runtime), { code: 'invalid-target' })
  assert.equal(d.calls.length, 1)
})

test('import sends just the manifest over a private pipe and waits for a clean helper exit', async () => {
  const d = desktop()
  let settled = false
  const request = importBridge({ manifest }, d.runtime)
    .then(result => { settled = true; return result })
  await tick()
  assert.deepEqual(d.calls, [{ executable: '/cache/helper', args: ['Import'],
    options: { detached: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] } }])
  assert.deepEqual(d.writes, [JSON.stringify({ title: '', manifest }) + '\n'])
  d.send('IMPORTED')
  await tick()
  assert.equal(settled, false)
  d.finish()
  assert.deepEqual(await request, { imported: true })
  assert.equal(d.writes.length, 1)
})

test('an explicit import target is pinned on stdin, with no keys or session fields', async () => {
  const d = desktop()
  const request = importBridge({ manifest, ...target, command: 'Pair' }, d.runtime)
  await tick()
  assert.deepEqual(d.calls[0].args, ['Import'])
  assert.deepEqual(d.writes, [JSON.stringify({ title: target.title, manifest }) + '\n'])
  d.send('IMPORTED')
  d.finish()
  assert.deepEqual(await request, { imported: true })
})

test('import rejects invalid manifest paths and cannot run via the plugin command channel', async () => {
  const d = desktop()
  for (const path of [undefined, null, 123, '', 'bridge/manifest.json', '/other/manifest.json',
    '/bridge/code.js', '/tmp/../bridge/manifest.json', '/tmp//bridge/manifest.json',
    '/tmp/bridge/manifest.json\n', '/tmp/\0/bridge/manifest.json', '/tmp/\u0085/bridge/manifest.json']) {
    await assert.rejects(importBridge({ manifest: path }, d.runtime), { code: 'invalid-manifest' })
  }
  await assert.rejects(launch({ ...target, command: 'Import', manifest, onReady() {} }, d.runtime),
    { code: 'invalid-command' })
  await assert.rejects(importBridge({ manifest, signal: AbortSignal.abort() }, d.runtime), { code: 'aborted' })
  await assert.rejects(importBridge({ manifest, title: 'tab\n' }, d.runtime), { code: 'invalid-target' })
  await assert.rejects(importBridge({ manifest }, { platform: 'linux' }), { code: 'macos-required' })
  assert.equal(d.calls.length, 0)
})

test('setup-only title lookup is private and requires a clean helper exit', async () => {
  const d = desktop()
  const request = setupTitle({}, d.runtime)
  await tick()
  assert.deepEqual(d.calls[0].args, ['SetupTitle'])
  assert.deepEqual(d.writes, ['{"title":""}\n'])
  const title = 'Design file · "Draft"'
  d.send('SETUP_TARGET ' + JSON.stringify(title))
  d.finish()
  assert.equal(await request, title)
  await assert.rejects(launch({ ...target, command: 'SetupTitle', onReady() {} }, d.runtime),
    { code: 'invalid-command' })
})

test('title lookup rejects partial, invalid or unrelated messages without exposing the title', async () => {
  for (const text of ['not-json', ...['', null, 3, ' hidden', 'hidden ', 'hidden\n', 'hidden\u0001',
    'hidden\u0085', 'hidden'.repeat(43)].map(v => JSON.stringify(v))]) {
    const d = desktop()
    const request = setupTitle({}, d.runtime)
    await tick()
    d.send('SETUP_TARGET ' + text)
    d.finish()
    await assert.rejects(request, error => error.code === 'invalid-setup-target' && !error.message.includes('hidden'))
  }
  for (const [line, code] of [['SETUP_TARGET "hidden"', 'helper-interrupted'], ['IMPORTED', 'unexpected-helper-message']]) {
    const d = desktop()
    const request = setupTitle({}, d.runtime)
    await tick()
    d.send(line)
    d.finish(1)
    await assert.rejects(request, { code })
  }
})

test('import refuses lost context, unacknowledged exit, duplicate replies and other command responses', async () => {
  for (const [messages, exit, code] of [
    [[], 0, 'helper-interrupted'],
    [['IMPORTED'], 1, 'helper-interrupted'],
    [['ERROR desktop-context-lost'], 1, 'desktop-context-lost'],
    [['IMPORTED', 'ERROR reporting-restore-failed'], 1, 'reporting-restore-failed'],
    [['IMPORTED', 'IMPORTED'], 0, 'unexpected-helper-message'],
    [['IMPORTED extra'], 0, 'unexpected-helper-message'],
    [['HEALTH {"ready":true}'], 0, 'unexpected-helper-message'],
    [['READY unavailable'], 0, 'unexpected-helper-message'],
    [['SENT'], 0, 'unexpected-helper-message']
  ]) {
    const d = desktop()
    const request = importBridge({ manifest }, d.runtime)
    await tick()
    messages.forEach(d.send)
    d.finish(exit)
    await assert.rejects(request, { code })
    assert.equal(d.writes.length, 1)
  }
})

test('cancelled and timed out imports close stdin and cannot accept late success', async () => {
  for (const code of ['aborted', 'desktop-timeout']) {
    const d = desktop()
    const controller = new AbortController()
    d.runtime.importTimeout = 25
    const request = importBridge({ manifest, signal: controller.signal }, d.runtime)
    await tick()
    if (code === 'aborted') controller.abort()
    else await delay(45)
    assert.equal(d.ended(), true)
    d.send('IMPORTED')
    d.finish()
    await assert.rejects(request, { code })
  }
})

test('unsupported hosts, absent compiler, missing access and invalid requests are non-fatal to probes', async () => {
  assert.deepEqual(await health(target, { platform: 'linux' }), { ready: false, reason: 'macos-required' })
  const d = desktop()
  assert.equal((await health({ fileKey: 'Alone' }, d.runtime)).reason, 'invalid-target')
  assert.equal((await health(target, { ...d.runtime, compiledHelper: () => { throw Error('path') } })).reason,
    'swift-helper-unavailable')
  await assert.rejects(launch({ ...target, command: 'Write', onReady() {} }, d.runtime), { code: 'invalid-command' })
  assert.equal(d.calls.length, 0)
  const result = health(target, d.runtime)
  await tick()
  d.send('ERROR accessibility-required')
  d.finish(1)
  assert.deepEqual(await result, { ready: false, reason: 'accessibility-required' })
})

for (const command of ['Read only', 'Pair']) {
  test(command + ' awaits one asynchronous arm, SENT, EOF and a verified close', async () => {
    const d = desktop()
    const barrier = Promise.withResolvers()
    const observations = []
    const options = {
      ...target, command: command === 'Pair' ? command : undefined,
      onReady(status) { observations.push(status); return barrier.promise }
    }
    let dispatched = false
    const request = launch(options, d.runtime).then(result => { dispatched = true; return result })
    await tick()
    assert.deepEqual(d.calls[0].args, [command])
    assert.deepEqual(observations, [])
    d.send('READY matching')
    await tick()
    assert.deepEqual(observations, [{ documentKey: 'matching' }])
    assert.equal(d.writes.length, 1)
    barrier.resolve()
    await tick()
    assert.equal(dispatched, false)
    assert.deepEqual(d.writes, [JSON.stringify(target) + '\n', 'ARMED\n'])
    d.send('SENT')
    const { close, closed, readPairingCode } = await request
    assert.equal(readPairingCode, undefined)
    assert.equal(d.ended(), false)
    close()
    close()
    assert.equal(d.ended(), true)
    d.send('CLOSED')
    d.finish()
    await closed
  })
}

const backgroundTarget = { title: target.title, backgroundKey: target.fileKey }

test('restart readiness requires a complete keyed current-Space check and a clean helper exit', async () => {
  const invalid = desktop()
  assert.equal((await restartHealth(target, invalid.runtime)).reason, 'invalid-target')
  assert.equal(invalid.calls.length, 0)
  const ready = {
    ready: true, inactive: true, selected: true, registered: true, menuAvailable: true, menuBusy: false,
    documentKey: 'matching', offSpace: false, reportingRequired: false, backgroundPairing: true, launchVerified: false
  }
  for (const [message, exit, expected] of [
    [ready, 0, { ...ready, cache: 'hit' }],
    [ready, 1, { ready: false, reason: 'helper-interrupted' }],
    [{ ready: true }, 0, { ready: false, reason: 'invalid-health' }],
    [{ ...ready, offSpace: true }, 0, { ready: false, reason: 'invalid-health' }],
    ['READY matching', 0, { ready: false, reason: 'unexpected-helper-message' }],
    ['ERROR reporting-restore-failed', 1, { ready: false, reason: 'reporting-restore-failed' }]
  ]) {
    const d = desktop()
    const response = restartHealth(backgroundTarget, d.runtime)
    await tick()
    assert.deepEqual(d.calls[0].args, ['RestartHealth'])
    d.send(typeof message === 'string' ? message : 'HEALTH ' + JSON.stringify(message))
    d.finish(exit)
    assert.deepEqual(await response, expected)
    assert.deepEqual(d.writes, [JSON.stringify(backgroundTarget) + '\n'])
  }
})

test('cancelling restart readiness signals EOF and waits for reporting cleanup', async () => {
  const d = desktop()
  const controller = new AbortController()
  let settled = false
  const response = restartHealth({ ...backgroundTarget, signal: controller.signal }, d.runtime)
    .finally(() => { settled = true })
  await tick()
  controller.abort()
  await tick()
  assert.ok(d.ended())
  assert.equal(settled, false)
  d.finish()
  assert.deepEqual(await response, { ready: false, reason: 'aborted' })
})

test('background targeting requires an explicit title and a separate key for Pair or its passive probe', async () => {
  const d = desktop()
  for (const invalid of [{ title: undefined }, { title: '' }, { title: ' ' }, { fileKey: 'Other' },
    { fileKey: null }, ...[null, 1, '', 'a-b', 'a\n', '🚫', 'k'.repeat(129)].map(backgroundKey => ({ backgroundKey }))]) {
    const options = { ...backgroundTarget, ...invalid }
    await assert.rejects(launch({ ...options, command: 'Pair', onReady() {} }, d.runtime), { code: 'invalid-target' })
    assert.equal((await health(options, d.runtime)).reason, 'invalid-target')
    assert.equal((await restartHealth(options, d.runtime)).reason, 'invalid-target')
  }
  await assert.rejects(launch({ ...backgroundTarget, onReady() {} }, d.runtime), { code: 'invalid-target' })
  assert.equal(d.calls.length, 0)
  const response = health(backgroundTarget, d.runtime)
  await tick()
  assert.deepEqual(d.calls[0].args, ['Health'])
  assert.deepEqual(d.writes, [JSON.stringify(backgroundTarget) + '\n'])
  d.send('HEALTH {"ready":true}')
  d.finish()
  assert.deepEqual(await response, { ready: true, cache: 'hit' })
})

test('background targeting never implies a verified document key or admits a code before dispatch', async () => {
  for (const [line, code] of [['READY matching', 'invalid-identity'], ['PIN 12345678', 'unexpected-helper-message']]) {
    const d = desktop()
    let armed = false
    const request = launch({ ...backgroundTarget, command: 'Pair', onReady() { armed = true } }, d.runtime)
    await tick()
    d.send(line)
    d.finish(1)
    await assert.rejects(request, { code })
    assert.equal(armed, false)
    assert.equal(d.writes.length, 1)
  }
})

async function backgroundPair(d, { documentKey = 'unverified', signal } = {}) {
  const ready = []
  const request = launch({ ...backgroundTarget, command: 'Pair', signal, onReady: status => ready.push(status) }, d.runtime)
  await tick()
  d.send('READY ' + documentKey)
  await tick()
  assert.deepEqual(ready, [{ documentKey }])
  d.send('SENT')
  return request
}

test('background Pair reads one private code without consuming or interrupting the nine context checks', async () => {
  const d = desktop()
  const { checkContext, readPairingCode, close, closed } = await backgroundPair(d, { documentKey: 'unavailable' })
  assert.deepEqual(d.calls[0].args, ['Pair'])
  await assert.rejects(readPairingCode(), { code: 'desktop-check-limit' })
  const first = checkContext()
  await assert.rejects(readPairingCode(), { code: 'desktop-check-busy' })
  d.send('CHECKED 1')
  await first
  const code = readPairingCode()
  assert.deepEqual(d.writes, [JSON.stringify(backgroundTarget) + '\n', 'ARMED\n', '1', 'P'])
  await assert.rejects(checkContext(), { code: 'desktop-check-busy' })
  await assert.rejects(readPairingCode(), { code: 'desktop-check-busy' })
  d.raw('PIN 0012')
  d.send('3456')
  assert.equal(await code, '00123456')
  await assert.rejects(readPairingCode(), { code: 'desktop-check-limit' })
  for (let n = 2; n <= 9; n++) {
    const pending = checkContext()
    d.send('CHECKED ' + n)
    await pending
  }
  await assert.rejects(checkContext(), { code: 'desktop-check-limit' })
  assert.deepEqual(d.writes.slice(4), [...'23456789'])
  close()
  await assert.rejects(readPairingCode(), { code: 'desktop-closed' })
  d.send('CLOSED')
  d.finish()
  await closed
})

test('background Pair rejects unsolicited, malformed and duplicate replies without revealing the code', async () => {
  for (const [method, line] of [
    [null, 'PIN 12345678'], ['checkContext', 'PIN 12345678'], ['readPairingCode', 'CHECKED 1'],
    ...['1234567', '123456789', '1234567a', '１２３４５６７８', ' 12345678', '12345678 ', '12345678\r',
      '12345678\nPIN 12345678'].map(value => ['readPairingCode', 'PIN ' + value])
  ]) {
    const d = desktop()
    const helper = await backgroundPair(d)
    if (method === 'readPairingCode') {
      const claim = helper.checkContext()
      d.send('CHECKED 1')
      await claim
    }
    const response = method && helper[method]()
    d.send(line)
    assert.ok(d.ended())
    d.finish(1)
    const rejected = error => error.code === 'unexpected-helper-message' && !error.message.includes('1234567')
    if (response) await assert.rejects(response, rejected)
    await assert.rejects(helper.closed, rejected)
  }
})

test('background Pair cancels pending challenges on timeout, abort, premature close or incomplete EOF', async () => {
  for (const code of ['desktop-check-timeout', 'aborted', 'desktop-check-cancelled', 'helper-interrupted']) {
    const d = desktop()
    const controller = new AbortController()
    d.runtime.pinTimeout = 20
    const helper = await backgroundPair(d, { signal: controller.signal })
    const claim = helper.checkContext()
    d.send('CHECKED 1')
    await claim
    const response = helper.readPairingCode()
    if (code === 'aborted') controller.abort()
    if (code === 'desktop-check-cancelled') helper.close()
    if (code === 'helper-interrupted') {
      d.raw('PIN 12345678')
      d.finish()
    }
    await assert.rejects(response, { code })
    if (code !== 'helper-interrupted') {
      assert.ok(d.ended())
      d.send('PIN 12345678')
      d.finish(1)
    }
    await assert.rejects(helper.closed, { code })
  }
})

async function dispatched(d) {
  const pending = launch({ ...target, onReady() {} }, d.runtime)
  await tick()
  d.send('READY unavailable')
  await tick()
  d.send('SENT')
  return pending
}

test('one claim plus four reads require nine individual acknowledgements and no further dispatch', async () => {
  const d = desktop()
  const { closed, close, checkContext } = await dispatched(d)
  for (let n = 1; n <= 9; n++) {
    let accepted = false
    const check = checkContext().then(() => { accepted = true })
    await assert.rejects(checkContext(), { code: 'desktop-check-busy' })
    assert.equal(accepted, false)
    assert.equal(d.writes.at(-1), String(n))
    d.send('CHECKED ' + n)
    await check
    assert.equal(accepted, true)
  }
  await assert.rejects(checkContext(), { code: 'desktop-check-limit' })
  assert.deepEqual(d.writes.slice(1), ['ARMED\n', ...'123456789'])
  close()
  assert.ok(d.ended())
  await assert.rejects(checkContext(), { code: 'desktop-closed' })
  d.send('CLOSED')
  d.finish()
  await closed
})

test('takeover while a read is running rejects pending context and completion', async () => {
  const d = desktop()
  const { closed, checkContext } = await dispatched(d)
  const check = checkContext()
  d.send('ERROR desktop-context-lost')
  d.finish(1)
  await assert.rejects(check, { code: 'desktop-context-lost' })
  await assert.rejects(closed, { code: 'desktop-context-lost' })
})

test('stale acknowledgement, timeout and early EOF cannot satisfy a fresh check', async () => {
  for (const code of ['unexpected-helper-message', 'desktop-check-timeout', 'helper-interrupted']) {
    const d = desktop()
    d.runtime.checkTimeout = 20
    const { closed, checkContext } = await dispatched(d)
    const first = checkContext()
    d.send('CHECKED 1')
    await first
    const second = checkContext()
    if (code === 'unexpected-helper-message') d.send('CHECKED 1')
    if (code === 'helper-interrupted') d.finish()
    await assert.rejects(second, { code })
    if (code !== 'helper-interrupted') {
      assert.ok(d.ended())
      d.finish(1)
    }
    await assert.rejects(closed, { code })
  }
})

test('abort during authorization closes the pipe and a late resolution cannot dispatch', async () => {
  const d = desktop()
  const controller = new AbortController()
  const barrier = Promise.withResolvers()
  const pending = launch({ ...target, signal: controller.signal, onReady: () => barrier.promise }, d.runtime)
  await tick()
  d.send('READY matching')
  await tick()
  controller.abort()
  assert.equal(d.ended(), true)
  barrier.resolve()
  await tick()
  assert.equal(d.writes.length, 1)
  d.finish(1)
  await assert.rejects(pending, { code: 'aborted' })
})

test('duplicate, missing, failed or mismatched authorization never releases a second action', async () => {
  for (const steps of [['READY matching', 'READY matching'], ['SENT'], ['READY mismatch'],
    ['READY unverified'], ['READY unavailable']]) {
    const d = desktop()
    let arms = 0
    const request = launch({ ...target, onReady() { arms++; throw Error('withheld') } }, d.runtime)
    await tick()
    steps.forEach(d.send)
    await tick()
    assert.ok(arms <= 1)
    assert.equal(d.writes.length, 1)
    assert.ok(d.ended())
    d.finish(1)
    await assert.rejects(request)
  }
})

function temporary(t, prefix = 'creative-figma-cache-test-') {
  const location = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(location, { recursive: true, force: true }))
  return location
}

const swiftCache = { skip: process.platform === 'win32' && 'The macOS Swift cache uses POSIX owner and mode checks' }

test('cold-build diagnostics separate toolchain failures, timeouts and compiler errors without launching', swiftCache, async t => {
  const root = temporary(t)
  const d = desktop()
  const fail = async () => { throw Error('private compiler detail') }
  const tools = async () => ({ compiler: 'compiler', sdk: 'sdk', version: 1 })
  for (const [resolveToolchain, compile, code] of [
    [fail, fail, 'swift-toolchain-unavailable'],
    [tools, async () => { throw Object.assign(Error('private'), { killed: true }) }, 'swift-build-timeout'],
    [tools, fail, 'swift-build-failed']
  ]) {
    const runtime = { ...d.runtime, compiledHelper: () => compiledHelper({
      cache: join(root, 'cache'), resolveToolchain, compile
    }) }
    assert.deepEqual(await health(target, runtime), { ready: false, reason: code })
  }
  assert.equal(d.calls.length, 0)
})

test('helper cache invalidates changed bytes and refuses public or linked directories', swiftCache, async t => {
  const root = temporary(t)
  const cache = join(root, 'cache')
  const source = join(root, 'source.swift')
  writeFileSync(source, 'first')
  let compilations = 0
  const options = {
    cache, source,
    resolveToolchain: async () => ({ compiler: 'swiftc', sdk: 'fixture', version: '1' }),
    compile: (_, args) => { compilations++; writeFileSync(args.at(-1), 'fixture') }
  }
  const first = await compiledHelper(options)
  assert.equal(first.cache, 'built')
  assert.equal((await compiledHelper(options)).cache, 'hit')
  writeFileSync(first.executable(), 'changed')
  assert.throws(first.executable)
  assert.equal((await compiledHelper(options)).cache, 'built')
  writeFileSync(source, 'second')
  assert.throws(first.executable)
  assert.equal((await compiledHelper(options)).cache, 'built')
  assert.equal(compilations, 3)
  const link = join(root, 'linked')
  symlinkSync(cache, link)
  await assert.rejects(compiledHelper({ ...options, cache: link }), /Unsafe/)
  chmodSync(cache, 0o755)
  await assert.rejects(compiledHelper(options), /Unsafe/)
})

test('only the guarded setup import can switch apps, with no pointer or keyboard APIs', () => {
  const swift = readFileSync(new URL('../desktop/background.swift', import.meta.url), 'utf8')
  const [dispatch, picker] = swift.split('func importBridge(')
  assert.equal(dispatch.match(/AXUIElementPerformAction/g)?.length, 1)
  assert.ok(picker)
  assert.match(dispatch, /let required = importing \? "missing" : "ready"/)
  assert.match(picker, /submenu\(plugins, "Development"\)[\s\S]*CFEqual\(item, current\), canPress\(current\)/)
  assert.match(picker, /checkedFiles\(path\) == manifest,\s+selected\(item, file\)/)
  assert.doesNotMatch(swift, /CGEvent|NSEvent|AXRaise|AXFocused.*kCFBooleanTrue|AXIsProcessTrustedWithOptions/)
  const transfer = dispatch.slice(dispatch.indexOf('func foregroundImport()'))
  assert.match(transfer, /guard command == "Import".*checkedFiles\(path\)/)
  assert.match(transfer, /registrationState\(\) == "missing".*pickerSheets\(\).isEmpty/)
  assert.match(transfer, /app\.activate\(options: \[\]\).*transferred\(\.active, true\)/)
  assert.match(transfer, /focus\.leave\(\)[\s\S]*caller\.activate\(options: \[\]\)/)
  assert.equal(swift.match(/\.activate\(/g)?.length, 2)
  assert.equal(swift.match(/foregroundImport\(\)/g)?.length, 2)
  assert.match(dispatch, /if !importing \{ return run\(state\) \}\s+return foregroundImport\(\)/)
  assert.match(swift, /registered\(\), validTarget\(\), !incompleteAX, pipeStatus\(\) == 0/)
  assert.match(swift, /"AXPress" as CFString/)
  assert.match(swift, /let commands = \["Read only", "Pair"\]/)
  assert.match(swift, /if let prior = pinned, actual != prior/)
})

// Execute the actual guards with synthetic windows, menus and a temporary bridge.
// No imports or functions from AppKit, Accessibility or the dispatch path.
test('native guards check registration, idle bridge files, windows, tabs and file keys', {
  skip: process.platform !== 'darwin'
}, t => {
  const root = realpathSync(temporary(t, 'cf-'))
  const local = initialize(join(root, 'home'), { preserve: true })
  symlinkSync(join(root, 'home'), join(root, 'alias'), 'dir')
  const source = readFileSync(new URL('../desktop/background.swift', import.meta.url), 'utf8')
  function fragment(start, end, adapt = part => part) {
    const part = adapt(source.slice(source.indexOf(start), source.indexOf(end)))
    assert.ok(part.startsWith(start))
    assert.doesNotMatch(part, /import |AXUIElement(?:PerformAction|SetAttributeValue)|NSWorkspace|AXIsProcessTrusted|FileManager|[Bb]ookmarkData|getpwuid/)
    return part
  }
  const code = `
    import Foundation
    ${fragment('struct Target', 'let reporting =')}
    ${fragment('func documentKey', 'func attribute')}
    typealias AXUIElement = String
    let root = "application", window = "window"
    var originalMain = window
    var windows = [window], names = ["window": "Poster", "tab": "Poster"]
    var groups = ["window": ["tab"]], selected = ["tab"]
    var document: String? = nil
    var valid = true, reload = false
    var menus = ["bar": ["Plugins"], "Plugins": ["Development"],
      "Development": ["Hot reload plugin"], bridge: commands]
    let target = Target(title: "Poster", fileKey: "Expected123")
    func CFEqual(_ a: String, _ b: String) -> Bool { a == b }
    func attribute(_ item: String, _ name: String) -> Any? {
      if name == "AXExpanded" { return false }
      if name == "AXMenuItemMarkChar" { return reload ? "✓" : "" }
      if name == "AXWindows" { return windows }
      if name == "AXSelected" { return selected.contains(item) }
      if name == "AXDocument" { return document }
      return nil
    }
    func title(_ item: String) -> String { names[item] ?? item }
    func tabs(_ item: String) -> [String] { groups[item] ?? [] }
    func matches(_ item: String, _ name: String) -> Bool { title(item) == name }
    func tabGroup(_ tab: String) -> String? { window }
    func child(_ item: String, _ name: String) -> String? { name == "AXMenuBar" ? "bar" : nil }
    func children(_ item: String) -> [String] { menus[item] ?? [] }
    func submenu(_ item: String, _ name: String) -> String? { children(item).first { $0 == name } }
    func background() -> Bool { true }
    func controls(_ item: String) -> [String] { ["popup"] }
    func busy(_ items: [String]) -> Bool { false }
    func canPress(_ item: String) -> Bool { true }
    ${fragment('func unique', 'func submenu')}
    ${fragment('func registrationState()', 'func health()')}
    ${fragment('func uptime()', 'func arm()')}
    ${fragment('func checkedFiles(', 'func pickerTree(')}

    precondition(tabState() == .selected)
    precondition(prepare(.selected, expectedRegistration: "missing"))
    precondition(!prepare(.selected))
    menus["Development"]?.append(bridge)
    precondition(prepare(.selected))
    precondition(!prepare(.selected, expectedRegistration: "missing"))
    reload = true
    precondition(!prepare(.selected) && !prepare(.selected, expectedRegistration: "missing"))
    reload = false
    menus[bridge] = ["Unexpected"]
    precondition(!prepare(.selected) && !prepare(.selected, expectedRegistration: "missing"))

    let localManifest = ${JSON.stringify(local.manifest)}
    let codeURL = URL(fileURLWithPath: localManifest).deletingLastPathComponent().appendingPathComponent("code.js")
    let manifestBytes = try Data(contentsOf: URL(fileURLWithPath: localManifest))
    precondition(checkedFiles(localManifest) == manifestBytes)
    precondition(checkedFiles(${JSON.stringify(join(root, 'alias', 'bridge', 'manifest.json'))}) == nil)
    precondition(chmod(localManifest, 0o644) == 0)
    precondition(checkedFiles(localManifest) == nil)
    precondition(chmod(localManifest, 0o600) == 0)
    precondition(checkedFiles(localManifest) == manifestBytes)

    var staged = try Data(contentsOf: codeURL)
    staged.append(contentsOf: "// pending operation".utf8)
    try staged.write(to: codeURL)
    precondition(checkedFiles(localManifest) == nil)

    originalMain = "offscreen"
    names[originalMain] = "Elsewhere"
    precondition(selectedWindow(windows, originalMain, "Poster") == window)
    precondition(tabState() == .selected)
    names["secondTab"] = "Poster"
    groups[originalMain] = ["secondTab"]
    precondition(tabState() == .conflict)
    groups[originalMain] = []
    names[originalMain] = "Poster"
    precondition(tabState() == .conflict)
    precondition(selectedWindow(windows, originalMain, "Poster") == originalMain)
    originalMain = window
    windows = []
    precondition(tabState() == .conflict)
    windows = [window]
    selected = []
    precondition(tabState() == .conflict)
    selected = ["tab"]
    groups[window] = []
    precondition(tabState() == .missing)
    names["copy"] = "Poster"
    groups[window] = ["tab", "copy"]
    precondition(tabState() == .conflict)
    groups[window] = ["copy"]
    selected = ["copy"]
    precondition(tabState() == .conflict)
    selected = ["tab"]
    groups[window] = ["tab"]
    windows.append("other")
    names["other"] = "Poster"
    precondition(tabState() == .conflict)
    names["other"] = "Another"
    groups["other"] = ["copy"]
    precondition(tabState() == .conflict)
    for url in ["https://www.figma.com.evil.invalid/design/Expected123",
      "https://figma.com/design/Expected123/branch/Different",
      "https://example.com@figma.com/design/Expected123", "http://figma.com/file/Expected123"] {
      document = url
      precondition(identity() == "unavailable")
    }
    document = "https://www.figma.com/design/Expected123/Poster?node-id=1-2"
    precondition(identity() == "matching")
    document = "https://figma.com/file/Expected123"
    precondition(identity() == "matching")
    document = nil
    precondition(identity() == "mismatch")
    document = "https://figma.com/file/Different"
    precondition(identity() == "mismatch")

    var incoming: [UInt8] = []
    var responses: [String] = []
    var takeover = false
    var notification: String? = "00123456"
    var notificationReads = 0
    var loseTargetDuringNotification = false
    func pairingNotification() -> String? {
      notificationReads += 1
      if loseTargetDuringNotification { valid = false }
      return notification
    }
    func validTarget() -> Bool { valid }
    func emit(_ line: String) { responses.append(line) }
    func pipeStatus(_ timeout: Int32 = 0) -> Int16 { timeout > 0 ? Int16(POLLIN) : 0 }
    func fixtureRead(_ fd: Int32, _ byte: inout UInt8, _ count: Int) -> Int {
      if incoming.isEmpty { return 0 }
      byte = incoming.removeFirst()
      valid = !takeover
      return 1
    }
    ${fragment('func watchSession()', 'func dispatch()').replace('Darwin.read(', 'fixtureRead(')}
    incoming = Array("123456789".utf8)
    precondition(watchSession() == nil)
    precondition(responses == (1...9).map { "CHECKED " + String($0) })
    precondition(notificationReads == 0)
    func checkPairing(_ sequence: String, _ failure: String?, _ expected: [String], _ reads: Int) {
      incoming = Array(sequence.utf8)
      responses = []
      notificationReads = 0
      precondition(watchSession() == failure)
      precondition(responses == expected && notificationReads == reads)
    }
    let unavailable = "pairing-notification-unavailable"
    let paired = ["CHECKED 1", "PIN 00123456"]
    checkPairing("P", unavailable, [], 0)
    checkPairing("12P", unavailable, ["CHECKED 1", "CHECKED 2"], 0)
    checkPairing("1PP", unavailable, paired, 1)
    checkPairing("1P23456789", nil, paired + (2...9).map { "CHECKED " + String($0) }, 1)
    notification = nil
    checkPairing("1P", unavailable, ["CHECKED 1"], 1)
    notification = "00123456"
    loseTargetDuringNotification = true
    checkPairing("1P", unavailable, ["CHECKED 1"], 1)
    valid = true
    loseTargetDuringNotification = false
    incoming = Array("11".utf8)
    precondition(watchSession() == "invalid-context-check")
    incoming = Array("ARMED".utf8)
    precondition(watchSession() == "invalid-context-check")
    responses = []
    incoming = Array("1".utf8)
    takeover = true
    precondition(watchSession() == "desktop-context-lost")
    precondition(responses.isEmpty)
  `
  execFileSync('/usr/bin/swift', ['-module-cache-path', join(root, 'modules'), '-'], {
    input: code, timeout: 180_000
  })
})

test('passive health distinguishes foreground, hidden, minimized, modal, ambiguous and lost windows', {
  skip: process.platform !== 'darwin'
}, t => {
  const source = readFileSync(new URL('../desktop/background.swift', import.meta.url), 'utf8')
  const fragment = (start, end) => {
    const part = source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)))
    assert.ok(part.startsWith(start))
    assert.doesNotMatch(part, /AXUIElement(?:PerformAction|SetAttributeValue)|NSWorkspace|AXIsProcessTrusted|import /)
    return part
  }
  const code = `
    import Foundation
    ${fragment('struct Target', 'let reporting =')}
    ${fragment('struct SetupFocus {', 'var focus = SetupFocus')}
    struct App {
      let processIdentifier: pid_t
      var isHidden = false, isActive = false, isTerminated = false
    }
    struct Workspace { var frontmostApplication: App? }
    var app = App(processIdentifier: 2), ws = Workspace(frontmostApplication: App(processIdentifier: 1))
    var focus = SetupFocus(caller: 1, editor: 2, importing: false)
    let root = "application", originalMain = "window", window = originalMain, command = "Health"
    let reporting = "reporting", originalTitle = "Private title"
    let target = Target(title: originalTitle, fileKey: nil)
    var minimized: Bool? = false, focused = window, sheets: [String] = []
    var result: [String: Any] = [:]
    enum TabState { case selected, missing, conflict }
    var selection = TabState.selected
    func tabState() -> TabState { selection }
    func registrationState() -> String { "ready" }
    func identity() -> String { "matching" }
    func CFEqual(_ a: String, _ b: String) -> Bool { a == b }
    func title(_ node: String) -> String { originalTitle }
    func child(_ node: String, _ name: String) -> String? { name == "AXFocusedWindow" ? focused : window }
    func attribute(_ node: String, _ name: String) -> Any? { name == "AXMinimized" ? minimized : false }
    func pickerSheets() -> [String] { sheets }
    func idleEditor(_ items: [String]) -> Bool { sheets.isEmpty }
    func controls(_ node: String) -> [String] { ["popup"] }
    func initialControls(settle: Bool) -> [String]? { controls(window) }
    func canPress(_ item: String) -> Bool { true }
    func fail(_ reason: String) -> Never { fatalError(reason) }
    func emit(_ line: String) {
      precondition(line.hasPrefix("HEALTH ") && !line.contains(originalTitle))
      result = try! JSONSerialization.jsonObject(with: Data(line.dropFirst(7).utf8)) as! [String: Any]
    }
    ${fragment('func windowIssue()', 'func registrationState()').replace('CFRunLoopRunInMode(.defaultMode, 0, false)', '')}
    ${fragment('func health()', 'func pipeStatus(')}
    func check(_ reason: String?) {
      health()
      precondition(result["ready"] as? Bool == (reason == nil))
      precondition(result["reason"] as? String == reason)
      precondition(result["menuBusy"] as? Bool == (reason == "menu-busy"))
      precondition(result["inactive"] as? Bool == background())
    }
    check(nil)
    app.isActive = true
    check("figma-foreground")
    app.isActive = false
    ws.frontmostApplication = app
    check("figma-foreground")
    ws.frontmostApplication = App(processIdentifier: 1)
    app.isHidden = true
    check("figma-hidden")
    app.isHidden = false
    minimized = true
    check("window-minimized")
    minimized = nil
    check("inactive-window-required")
    minimized = false
    sheets = ["sheet"]
    check("menu-busy")
    focused = "sheet"
    check("menu-busy")
    sheets = []
    check("inactive-window-required")
    focused = window
    selection = .conflict
    check("target-ambiguous-or-unselected")
    selection = .selected
    focus.observe(3)
    focus.observe(1)
    check("desktop-context-lost")
  `
  execFileSync('/usr/bin/swift', ['-module-cache-path', join(temporary(t), 'modules'), '-'], {
    input: code, timeout: 120_000
  })
})

test('route probe accepts only the three inactive modes, never dispatches Pair or sends a key via argv',async () => {
  for (const route of ['selected','tab','open','unknown']) {
    const d = desktop()
    const response = routeHealth(backgroundTarget,d.runtime)
    await tick()
    assert.deepEqual(d.calls[0].args,['RouteHealth'])
    const health = {ready:true,route,inactive:true,registered:true,launchVerified:false}
    d.send('HEALTH '+JSON.stringify(health))
    d.finish()
    assert.deepEqual(await response,route === 'unknown' ? {ready:false,reason:'invalid-health'} : {...health,cache:'hit'})
    assert.deepEqual(d.writes,[JSON.stringify(backgroundTarget)+'\n'])
  }
  for (const backgroundKey of ['','file/Other','foo?node-id=x','../Other','key#location']) {
    const d = desktop()
    assert.equal((await routeHealth({...backgroundTarget,backgroundKey},d.runtime)).reason,'invalid-target')
    assert.equal(d.calls.length,0)
  }
})

test('a lost restoration acknowledgement overrides a clean close and preserves the last stage',async ()=>{
  for (const restored of [true,false]) {
    const d = desktop()
    const pairing = launch({...backgroundTarget,command:'Pair',onReady:()=>{}},d.runtime)
    await tick()
    d.send('ROUTED tab')
    d.send('READY unavailable')
    await tick()
    d.send('SENT')
    const handle = await pairing
    handle.close()
    d.send('RESTORE checking')
    d.send('RESTORE requested')
    if (restored) d.send('RESTORE confirmed')
    d.send('CLOSED')
    d.finish()
    if (restored) await handle.closed
    else await assert.rejects(handle.closed,{code:'route-restore-unconfirmed',navigation:{route:'tab',restoration:'requested'}})
  }
})
