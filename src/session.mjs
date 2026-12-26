import { randomUUID } from 'node:crypto'
import { backgroundBinding, check, validate, sessionControl } from './commands.mjs'
import { persistent, sessionInfo } from './continuity.mjs'
import { ready, record, digest } from './local.mjs'
import { receiver } from './receiver.mjs'
import { openSocket } from './socket.mjs'
import { readiness } from './browser-home.mjs'
import { verify } from './verify.mjs'

const limit = 4
const idleMs = 15000
const pairMs = 60000

// This session is the only owner of an individual plugin instance. Dispatch is
// single-shot. The socket accepts typed reads and explicit termination only.
export function start(job, options) {
  return session(job, options)
}

// A proposal gets its own short-lived reader. Never borrow a user's open
// socket or leave a paired reader behind for another process to reuse.
export function captureBaseline(title, node, options, sources) {
  const target = { title }
  check(node === undefined || sources === undefined, 'conflicting-reference')
  const request = sources ?? (node === undefined ? undefined : { kind: 'layers', target: node })
  if (request) validate({ action: 'read', target, request, once: true })
  return session({ action: 'pair', target }, options, { node, request })
}

async function session(job, {
  root, driver, signal, number, idle = job.persistent ? persistent.idle : idleMs,
  pairing = pairMs, claimTimeout, onError = () => {}, codeFromEditor
}, capture) {
  validate(job)
  check(['pair', 'read', 'probe'].includes(job.action), 'unsupported-command')
  if (job.action === 'read') check(job.target.fileKey && !job.code, 'pairing-required')
  const paths = ready(root)
  const session = randomUUID()
  const maxReads = job.persistent ? persistent.reads : limit
  let releasing = false
  let detached = false
  let until = Infinity
  const started = performance.now()
  let desktop, channel, stopSocket, timer, closing, failure, expires
  let count = 0
  let busy = true
  const controller = new AbortController()
  const prompt = new AbortController()
  function close() {
    if (closing) return closing
    clearTimeout(timer)
    stopSocket?.()
    signal?.removeEventListener('abort', abort)
    closing = (async () => {
      try { await channel?.close() } finally {
        if (!releasing) {
          desktop?.close()
          await desktop?.closed
        }
      }
    })()
    return closing
  }
  function interrupt(error) {
    if (closing || failure) return
    failure = error
    prompt.abort()
    // After dispatch, close using EOF so the helper can independently
    // confirm restoration. An abort here would hide the original refusal.
    if (!desktop) controller.abort()
    channel?.fail(error)
    // Once the caller has disconnected, preserve the reason the waiting
    // reader stopped, even when desktop cleanup succeeds.
    if (!busy) close().then(() => onError(error), onError)
  }
  function abort() { interrupt(paths.binding && signal?.reason instanceof Error ? signal.reason : new Error('reader-cancelled')) }
  function active() {
    if (failure) throw failure
    check(!closing, 'reader-closed')
  }
  async function available(duration) {
    active()
    if (!stopSocket) stopSocket = await openSocket(paths.socket, handle, 16384)
    active()
    busy = false
    expires = Math.min(Date.now() + duration, until)
    timer = setTimeout(() => close().catch(onError), Math.max(0, expires - Date.now()))
  }
  async function read(command) {
    const startTime = count ? performance.now() : started
    if (!detached) await desktop.checkContext()
    active()
    const { id, result, binding } = await channel.read(command.request, command.code, until)
    active()
    let verified
    try { verified = verify(command.request, result) } catch { throw new Error('invalid-read-evidence') }
    if (capture?.node && command.request.kind === 'index') {
      check(verified.data.children.some(child => child.id === capture.node), 'unrelated-reference')
    }
    if (!detached) await desktop.checkContext()
    active()
    if (job.persistent && !detached) {
      check(!count && binding === 'paired-instance', 'pairing-required')
      // EOF asks the helper to recheck the target and restore reporting.
      // The plugin and its private channel stay alive. A rejected cleanup
      // invalidates the entire session, including the first receipt.
      releasing = true
      desktop.close()
      await desktop.closed
      active()
      detached = true
      until = Date.now() + persistent.lifetime
    }
    count++
    const last = command.once || count >= maxReads || Date.now() >= until
    if (last) await close()
    else active()
    const receipt = record(paths, {
      id, session, read: count, reused: count > 1, request: command.request, binding: paths.binding && binding !== 'paired-instance' ? 'browser-key' : binding,
      ...(paths.binding && { backend: 'browser', browser: paths.binding, instance: driver.instance }),
      titleHash: digest(job.target.title),
      documentWrites: 0, reader: last ? 'closed' : capture ? 'private' : detached ? 'persistent' : 'reusable',
      ...(job.backgroundKey && count === 1 ? { backgroundPaired: true } : {}),
      ...(detached ? { ...(paths.binding ? { browserVerified: true } : readiness()), expiresAt: new Date(until).toISOString(),
        idleTimeoutMs: idle, remainingReads: last ? 0 : maxReads - count } : {}),
      elapsedMs: Math.round(performance.now() - startTime),
      observedAt: new Date().toISOString()
    }, verified)
    if (!last && !capture) await available(idle)
    return receipt
  }
  async function handle(command) {
    validate(command)
    check(command.action === 'end-reads' || command.action === 'read' || sessionControl(command.action), 'read-only-session')
    active()
    check(!busy, 'reader-busy')
    check(Date.now() < expires, 'reader-expired')
    if (command.session !== undefined) check(detached && command.session === session, 'reader-session-mismatch')
    if (sessionControl(command.action)) {
      if (command.action === 'reconnect') {
        busy = true
        try {
          await channel.reconnect()
          active()
          check(Date.now() < expires, 'reader-expired')
        } finally {
          busy = false
          if (failure) await close()
        }
      }
      return { ...sessionInfo('reader', session, channel, idle, expires, until, paths.binding), remainingReads: maxReads - count }
    }
    if (command.action === 'read') {
      if (detached) check(channel.status().state !== 'reconnecting', 'session-reconnecting')
      check(command.target.title === job.target.title && command.target.fileKey === job.target.fileKey, 'reader-target-mismatch')
      if (job.persistent) {
        check(!command.once, 'conflicting-session')
        if (detached) check(command.session === session, 'reader-session-required')
        else check(command.code !== undefined, 'pairing-required')
      }
      check(!command.once || (job.action === 'pair' && !count), 'end-reads-before-once')
    }
    busy = true
    clearTimeout(timer)
    try {
      if (command.action === 'end-reads') {
        await close()
        return { ended: true }
      }
      return await read(command)
    } catch (error) {
      await close()
      throw failure ?? error
    }
  }

  try {
    signal?.throwIfAborted()
    signal?.addEventListener('abort', abort, { once: true })
    channel = await receiver({ paths, job, number, onFailure: interrupt, maxReads })
    active()
    desktop = await driver.launch({
      ...job.target, ...(paths.binding && { reader: true }), ...backgroundBinding(job.backgroundKey),
      command: job.action === 'pair' ? 'Pair' : 'Read only', signal: controller.signal,
      onReady: ({ documentKey }) => { active(); channel.arm(documentKey) }
    })
    desktop.closed.then(() => {
      if (!closing && !releasing) interrupt(new Error('desktop-context-lost'))
    }, interrupt)
    const report = await channel.claim(claimTimeout).catch(error => {
      if (job.backgroundKey && error.message === 'bridge-timeout') throw new Error('background-plugin-unconfirmed')
      throw error
    })
    await desktop.checkContext()
    active()
    if (job.action === 'probe') {
      await close()
      if (paths.binding) return { backend: 'browser', binding: 'browser-key', instance: driver.instance,
        verified: true, contentRead: false, documentWrites: 0 }
      return { ...report, verified: report.binding !== 'unverified', contentRead: false }
    }
    if (job.backgroundKey || (paths.binding && !capture && job.action === 'pair')) {
      // Obtain the notification independently from the pinned editor. The
      // existing read path checks the code against the receiver's challenge
      // and withholds the first receipt and socket until desktop release.
      check(typeof desktop.readPairingCode === 'function', 'background-pairing-unavailable')
      const code = await desktop.readPairingCode()
      active()
      check(typeof code === 'string' && /^\d{8}$/.test(code), 'pairing-failed')
      return await read({ request: { kind: 'index' }, code, once: false })
    }
    if (capture) {
      timer = setTimeout(() => interrupt(new Error('pairing-expired')), pairing)
      const code = paths.binding ? await desktop.readPairingCode() : await codeFromEditor('reader', prompt.signal)
      clearTimeout(timer)
      active()
      const index = await read({ request: { kind: 'index' }, code, once: !capture.request })
      if (!capture.request) return { index: index.id, blank: true }
      const reference = await read({ request: capture.request, once: true })
      return { index: index.id, reference: reference.id }
    }
    if (job.action === 'pair') {
      await available(pairing)
      return { pairing: 'awaiting-code', expiresInMs: pairing, contentRead: false,
        ...(job.persistent ? { persistent: true, next: 'Pair with a read before switching apps. Reuse the session in its receipt.' } : {}) }
    }
    return await read(job)
  } catch (error) {
    await close()
    throw failure ?? error
  }
}
