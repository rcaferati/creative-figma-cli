// Used only by disposable test installations. No Chrome process, editor,
// debugging port or remote input. Run the shipped bundles in a VM against
// the same in-memory Figma fixture and synthetic PNGs as the Desktop tests.
import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { fixture } from '../../examples/last-light/fixture.mjs'
import { editor } from './drawing.mjs'
import { editableFrames } from './editable.mjs'

export function executable() {}

export function shutdownGrace() {
  return { noteWrite() {}, async drain() {} }
}

export function launchChrome(profile) {
  const home = dirname(profile)
  const record = event => appendFileSync(join(home, 'events'), event + '\n', { mode: 0o600 })
  process.once('exit', () => record('owner-exit'))
  const reload = join(home, 'reload')
  const drop = join(home, 'drop-completion')
  const missing = join(home, 'missing-font')
  const figma = fixture()
  editor(figma)
  const clones = editableFrames(figma, { layout: true })
  figma.fileKey = 'A'
  figma.currentUser = {}
  figma.root.children.splice(1)
  figma.currentPage.children.length = figma.currentPage.selection.length = 0
  // In the browser these methods can exist and still reject plugin data.
  function noMetadata(node) {
    node.getPluginData = () => { throw Error('private-markers-unavailable') }
    node.setPluginData = () => { record('metadata-write'); throw Error('private-markers-unavailable') }
    return node
  }
  noMetadata(figma.root)
  noMetadata(figma.currentPage)
  // These factories are part of the capability probe. The fixture recipe
  // uses frames and text only. Fail any request for unsupported artwork.
  figma.createComponent = figma.createRectangle = figma.loadFontAsync = () => { throw Error('unexpected-factory') }
  const { createPage, createFrame, createText } = figma
  figma.createText = () => {
    const label = noMetadata(createText())
    if (existsSync(missing)) label.fontName = { family: 'IBM Plex Mono', style: 'Medium' }
    return label
  }
  figma.createFrame = () => {
    const frame = noMetadata(createFrame())
    const clone = frame.clone
    frame.clone = function () { return noMetadata(clone.call(this)) }
    return frame
  }
  let proof
  figma.createPage = () => {
    const open = ['operations','promotions'].map(name=>join(home,name)).filter(existsSync)
      .flatMap(dir=>readdirSync(dir).filter(id=>existsSync(join(dir,id,'issued.json')) &&
        !existsSync(join(dir,id,'browser-proof.json'))).map(id=>({dir,id})))
    const dir = open[0]?.dir
    const issued = open.map(entry=>entry.id)
    record(issued.length === 1 ? 'create' : 'missing-permit')
    if (issued.length !== 1) throw Error('missing-permit')
    proof = join(dir, issued[0], 'browser-proof.json')
    return noMetadata(createPage())
  }
  const tabs = ['B', 'A'].map(targetId => ({ type: 'page', title: figma.root.name, targetId,
    url: 'https://www.figma.com/design/' + targetId + '/Last-Light' }))
  const recents = existsSync(join(dirname(home), 'recents'))
  let restricted = false, virtual = false
  if (recents) record('owner')
  const events = new EventEmitter()
  const sessions = new Set()
  const objects = new Map()
  let generation = 0, serial = 0, world, awaitingCompletion = false
  const contextId = () => 'context-' + generation
  function load() {
    for (const sessionId of sessions) {
      events.emit('event', { method: 'Runtime.executionContextsCleared', params: {}, sessionId })
    }
    generation++
    objects.clear()
    world = createContext({ figma, setTimeout, clearTimeout, location: new URL(tabs[1].url),
      document: { hasFocus: () => false }, window: new EventTarget() })
    record('load')
  }
  load()
  const byValue = value => ({ result: { value: JSON.parse(JSON.stringify(value)) } })
  async function send(method, args, sessionId) {
    if (existsSync(reload)) {
      const replacement = readFileSync(reload, 'utf8')
      unlinkSync(reload)
      // Simulate a replacement that preserves every observable property
      // (including the exported PNGs) except the indicated native ID.
      const draft = figma.root.children[1]
      if (replacement === 'page') draft.id = '91:1'
      if (replacement === 'frame') draft.children[0].id = '92:1'
      if (replacement === 'copy') clones[0].id = '93:1'
      if (replacement === 'font-unavailable') draft.children[0].children[0].hasMissingFont = true
      if (replacement === 'fonts') {
        // Expose a missing font on the first inspection, then make it
        // available only after the observer yields to the event loop.
        const label = draft.children[0].children[0]
        let pending = true, started = false
        Object.defineProperty(label, 'hasMissingFont', { get() {
          if (!started) {
            started = true
            record('font-pending')
            setTimeout(() => { pending = false; record('font-ready') }, 0)
          }
          return pending
        } })
      }
      load()
    }
    if (method === 'Browser.getVersion') return { product: 'Chrome/100.0.0.0' }
    if (recents) {
      if (method === 'Target.getTargets') return { targetInfos: virtual ? [tabs[1]] : [] }
      if (method === 'Target.createTarget') {
        if (!restricted || virtual || !args.hidden || !args.background || args.url !== 'about:blank') throw Error('unsafe-target')
        virtual = true
        record('hidden')
        tabs[1].type = 'other'
        return { targetId:'A' }
      }
      if (method === 'Target.getTargetInfo') return { targetInfo:tabs[1] }
      if (method === 'Browser.getWindowForTarget') throw Error('browser-window-absent')
      if (method === 'Runtime.evaluate' && sessionId === 'session-1') return byValue(true)
      if (method === 'Emulation.setDeviceMetricsOverride' || method === 'Emulation.setFocusEmulationEnabled') return {}
      if (method === 'Page.navigate' && args.url === 'https://www.figma.com/design/A') return {}
    }
    if (method === 'Target.getTargets') return { targetInfos: tabs }
    if (method === 'Target.attachToTarget') {
      if (args.targetId !== 'A') throw Error('wrong-tab')
      const id = 'session-' + ++serial
      sessions.add(id)
      return { sessionId: id }
    }
    if (method === 'Target.detachFromTarget') { sessions.delete(args.sessionId); return {} }
    if (!sessions.has(sessionId)) throw Error('unknown-session')
    if (method === 'Page.enable') return {}
    if (method === 'Page.getFrameTree') return { frameTree: { frame: {
      id: 'main', loaderId: 'loader-' + generation, url: tabs[1].url
    } } }
    if (method === 'Runtime.enable') {
      events.emit('event', { sessionId, method: 'Runtime.executionContextCreated', params: { context: {
        id: 1, uniqueId: contextId(), origin: 'https://www.figma.com', auxData: { frameId: 'main' }
      } } })
      return {}
    }
    if (method === 'Runtime.releaseObject') {
      if (objects.delete(args.objectId)) record('release')
      return {}
    }
    if (args.userGesture !== false || !args.silent) throw Error('unsafe-evaluation')
    if (method === 'Runtime.evaluate') {
      if (args.uniqueContextId !== contextId()) throw Error('browser-context-changed')
      const result = runInContext(args.expression, world)
      if (args.returnByValue) return byValue(result)
      if (typeof result !== 'function') throw Error('unexpected-bundle')
      const objectId = 'bundle-' + ++serial
      objects.set(objectId, result)
      record(args.expression.includes('drawTwin') ? 'writer' : 'reader')
      return { result: { objectId } }
    }
    if (method === 'Runtime.callFunctionOn') {
      const task = objects.get(args.objectId)
      if (!task) throw Error('browser-context-changed')
      if (args.functionDeclaration !== 'function(value){return this(value)}' || !args.awaitPromise ||
        !args.returnByValue || args.arguments.length !== 1) throw Error('unexpected-invocation')
      const value = await task(structuredClone(args.arguments[0].value))
      if (value?.endpoint) record(value.endpoint)
      if (value?.endpoint?.endsWith('/authorize')) {
        awaitingCompletion = true
        proof = undefined
      }
      if (awaitingCompletion && value?.endpoint?.endsWith('/complete')) {
        awaitingCompletion = false
        if (proof && existsSync(proof)) record('proof-before-complete')
        if (existsSync(missing)) {
          unlinkSync(missing)
          figma.root.children[1].children[0].children[0].hasMissingFont = true
        }
        if (existsSync(drop)) {
          unlinkSync(drop)
          record('lost-confirmation-' + clones.length)
          throw Error('browser-disconnected')
        }
      }
      return byValue(value)
    }
    throw Error('unexpected-browser-command')
  }
  return { events, send, restrictToBackground() { restricted = true; record('restricted') }, async close() { record('stop') } }
}
