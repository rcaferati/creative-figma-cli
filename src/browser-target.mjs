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

// Chrome reports a hidden page as "other". Only an ID created by this
// exact private pipe can acquire page status. Never adopt another target.
const virtual = new WeakMap()
export async function targets(pipe) {
  const owned = virtual.get(pipe)
  return (await pipe.send('Target.getTargets')).targetInfos.map(t =>
    t.type === 'other' && owned?.has(t.targetId) ? { ...t, type:'page' } : t)
}

async function noWindow(pipe, targetId) {
  try { await pipe.send('Browser.getWindowForTarget', {targetId}) }
  catch (error) {
    if (error.message === 'browser-window-absent') return
    throw error
  }
  throw Error('browser-background-unavailable')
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
      const hidden = virtual.get(pipe)?.has(targetId)
      if (hidden) await noWindow(pipe, targetId)
      const capabilities = await probe(selected, expectedTitle)
      valid()
      check(capabilities?.editor, 'browser-api-unavailable')
      check(capabilities.matches, 'document-mismatch')
      if (hidden) check(capabilities.focused === false, 'browser-editor-active')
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

// Keep the sizing session attached for the lifetime of the hidden target.
// The separate editor connection still pins the execution context and key.
async function openInactive(pipe, url) {
  const { targetId } = await pipe.send('Target.createTarget', {
    url: 'about:blank', hidden:true, background:true
  })
  if (!virtual.has(pipe)) virtual.set(pipe, new Map())
  const owned = virtual.get(pipe)
  check(typeof targetId === 'string' && targetId && !owned.has(targetId), 'browser-background-unavailable')
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten:true })
  const send = (method, params) => pipe.send(method, params, sessionId)
  const probe = async expression => {
    const r = await send('Runtime.evaluate', {expression, returnByValue:true, silent:true, userGesture:false})
    return !r.exceptionDetails && r.result?.value === true
  }
  try {
    // No platform focus, tab activation, pointer or visible fallback.
    for (let i=0; i<2; i++) {
      if (i) await delay(100)
      await noWindow(pipe, targetId)
      check(await probe('location.href === "about:blank" && document.hidden && !document.hasFocus()'),
        'browser-background-unavailable')
    }
    await send('Emulation.setDeviceMetricsOverride', {width:1440,height:960,deviceScaleFactor:1,mobile:false})
    await noWindow(pipe, targetId)
    // A virtual canvas needs animation callbacks during initialization.
    // Remove renderer-only emulation before any observation or task.
    try {
      await send('Emulation.setFocusEmulationEnabled', {enabled:true})
      await noWindow(pipe, targetId)
      const navigation = await send('Page.navigate', {url})
      check(!navigation.errorText && !navigation.isDownload, 'browser-editor-unavailable')
      for (let i=0; i<30; i++) {
        await delay(400)
        await noWindow(pipe, targetId)
        const info = (await pipe.send('Target.getTargetInfo', {targetId})).targetInfo
        check(info.targetId === targetId, 'browser-context-changed')
        if (info.url === 'about:blank') continue
        const path = route({...info, type:'page'})
        if (/^\/(login|signup|oauth)(\/|$)/.test(path)) throw Error('browser-sign-in-required')
        check(editorKey({...info, type:'page'}) === url.split('/').at(-1), 'browser-context-changed')
        if (await probe('typeof figma === "object" && !!figma.root && !!figma.currentPage')) break
      }
    } finally {
      await send('Emulation.setFocusEmulationEnabled', {enabled:false})
    }
    await delay(150)
    await noWindow(pipe, targetId)
    check(await probe('document.hidden && !document.hasFocus()'), 'browser-background-unavailable')
    owned.set(targetId, sessionId)
    return targetId
  } catch (error) {
    await pipe.send('Target.detachFromTarget', {sessionId}).catch(() => {})
    await pipe.send('Target.closeTarget', {targetId}).catch(() => {})
    throw error
  }
}

// Only setup may open a missing file. Never promote a background target
// or create another tab on a timeout, an ambiguous result or a redirect.
export async function openEditor(pipe, key, title, open, background = false) {
  check(validKey(key), 'invalid-file-key')
  const current = await targets(pipe)
  if (background) {
    const existing = current.filter(t => editorKey(t) === key)
    check(existing.every(t => virtual.get(pipe)?.has(t.targetId)), 'browser-background-unavailable')
  }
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
