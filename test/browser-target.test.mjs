import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { executable, launchArguments, protocol, shutdownGrace } from '../src/browser-pipe.mjs'
import { editorKey, attach, select } from '../src/browser-target.mjs'
import { browserHome, bindBrowser, checkBinding } from '../src/browser-home.mjs'
import { writeFileSync } from 'node:fs'
import { temporaryHome } from './support/home.mjs'
import { join } from 'node:path'

const tab = (key, targetId = key) => ({ targetId, type: 'page', title: 'Same title',
  url: 'https://www.figma.com/design/' + key + '/Same-title' })

test('Windows Chrome discovery handles redirected, system and user installs with native separators', () => {
  const env = {
    ProgramW6432: 'D:\\Program Files', ProgramFiles: 'D:\\Program Files (x86)',
    LOCALAPPDATA: 'D:\\Users\\A B\\AppData\\Local'
  }
  const suffix = '\\Google\\Chrome\\Application\\chrome.exe'
  for (const root of Object.values(env)) {
    const expected = root + suffix
    assert.equal(executable(env, 'win32', file => file === expected), expected)
  }
  const expected = 'E:\\Program Files (x86)' + suffix
  assert.equal(executable({ SYSTEMDRIVE: 'E:' }, 'win32', file => file === expected), expected)
  assert.equal(executable({ PROGRAMFILES: env.ProgramFiles }, 'win32', () => true), env.ProgramFiles + suffix)
})

test('both systems keep the dedicated renderer running without a graphics override or public debug endpoint', () => {
  const profile = 'C:\\Test profile'
  const mac = launchArguments(profile, 'darwin')
  const windows = launchArguments(profile, 'win32')
  assert.deepEqual(windows, mac)
  assert.deepEqual(mac.filter(x => x.startsWith('--')), [
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--remote-debugging-pipe'
  ])
})

test('Windows Chrome override is exact and never falls back to another browser', () => {
  const path = 'D:\\Local Apps\\Browser #1\\chrome.exe'
  const locate = (value, isFile) => executable({
    CREATIVE_FIGMA_CHROME: value, ProgramFiles: 'C:\\Program Files'
  }, 'win32', isFile)
  assert.equal(locate(path, file => file === path), path)
  assert.throws(() => locate(path, file => file !== path), /browser-missing/)
  for (const name of ['chrome.exe', 'C:chrome.exe', '\\Chrome\\chrome.exe', '\\\\server\\app\\chrome.exe']) {
    assert.throws(() => locate(name, () => assert.fail('unqualified file probe')), /browser-missing/)
  }
})

test('selects by exact HTTPS origin, Design route, unique file key and tab, never title', () => {
  assert.equal(select([tab('AB'), tab('A')], 'A').targetId, 'A')
  assert.throws(() => select([tab('A'), tab('A', 'two')], 'A'), /duplicate-tab/)
  assert.throws(() => select([tab('AB')], 'A'), /file-missing/)
  for (const url of ['https://www.figma.com/design/new', 'https://user@www.figma.com/design/A', 'https://www.figma.com.fake/design/A',
    'http://www.figma.com/design/A', 'https://www.figma.com/slides/A', 'https://www.figma.com/design/A%2FB',
    'https://www.figma.com:443/design/A', 'https://www.figma.com:1234/design/A']) {
    assert.equal(editorKey({ type: 'page', url }), undefined)
  }
})

test('isolates backend, workspace and file bindings', t => {
  const { root, cleanup } = temporaryHome('cf-browser-')
  t.after(cleanup)
  const base = join(root, 'new')
  browserHome(base, true)
  const first = bindBrowser(base, 'A')
  assert.throws(() => checkBinding(first, bindBrowser(base, 'B')), /mismatch/)
  assert.throws(() => checkBinding(first, undefined), /mismatch/)
  writeFileSync(join(root, 'manifest.json'), '')
  assert.throws(() => browserHome(root, true), /separate-browser-home/)
})

test('invalidates live preflight on duplicate, focus takeover, changed context, or missing private API', async () => {
  const events = new EventEmitter()
  const caps = { signedIn: true, editor: true, matches: true, privateMarkers: true, missing: [], pageLoading: true, focused: false }
  const tabs = [tab('A')]
  const pipe = { events, async send(method, args) {
    if (method === 'Target.getTargets') return { targetInfos: tabs }
    if (method === 'Target.attachToTarget') return { sessionId: 'one' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'load', url: tabs[0].url } } }
    if (method === 'Runtime.enable') events.emit('event', { method: 'Runtime.executionContextCreated',
      sessionId: 'one', params: { context: { id: 1, uniqueId: 'id', auxData: { frameId: 'main' }, origin: 'https://www.figma.com' } } })
    if (method === 'Runtime.evaluate') {
      assert.equal(args.uniqueContextId, 'id')
      return { result: { value: caps } }
    }
  } }
  const editor = await attach(pipe, 'A')
  await editor.verify('test', true)
  tabs.push(tab('A', 'other'))
  await assert.rejects(editor.verify('test', true), /duplicate-tab/)
  tabs.pop()
  caps.focused = true
  await assert.rejects(editor.verify('test', true), /editor-active/)
  caps.privateMarkers = false
  caps.focused = false
  assert.equal((await editor.verify('test', true)).privateMarkers, false)
  caps.signedIn = null
  await assert.rejects(editor.verify('test', true), /sign-in-unconfirmed/)
  caps.signedIn = true
  events.emit('event', { sessionId: 'one', method: 'Runtime.executionContextsCleared', params: {} })
  await assert.rejects(editor.verify('test'), /context-changed/)
  await editor.close()
})

test('pipe correlates split and late replies and never resubmits a lost request', async () => {
  const child = new EventEmitter()
  const input = new PassThrough(), output = new PassThrough()
  child.stdio = [null, null, null, input, output]
  let sent = 0
  input.on('data', () => sent++)
  const pipe = protocol(child)
  const one = pipe.send('first'), two = pipe.send('second')
  output.write('{"id":2,"result":"two"}\0{"id":')
  output.write('1,"result":"one"}\0')
  assert.deepEqual(await Promise.all([one,two]), ['one','two'])
  await assert.rejects(pipe.send('late', {}, undefined, 5), /timeout/)
  output.write('{"id":3,"result":"late"}\0')
  const lost = pipe.send('last')
  child.emit('exit')
  await assert.rejects(lost, /disconnected/)
  assert.equal(sent, 4)
})

test('pipe refuses malformed frames and EOF without waiting for process exit', async () => {
  for (const bad of ['null\0', '[]\0', 'invalid\0', null]) {
    const child = new EventEmitter()
    const input = new PassThrough(), output = new PassThrough()
    child.stdio = [null, null, null, input, output]
    let writes = 0
    input.on('data', () => writes++)
    const pipe = protocol(child)
    const pending = pipe.send('one', {}, undefined, 1500)
    if (bad === null) output.end()
    else output.write(bad)
    await assert.rejects(pending, /browser-disconnected/)
    await assert.rejects(pipe.send('two'), /browser-disconnected/)
    assert.equal(writes, 1)
  }
})

test('browser transport uses real inherited pipes 3 and 4 and waits for the owned process to exit', async t => {
  // No browser or network. An ordinary child reads the same NUL-framed
  // requests and echoes a UTF-8 payload across multiple pipe buffers.
  const program = String.raw`
    const { readSync, writeSync } = require('node:fs')
    const chunk = Buffer.alloc(8192)
    let pending = Buffer.alloc(0)
    for (;;) {
      const n = readSync(3, chunk)
      if (!n) process.exit(2)
      pending = Buffer.concat([pending, chunk.subarray(0, n)])
      const end = pending.indexOf(0)
      if (end < 0) continue
      const { id, method, sessionId, params } = JSON.parse(pending.subarray(0, end))
      if (method === 'Browser.close') process.exit(0)
      if (method !== 'echo' || id !== 1) process.exit(3)
      const bytes = Buffer.from(JSON.stringify({ id, sessionId, result: params }) + '\0')
      for (let i = 0; i < bytes.length;) i += writeSync(4, bytes, i, Math.min(4093, bytes.length - i))
      pending = pending.subarray(end + 1)
    }
  `
  const child = spawn(process.execPath, ['--input-type=commonjs', '-e', program], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], timeout: 18000
  })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  const pipe = protocol(child)
  const data = { text: 'é 💡 '.repeat(20000) }
  assert.deepEqual(await pipe.send('echo', data, 'trial'), data)
  await pipe.close()
  assert.deepEqual(await closed, [0, null])
  await assert.rejects(pipe.send('echo'), /browser-disconnected/)
})

test('shutdown only drains the remaining time since the latest browser write', async () => {
  let clock = 10
  const waits = []
  const grace = shutdownGrace(() => clock, async ms => waits.push(ms))
  await grace.drain()
  assert.deepEqual(waits, [])
  grace.noteWrite()
  clock += 4100
  grace.noteWrite()
  clock += 250.5
  await grace.drain()
  assert.deepEqual(waits, [4750])
  clock += 4800
  await grace.drain()
  assert.deepEqual(waits, [4750])
})


test('after sign-in a locked pipe can only create a hidden target and cannot send input', async () => {
  const child = new EventEmitter()
  const input = new PassThrough(), output = new PassThrough()
  child.stdio = [null, null, null, input, output]
  const calls = []
  input.on('data', bytes => {
    const call = JSON.parse(bytes.toString().slice(0, -1))
    calls.push(call.method)
    output.write(JSON.stringify({ id:call.id, result:{} }) + '\0')
  })
  const pipe = protocol(child)
  pipe.restrictToBackground()
  pipe.restrictToBackground(false)
  for (const method of ['Input.dispatchKeyEvent','Page.bringToFront','Target.activateTarget','Browser.setWindowBounds']) {
    await assert.rejects(pipe.send(method), /browser-background-unavailable/)
  }
  await assert.rejects(pipe.send('Target.createTarget', { url:'about:blank', background:true }), /browser-background-unavailable/)
  await pipe.send('Target.createTarget', { url:'about:blank', background:true, hidden:true })
  assert.deepEqual(calls, ['Target.createTarget'])
  child.emit('exit')
})
