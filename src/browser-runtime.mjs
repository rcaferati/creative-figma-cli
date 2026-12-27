import { taskTimeout } from './task-budget.mjs'
import { channel as diagnostics } from 'node:diagnostics_channel'
import { EventEmitter } from 'node:events'
import { check } from './commands.mjs'
import { associations } from './browser-proof.mjs'
import { deliverBrowser } from './local.mjs'
import { browserHome, checkBinding } from './browser-home.mjs'
import { waitForFonts } from '../bridge/font-readiness.mjs'
import { fontTimeout } from './font-diagnostics.mjs'

const events = diagnostics('creative-figma.browser')

// Serialized in the selected context. No global variables, event bridge or
// network requests. The owner holds a single-use sequence of request/response
// pairs by reference. The installed function contains only the staged role.
function browserTask(start, key, rows, waitForFonts, fontTimeoutMs) {
  const url = location.href
  let taken = false, done = false, waiting
  let request = Promise.withResolvers()
  const takeover = () => { taken = true }
  window.addEventListener('focus', takeover)
  function valid() {
    return !taken && !done && !document.hasFocus() && location.href === url &&
      location.origin === 'https://www.figma.com' && location.pathname.split('/')[2] === key
  }
  function finish() {
    window.removeEventListener('focus', takeover)
    done = true
    request.resolve(null)
  }
  // Private correlations scoped to live node IDs. They never become
  // document properties, shared plugin data or browser globals.
  const metadata = new Map(rows.map(([id, tag, value]) => [id + '/' + tag, value]))
  let remaining = fontTimeoutMs, missingFonts, failedLoad
  const now = () => typeof performance === 'object' ? performance.now() : Date.now()
  async function fonts(read, check) {
    function guard() {
      if (!valid()) throw Error('context-changed')
      check()
    }
    const begin = now()
    try {
      return await waitForFonts(read, { timeoutMs: remaining, guard, now })
    } catch (error) {
      if (error.message === 'browser-font-unavailable') missingFonts = error.missingFonts
      throw error
    } finally {
      remaining = Math.max(0, Math.floor(remaining - (now() - begin)))
    }
  }
  // A rejected load has no node flag. A trusted recipe can try a fallback,
  // so report the last request only if the task actually fails on a font.
  function fontFailure(font) {
    failedLoad = { family: font?.family, style: font?.style }
    return Error('browser-font-unavailable')
  }
  const transport = { valid, fonts, fontFailure, tags: {
    read(node, tag) { return metadata.get(node.id + '/' + tag) ?? '' },
    save(node, tag, value) {
      const id = node.id + '/' + tag
      if (!valid() || metadata.has(id)) throw Error('draft-checkpoint-invalid')
      metadata.set(id, value)
    }
  } }
  async function exchange(endpoint, { headers, body }) {
    if (done || waiting) throw Error('context-changed')
    // Each /next is a new reader or resident task. Never wait after
    // authorization, including during a writer's final baseline check.
    if (endpoint.endsWith('/next')) {
      remaining = fontTimeoutMs
      failedLoad = missingFonts = undefined
    }
    if (endpoint.endsWith('/authorize')) remaining = 0
    if (endpoint.endsWith('/blocked')) {
      const data = JSON.parse(body)
      if (missingFonts) body = JSON.stringify({ ...data, reason: 'browser-font-unavailable', missingFonts })
      else if (failedLoad && data.reason === 'browser-font-unavailable') {
        body = JSON.stringify({ ...data, failedFontLoad: failedLoad })
      }
    }
    const response = Promise.withResolvers()
    waiting = response
    request.resolve({ endpoint, body, ticket: headers['X-Creative-Figma'], valid: valid() })
    const reply = await response.promise
    if (reply?.disconnected && valid() && endpoint.endsWith('/next')) throw Error('idle-disconnect')
    if (!valid() || !reply) return { ok: false }
    return { ok: reply.ok, json: async () => JSON.parse(reply.body) }
  }
  return function step(message) {
    if (message?.stop) {
      finish()
      waiting?.resolve(null)
      return null
    }
    if (!valid()) { finish(); return { valid: false } }
    if (!waiting) {
      if (message !== null) throw Error('unexpected-reply')
      Promise.resolve(start(exchange, transport)).then(finish, finish)
    } else {
      const current = waiting
      waiting = undefined
      request = Promise.withResolvers()
      current.resolve(message)
    }
    return request.promise
  }
}

// Adapt the existing checked bridge protocol without a loopback listener.
// The only accepted destination is this operation's in-memory receiver.
function exchange(handler, message, abort) {
  const { endpoint, ticket, body } = message
  check(typeof endpoint === 'string' && /^owned:\/\/(?:task\/)?[a-z]+$/.test(endpoint) &&
    typeof ticket === 'string' && typeof body === 'string' && Buffer.byteLength(body) <= 32 * 1024 * 1024,
  'unexpected-bridge-message')
  const req = { method: 'POST', url: endpoint.slice('owned:/'.length),
    headers: { 'x-creative-figma': ticket }, async * [Symbol.asyncIterator]() { yield Buffer.from(body) } }
  const result = Promise.withResolvers()
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, headersSent: false, setHeader() {},
    writeHead(status) { this.status = status; this.headersSent = true; return this },
    end(body) {
      this.writableEnded = true
      result.resolve({ ok: this.status === 200, body })
      this.emit('close')
    },
    destroy() {
      this.destroyed = true
      result.resolve(req.url === '/next' ? { disconnected: true } : { ok: false })
      this.emit('close')
    }
  })
  const stop = () => res.destroy()
  abort.throwIfAborted()
  abort.addEventListener('abort', stop, { once: true })
  Promise.resolve(handler(req, res)).catch(result.reject)
  return result.promise.finally(() => abort.removeEventListener('abort', stop))
}

export function browserRuntime(root, editor, binding, lifetime, noteWrite = () => {}) {
  let channel
  function verifyHome() {
    checkBinding(binding, browserHome(root)?.binding)
    check(editor.key === binding.fileKey, 'backend-target-mismatch')
  }
  function listen(handler) {
    check(!channel, 'browser-busy')
    const current = { handler, abort: new AbortController() }
    channel = current
    return { url: 'owned:/', async close() {
      current.abort.abort()
      await current.release?.()
      if (channel === current) channel = undefined
    } }
  }
  async function launch({ title, fileKey, signal, onReady, write = false, reader = false }) {
    const owner = channel
    check(owner && !owner.started, 'browser-busy')
    owner.started = true
    check(!fileKey || fileKey === editor.key, 'document-mismatch')
    async function checkContext(writer = write) {
      verifyHome()
      check(owner === channel, 'browser-context-changed')
      const info = await editor.verify(title, writer)
      check(info.focused === false, 'browser-editor-active')
    }
    await checkContext()
    signal?.throwIfAborted()
    let entry, code, cancelled = false
    const closed = Promise.withResolvers()
    function stage(source) {
      check(!entry && typeof source === 'string', 'unexpected-bridge-message')
      entry = source
      return () => { cancelled = true }
    }
    deliverBrowser(binding, stage, () => onReady({ documentKey: fileKey ? 'matching' : 'unavailable' }))
    check(entry, 'missing-browser-task')
    // Only locally bundled functions can get here. Data and recipes never
    // arrive as code through an IPC verb. No JS command is exposed to clients.
    const markers = reader ? [] : associations(root, binding)
    const expression = '(' + browserTask + ')((fetch,transport)=>(' + entry + '),' +
      JSON.stringify(editor.key) + ',' + JSON.stringify(markers) + ',' + waitForFonts + ',' + fontTimeout() + ')'
    const installed = await editor.send('Runtime.evaluate', { expression, uniqueContextId: editor.context,
      returnByValue: false, silent: true, userGesture: false })
    const objectId = installed.result?.objectId
    check(!installed.exceptionDetails && objectId, 'browser-api-unavailable')
    async function step(message, timeout) {
      const response = await editor.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: 'function(value){return this(value)}', arguments: [{ value: message }],
        awaitPromise: true, returnByValue: true, silent: true, userGesture: false
      }, timeout)
      check(!response.exceptionDetails, 'browser-context-changed')
      return response.result.value
    }
    owner.release = async () => {
      cancelled = true
      await step({ stop: true }, 2500).catch(() => {})
      await editor.send('Runtime.releaseObject', { objectId }, 2500).catch(() => {})
    }
    async function pump() {
      let reply = null, operation
      while (!cancelled) {
        const message = await step(reply, taskTimeout)
        if (cancelled || message === null) return
        check(message.valid === true, 'browser-context-changed')
        const permit = message.endpoint.endsWith('/authorize')
        await checkContext(permit || write)
        if (operation && message.endpoint.endsWith('/complete')) {
          noteWrite()
          events.publish({ event: 'confirmation', operation, at: new Date().toISOString() })
          operation = undefined
        }
        reply = await exchange(owner.handler, message, owner.abort.signal)
        if (cancelled) return
        if (reply.disconnected && message.endpoint.endsWith('/next')) continue
        if (!reply.ok) return
        if (message.endpoint.endsWith('/claim')) code = JSON.parse(reply.body).code
        // Responses can have waited for an operator or long-lived reader.
        // Recheck identity after waiting, including before permit delivery.
        await checkContext(permit || write)
        if (permit) {
          const authorized = JSON.parse(reply.body)
          check(Date.now() < authorized.deadline, 'approval-expired')
          operation = authorized.operation
          noteWrite()
          events.publish({ event: 'submission', operation, at: new Date().toISOString() })
        }
      }
    }
    pump().catch(error => {
      if (!cancelled) {
        closed.reject(error)
        lifetime.abort(error)
      }
    })
    return { closed: closed.promise, close() { closed.resolve() }, checkContext,
      readPairingCode() { check(/^\d{8}$/.test(code), 'pairing-failed'); return code } }
  }
  return { driver: { launch, instance: editor.instance }, number: listen,
    signal: lifetime.signal, active: () => Boolean(channel) }
}
