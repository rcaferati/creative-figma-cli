import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { launchArguments } from '../src/browser-pipe.mjs'
import { openEditor } from '../src/browser-target.mjs'
import { browserSetup } from '../src/browser-client.mjs'
import { browserHome } from '../src/browser-home.mjs'
import { temporaryHome } from './support/home.mjs'

test('background setup refuses first sign-in and implicit file selection before launch', async t => {
  const { root, cleanup } = temporaryHome('cf-background-')
  t.after(cleanup)
  const expected = process.platform === 'darwin' ? /browser-background-setup-required/ : /unsupported-browser-platform/
  const args = ['--browser', '--background']
  await assert.rejects(browserSetup([...args, '--file-key', 'A'], root), expected)
  assert.equal(browserHome(root), undefined)
  browserHome(root, true)
  await assert.rejects(browserSetup(args, root), expected)
  await assert.rejects(browserSetup([...args, '--background'], root), /unexpected-options/)
  await assert.rejects(browserSetup([...args, '--file-key', 'new'], root), /invalid-file-key/)
})

test('explicit Mac background setup starts Chrome without a window or startup URL', () => {
  const profile = '/private/tmp/Creative Figma profile'
  const args = launchArguments(profile, 'darwin', true)
  assert.ok(args.includes('--no-startup-window'))
  assert.ok(args.every(arg => arg.startsWith('--') && !arg.startsWith('--headless')))
  assert.ok(args.includes('--remote-debugging-pipe'))
  assert.deepEqual(args.filter(arg => arg.startsWith('--user-data-dir=')), ['--user-data-dir=' + profile])
  assert.ok(!args.some(arg => arg.startsWith('--remote-debugging-port') || /https?:\/\//.test(arg)))
  assert.throws(() => launchArguments(profile, 'win32', true))
  for (const platform of ['darwin', 'win32']) {
    const visible = launchArguments(profile, platform)
    assert.ok(!visible.some(arg => arg.startsWith('--headless') || arg === '--no-startup-window'))
    assert.ok(visible.includes('https://www.figma.com/files/recents-and-sharing'))
    for (const flag of ['--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows']) {
      assert.ok(visible.includes(flag) && args.includes(flag))
    }
  }
})

const url = 'https://www.figma.com/design/A'
const blank = { url: 'about:blank', background:true, hidden:true }

function browser({ probes = [{}, {}], navigationError, visible=false, windowError, restore=true } = {}) {
  const events = new EventEmitter()
  const tabs = [{ targetId: 'other', type: 'page', title: 'Same', url: url + 'B' }]
  const focus = [], closed = [], created = [], checks = [], navigations = [], detached = []
  const caps = { editor: true, signedIn: true, pageLoading: true, missing: [], focused: false, matches: true }
  const pipe = { events, async send(method, args, session) {
    switch (method) {
      case 'Browser.getWindowForTarget':
        if (windowError) throw Error(windowError)
        if (visible || caps.window) return {windowId:1}
        throw Error('browser-window-absent')
      case 'Target.getTargetInfo': return {targetInfo:tabs.at(-1)}
      case 'Target.closeTarget': closed.push(args.targetId); return {}
      case 'Emulation.setDeviceMetricsOverride':
        assert.equal(session,'blank')
        assert.ok(args.width>0 && args.height>0)
        return {}
      case 'Emulation.setFocusEmulationEnabled':
        assert.equal(session,'blank')
        focus.push(args.enabled)
        return {}
      case 'Target.getTargets': return { targetInfos: tabs }
      case 'Target.createTarget':
        created.push(args)
        tabs.push({ targetId: 'bound', type: 'other', title: 'Same', url: args.url })
        return { targetId: 'bound' }
      case 'Target.attachToTarget':
        assert.deepEqual(args, { targetId: 'bound', flatten: true })
        return { sessionId: tabs.at(-1).url === 'about:blank' ? 'blank' : 'session' }
      case 'Page.navigate':
        navigations.push(args.url)
        assert.equal(session, 'blank')
        assert.deepEqual(checks, ['blank', 'blank'])
        if (navigationError) return { errorText: navigationError }
        tabs.at(-1).url = args.url
        return { frameId: 'main' }
      case 'Page.enable':
        return {}
      case 'Target.detachFromTarget':
        detached.push(args.sessionId)
        return {}
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main', loaderId: 'load', url } } }
      case 'Runtime.enable':
        events.emit('event', { method: 'Runtime.executionContextCreated', sessionId: 'session',
          params: { context: { id: 1, uniqueId: 'context', origin: 'https://www.figma.com', auxData: { frameId: 'main' } } } })
        return {}
      case 'Runtime.evaluate':
        assert.equal(args.userGesture, false)
        if (session === 'blank') {
          if (focus.length) {
            if (args.expression.includes('figma')) return {result:{value:true}}
            return {result:{value:restore && focus.at(-1)===false}}
          }
          const { href = 'about:blank', focused = false, probeFailed } = probes[checks.length]
          checks.push('blank')
          if (probeFailed) return { exceptionDetails: {} }
          const value = runInNewContext(args.expression, {
            location: { href }, document: { hidden: true, hasFocus: () => focused }
          })
          return { result: { value } }
        }
        assert.equal(session, 'session')
        return { result: { value: caps } }
      default: assert.fail('Unexpected browser action ' + method)
    }
  } }
  return { pipe, created, navigations, checks, caps, detached, focus, closed, tabs }
}

test('background setup opens only the missing editor, preserves focus checks and never activates it', async () => {
  const { pipe, created, navigations, caps, detached, focus } = browser()
  await assert.rejects(openEditor(pipe, 'A', 'Same', false, true), /browser-file-missing/)
  assert.equal(created.length, 0)
  const first = await openEditor(pipe, 'A', 'Same', true, true)
  await first.verify('Same', true)
  caps.focused = true
  await assert.rejects(first.verify('Same', true), /browser-editor-active/)
  caps.focused = false
  await first.close()
  const second = await openEditor(pipe, 'A', 'Same', true, true)
  await second.close()
  assert.deepEqual(created, [blank])
  assert.deepEqual(navigations, [url])
  assert.deepEqual(detached, ['session', 'session'])
  assert.deepEqual(focus,[true,false])
})

for (const [reason, probes] of [
  ['blank page already focused', [{ focused: true }]],
  ['focus stolen between checks', [{}, { focused: true }]],
  ['initial page is not blank', [{ href: 'https://example.org/' }]],
  ['blank page replaced between checks', [{}, { href: 'https://example.org/' }]],
  ['first probe fails', [{ probeFailed: true }]],
  ['second probe fails', [{}, { probeFailed: true }]]
]) {
  test('background setup refuses navigation when ' + reason, async () => {
    const { pipe, created, navigations, detached, checks } = browser({ probes })
    await assert.rejects(openEditor(pipe, 'A', 'Same', true, true), /browser-background-unavailable/)
    assert.equal(checks.length, probes.length)
    assert.deepEqual(created, [blank])
    assert.deepEqual(navigations, [])
    assert.deepEqual(detached, ['blank'])
  })
}

test('a navigation failure never triggers a second window or foreground fallback', async () => {
  const { pipe, created, navigations, detached } = browser({ navigationError: 'net::ERR_FAILED' })
  await assert.rejects(openEditor(pipe, 'A', 'Same', true, true), /browser-editor-unavailable/)
  assert.deepEqual(created, [blank])
  assert.deepEqual(navigations, [url])
  assert.deepEqual(detached, ['blank'])
})

test('a normal window or an ambiguous lookup cannot establish a hidden target', async () => {
  for (const input of [{visible:true},{windowError:'browser-command-refused'}]) {
    const {pipe,navigations,closed,focus}=browser(input)
    await assert.rejects(openEditor(pipe,'A','Same',true,true), /browser-(background-unavailable|command-refused)/)
    assert.deepEqual(navigations,[])
    assert.deepEqual(focus,[])
    assert.deepEqual(closed,['bound'])
  }
})

test('a failed navigation or unsuccessful focus restoration cannot expose an active editor', async () => {
  for (const opt of [{restore:false},{navigationError:'failed'}]) {
    const {pipe,closed,focus}=browser(opt)
    await assert.rejects(openEditor(pipe,'A','Same',true,true))
    assert.deepEqual(focus,[true,false])
    assert.deepEqual(closed,['bound'])
  }
})

test('background setup refuses an existing ordinary tab and checks for window changes on every use',async () => {
  const {pipe,tabs,created,caps} = browser()
  tabs.push({type:'page',targetId:'visible',url})
  await assert.rejects(openEditor(pipe,'A','Same',true,true),/browser-background-unavailable/)
  assert.equal(created.length,0)
  tabs.pop()
  const a=await openEditor(pipe,'A','Same',true,true)
  caps.window=true
  await assert.rejects(a.verify('Same'), /browser-background-unavailable/)
  await a.close()
})

test('quiet setup with no owner neither forks nor creates a profile', {skip:process.platform !== 'darwin'}, async t => {
  const { root, cleanup } = temporaryHome('cf-quiet-')
  t.after(cleanup)
  const { readdirSync } = await import('node:fs')
  browserHome(root, true)
  const files = readdirSync(root)
  await assert.rejects(browserSetup(['--browser','--background','--open','--file-key','A'], root), /browser-standby-required/)
  assert.deepEqual(readdirSync(root), files)
  await assert.rejects(browserSetup(['--browser','--allow-dock'], root), /unexpected-options/)
  const { launchChrome } = await import('../src/browser-pipe.mjs')
  assert.throws(() => launchChrome(root, true), /browser-standby-required/)
})
