import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { check } from './commands.mjs'
import { validKey } from './browser-home.mjs'

const events = channel('creative-figma.browser')
const origin = 'https://www.figma.com'
function route(target) {
  if (target?.type !== 'page' || typeof target.url !== 'string') return
  let parsed
  try { parsed = new URL(target.url) } catch { return }
  if (parsed.origin === origin && !parsed.username && !parsed.password &&
      target.url.startsWith(origin + '/')) return parsed.pathname
}

export function editorKey(target) {
  const key = /^\/(?:design|file)\/([a-zA-Z0-9]{1,128})(?:\/|$)/.exec(route(target))?.[1]
  return validKey(key) ? key : undefined
}

export function summary(targets) {
  const files = targets.filter(editorKey)
  const login = targets.some(t => /^\/(?:login|signup|oauth)(?:\/|$)/.test(route(t)))
  return { designTabs: files.length, connected: true, signedIn: login && !files.length ? false : null }
}

export function select(targets, key) {
  check(validKey(key), 'invalid-file-key')
  const matching = targets.filter(target => editorKey(target) === key)
  check(matching.length, summary(targets).signedIn === false ? 'browser-sign-in-required' : 'browser-file-missing')
  check(matching.length === 1, 'browser-duplicate-tab')
  check(matching[0].targetId && !matching[0].subtype, 'browser-editor-unavailable')
  return matching[0]
}

// This fixed probe returns capability flags only. A URL, a title or a
// successful login alone cannot establish a writable Figma context.
function capability(key, title, monitor) {
  try {
    if (typeof figma !== 'object' || !figma?.root || !figma.currentPage) return null
    const f = figma
    let k, signedIn = null
    try {
      if (f.currentUser) signedIn = true
    } catch { /* private user information is optional */ }
    try { k = f.fileKey } catch { /* the URL is independently pinned */ }
    const p = f.currentPage
    let privateMarkers = false
    try {
      privateMarkers = typeof p.setPluginData === 'function' &&
        typeof p.getPluginData('creative-figma-operation') === 'string'
    } catch { /* mandatory for writing */ }
    const required = ['createPage', 'createFrame', 'createText', 'createComponent', 'getNodeByIdAsync',
      'createRectangle', 'loadFontAsync', 'base64Encode']
    return {
      ...(monitor && { view: { page: p.id, selection: p.selection.map(node => node.id),
        viewport: { center: f.viewport.center, zoom: f.viewport.zoom } } }),
      signedIn, matches: (!k || k === key) && (!title || title === f.root.name),
      editor: f.editorType === 'figma' && !!f.viewport && !!p.selection,
      privateMarkers,
      missing: required.filter(name => typeof f[name] !== 'function'),
      pageLoading: typeof p.loadAsync === 'function',
      focused: typeof document === 'object' ? document.hasFocus() : null
    }
  } catch { return null }
}

export async function targets(pipe) {
  return (await pipe.send('Target.getTargets')).targetInfos
}

// Pin Chrome's globally unique execution context ID. Numeric IDs can be
// recycled on navigation. Rediscovery belongs to explicit setup only.
export async function attach(pipe, key, title) {
  const target = select(await targets(pipe), key)
  const targetId = target.targetId
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true })
  const send = (command, params, ms) => pipe.send(command, params, sessionId, ms)
  const contexts = new Map()
  let attached = true, selected, frame, loader, instance, generation = 0
  function event({ method, params, sessionId: id }) {
    if (method === 'Target.detachedFromTarget' && params.sessionId === sessionId) attached = false
    if (id !== sessionId) return
    if (method === 'Runtime.executionContextCreated') {
      const ctx = params.context
      if (ctx.uniqueId && ctx.origin === origin) {
        if (selected && ctx.auxData?.frameId === frame && ctx.uniqueId !== selected.uniqueId) attached = false
        contexts.set(ctx.id, ctx)
      }
    }
    if (method === 'Runtime.executionContextDestroyed') {
      if (contexts.get(params.executionContextId) === selected && selected) attached = false
      contexts.delete(params.executionContextId)
    }
    if (method === 'Runtime.executionContextsCleared') {
      generation++
      contexts.clear()
      if (selected) attached = false
    }
    if (method === 'Page.frameNavigated' && frame && params.frame.id === frame &&
        params.frame.loaderId !== loader) attached = false
    if (method === 'Page.navigatedWithinDocument' && params.frameId === frame) generation++
  }
  pipe.events.on('event', event)
  async function close() {
    attached = false
    pipe.events.off('event', event)
    await pipe.send('Target.detachFromTarget', { sessionId }).catch(() => {})
  }
  async function probe(ctx, expected) {
    const response = await send('Runtime.evaluate', {
      expression: '(' + capability + ')(' + JSON.stringify(key) + ',' + JSON.stringify(expected ?? null) + ',' + events.hasSubscribers + ')',
      uniqueContextId: ctx.uniqueId, returnByValue: true, silent: true, userGesture: false
    })
    check(!response.exceptionDetails, 'browser-api-unavailable')
    const value = response.result.value
    if (value?.view) {
      const { view, ...info } = value
      if (value.matches && selected === ctx) events.publish({ event: 'view', at: new Date().toISOString(),
        tab: instance, targetActive: info.focused, ...view })
      return info
    }
    return value
  }
  try {
    await send('Page.enable')
    const { frameTree } = await send('Page.getFrameTree')
    frame = frameTree.frame.id
    loader = frameTree.frame.loaderId
    check(editorKey({ type: 'page', url: frameTree.frame.url }) === key, 'browser-context-changed')
    await send('Runtime.enable')
    const candidates = []
    for (const ctx of contexts.values()) {
      if (ctx.auxData?.frameId !== frame) continue
      const result = await probe(ctx, title)
      if (result) candidates.push(ctx)
    }
    check(candidates.length, 'browser-api-unavailable')
    check(candidates.length === 1, 'browser-ambiguous-context')
    selected = candidates[0]
    instance = createHash('sha256').update(JSON.stringify([targetId, loader, selected.uniqueId])).digest('hex')
    const epoch = generation
    function valid() {
      check(attached && epoch === generation && contexts.get(selected.id) === selected, 'browser-context-changed')
    }
    async function verify(expectedTitle, write = false) {
      valid()
      check(select(await targets(pipe), key).targetId === targetId, 'browser-context-changed')
      const capabilities = await probe(selected, expectedTitle)
      valid()
      check(capabilities?.editor, 'browser-api-unavailable')
      check(capabilities.matches, 'document-mismatch')
      if (write) {
        check(capabilities.signedIn === true, 'browser-sign-in-unconfirmed')
        check(capabilities.pageLoading && !capabilities.missing.length, 'browser-capability-missing')
        check(capabilities.focused === false, 'browser-editor-active')
      }
      return capabilities
    }
    const capabilities = await verify(title)
    return { key, instance, capabilities, verify, valid, send, context: selected.uniqueId, close }
  } catch (error) { await close(); throw error }
}

// Only navigate a blank window created by this setup. If Chrome ignored
// the initial state, fail without loading the file or moving a window.
async function openInactive(pipe, url) {
  const { targetId } = await pipe.send('Target.createTarget', {
    url: 'about:blank', background: true, newWindow: true, windowState: 'normal'
  })
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true })
  try {
    for (let i = 0; i < 2; i++) {
      if (i) await delay(300)
      const blank = await pipe.send('Runtime.evaluate', {
        expression: 'location.href === "about:blank" && !document.hasFocus()',
        returnByValue: true, silent: true, userGesture: false
      }, sessionId)
      check(!blank.exceptionDetails && blank.result?.value === true, 'browser-background-unavailable')
    }
    const navigation = await pipe.send('Page.navigate', { url }, sessionId)
    check(!navigation.errorText && !navigation.isDownload, 'browser-editor-unavailable')
    return targetId
  } finally { await pipe.send('Target.detachFromTarget', { sessionId }).catch(() => {}) }
}

// Only setup may open a missing file. Never promote a background target
// or create another tab on a timeout, an ambiguous result or a redirect.
export async function openEditor(pipe, key, title, open, background = false) {
  check(validKey(key), 'invalid-file-key')
  const current = await targets(pipe)
  let created
  if (open === true && !current.some(t => editorKey(t) === key)) {
    const url = origin + '/design/' + key
    created = background ? await openInactive(pipe, url) :
      (await pipe.send('Target.createTarget', { url, background: false })).targetId
  }
  const deadline = Date.now() + 20000
  for (;;) {
    try {
      if (created) check(select(await targets(pipe), key).targetId === created, 'browser-context-changed')
      return await attach(pipe, key, title)
    } catch (error) {
      if (!created || Date.now() >= deadline || !['browser-file-missing', 'browser-api-unavailable',
        'browser-command-refused', 'browser-context-changed'].includes(error.message)) throw error
      await delay(400)
    }
  }
}
