import { documentListener } from './pool.mjs'
import { remaining } from './availability.mjs'
import { distinct, otherDocument } from './routing.mjs'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { backgroundBinding, check, validate, sessionControl } from './commands.mjs'
import { idleShutdown } from './resident-idle.mjs'
import { persistent, sessionInfo } from './continuity.mjs'
import { ready, record, digest } from './local.mjs'
import { receiver } from './receiver.mjs'
import { openSocket, reason } from './socket.mjs'
import { readiness } from './browser-home.mjs'
import { verify } from './verify.mjs'
import { canAttemptPairing, pairingBudget, pairingBusy, waitForPairing } from './pair-readiness.mjs'

const limit = 4
const idleMs = 15000
const pairMs = 60000
const transient = new Set(['editor-not-ready', 'menu-busy', 'figma-foreground'])
const wrapped = new WeakSet()

// One listener, one staged entry. A positive refusal BEFORE the final native
// Pair action can reuse that entry only while it remains intact and unclaimed.
// A lost reply or any uncertainty about the press is terminal.
export function retryingObserver(driver) {
  if (!driver || driver.instance || wrapped.has(driver)) return driver
  const observer = { ...driver, async launch(options) {
    const { backgroundKey, write, command, signal, onReady } = options
    if (!backgroundKey || write !== false || command !== 'Pair') return driver.launch(options)
    const waits = [400, 1200]
    let armed = false, budget, checkStage, identity
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      let ready = false
      const request = { ...options, onReady(info) {
        check(!ready, 'unexpected-helper-message')
        ready = true
        if (armed) {
          check(identity && identity === info?.documentKey, 'document-mismatch')
          checkStage()
          return checkStage
        }
        armed = true
        identity = info?.documentKey
        checkStage = onReady(info)
        return checkStage
      } }
      try { return await driver.launch(request) }
      catch (error) {
        const code = reason(error)
        const unsent = code === 'pair-start-interrupted'
        const busy = pairingBusy(code) || (options.park && ['route-view-busy','desktop-busy','launcher-busy'].includes(code))
        if (!unsent && (armed || (!transient.has(code) && !busy))) throw error
        if (unsent) {
          if (!driver.health || (armed && typeof checkStage !== 'function')) throw error
          if (armed) checkStage()
        }
        if (attempt === waits.length) {
          if (code === 'editor-off-space') throw error
          if ((unsent || busy) && driver.health) throw Error('pairing-deferred')
          throw error
        }
        // No claim, no Pair press. Relinquish the shared launcher while
        // waiting so another document can still start.
        const resume = await options.park?.()
        if ((unsent || busy) && driver.health) {
          budget ??= pairingBudget()
          const health = await waitForPairing(driver, options, { reason:code }, budget)
          check(canAttemptPairing(health), health.reason || 'editor-not-ready')
        } else {
          await delay(waits[attempt], undefined, { signal })
        }
        await resume?.()
        if (armed) checkStage()
      }
    }
  } }
  wrapped.add(observer)
  return observer
}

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
  // Pass the native key privately. A capture has no persistent reader and
  // must never publish a socket, even when pairing needs no terminal input.
  return session({ action: 'pair', target }, options, { node, request, ...backgroundBinding(options.backgroundKey) })
}

async function session(job, {
  root, driver, signal, number, idle, readerIdlePolicy,
  pairing = pairMs, claimTimeout, onError = () => {}, codeFromEditor, autoReader = false
}, capture) {
  validate(job)
  check(['pair', 'read', 'probe'].includes(job.action), 'unsupported-command')
  if (job.action === 'read') check(job.target.fileKey && !job.code, 'pairing-required')
  const paths = ready(root)
  // Worker-only option. Keep a direct file-key read bound to the same
  // verified plugin, without ever accepting a title-only follow-up.
  check(!autoReader || (job.action === 'read' && !paths.binding), 'unexpected-options')
  const keyedResident = autoReader && !job.once
  const backgroundKey = autoReader ? job.target.fileKey : capture?.backgroundKey ?? job.backgroundKey
  check(!paths.binding || !backgroundKey, 'unexpected-options')
  const session = randomUUID()
  const maxReads = job.persistent || keyedResident ? persistent.reads : limit
  let releasing = false
  let detached = false
  let until = Infinity
  const started = performance.now()
  let desktop, channel, stopSocket, timer, closing, failure, expires
  let count = 0
  let busy = true
  const controller = new AbortController()
  const prompt = new AbortController()
  // A short idle period is a chance to retire, not evidence that the next
  // request can launch. Only the automatic keyed reader has a restart path.
  const automatic = keyedResident && driver.restartHealth && idle === undefined
    ? idleShutdown({
      settleRenewal: signal => channel.settleRenewal(signal),
      eligible() {
        if (busy || !detached || failure || closing || Date.now() >= expires) return 'busy'
        return channel.status().state === 'connected' ? null : 'connection'
      },
      probe: signal => driver.restartHealth({title:job.target.title, backgroundKey, signal}),
      retire: () => close().catch(onError)
    }, {quietMs:idleMs, burstMs:idleMs, ...readerIdlePolicy}) : undefined
  idle ??= (job.persistent || automatic) ? persistent.idle : idleMs
  function close() {
    if (closing) return closing
    clearTimeout(timer)
    automatic?.suspend()
    stopSocket?.()
    signal?.removeEventListener('abort', abort)
    async function releaseDesktop() {
      if (automatic) await automatic.drain()
      if (!releasing) {
        desktop?.close()
        await desktop?.closed
      }
    }
    // A one-shot reader still owns the native launcher until cleanup has
    // confirmed restoration. Keep its route registered through that check.
    closing = channel ? channel.close(releaseDesktop) : releaseDesktop()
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
    if ((job.persistent || keyedResident) && !detached) {
      check(!count && binding === 'paired-instance', 'pairing-required')
      // EOF asks the helper to recheck the target and restore reporting.
      // The plugin and its private channel stay alive. A rejected cleanup
      // invalidates the entire session, including the first receipt.
      releasing = true
      desktop.close()
      await desktop.closed
      active()
      detached = true
      channel.released()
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
      ...(backgroundKey && !paths.binding && {documentHash:digest(backgroundKey)}),
      documentWrites: 0, reader: last ? 'closed' : capture ? 'private' : detached ? 'persistent' : 'reusable',
      ...(backgroundKey && count === 1 && desktop.route && (last || detached) &&
        {desktopRoute:{method:desktop.route,restored:true}}),
      ...(backgroundKey && count === 1 ? { backgroundPaired: true } : {}),
      ...(detached ? { ...(paths.binding ? { browserVerified: true } : readiness()), expiresAt: new Date(until).toISOString(),
        idleTimeoutMs: idle, remainingReads: last ? 0 : maxReads - count } : {}),
      elapsedMs: Math.round(performance.now() - startTime),
      observedAt: new Date().toISOString()
    }, verified)
    if (!last && !capture) {
      await available(idle)
      automatic?.detached()
    }
    return receipt
  }
  async function handle(command) {
    if (command?.action === 'reader-route' || command?.action === 'reader-yield') {
      active()
      const stop = command.action === 'reader-yield'
      check(keyedResident && detached && !paths.binding && typeof command.forAuthor === 'boolean' &&
        Object.keys(command).length === (stop ? 7 : 4), 'reader-session-required')
      check(!busy && Date.now() < expires && channel.status().state === 'connected', 'reader-busy')
      const same = command.titleHash === digest(job.target.title) && command.fileHash === digest(job.target.fileKey)
      check((command.forAuthor && same) || distinct(command,job.target.title,job.target.fileKey), 'reader-target-mismatch')
      if (!stop) return {reader:session, reads:count}
      check(command.reader === session && command.reads === count, 'reader-busy')
      // Delivery can outlast a successful readiness probe.
      check(Number.isSafeInteger(command.deadline) && remaining(command.deadline)>0, 'pairing-deferred')
      busy = true
      await close()
      return {reader:session, stopped:true}
    }
    validate(command)
    if (keyedResident && command.action === 'health') {
      active()
      const targetKey = command.backgroundKey ?? command.target.fileKey
      if (targetKey && !paths.binding && command.target.title !== job.target.title &&
        targetKey !== job.target.fileKey) return otherDocument('reader')
      check(command.target?.title === job.target.title &&
        (command.backgroundKey ?? command.target.fileKey) === job.target.fileKey, 'reader-target-mismatch')
      const ready = !!detached && !busy && Date.now() < expires && channel.status().state === 'connected'
      return { local:'initialized', manifest:paths.manifest, ready, identityVerified:false,
        desktop:{ready,transport:'reader',desktopReleased:detached},
        ...(automatic && {idleShutdown:automatic.status()}) }
    }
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
      return { ...sessionInfo('reader', session, channel, idle, expires, until, paths.binding),
        ...(automatic && {idleShutdown:automatic.status()}), remainingReads: maxReads - count }
    }
    if (command.action === 'read') {
      if (detached) check(channel.status().state !== 'reconnecting', 'session-reconnecting')
      check(command.target.title === job.target.title &&
        (command.target.fileKey === job.target.fileKey || (keyedResident && command.session === session)),
      'reader-target-mismatch')
      if (job.persistent) {
        check(!command.once, 'conflicting-session')
        if (detached) check(command.session === session, 'reader-session-required')
        else check(command.code !== undefined, 'pairing-required')
      }
      check(!command.once || (job.action === 'pair' && !count), 'end-reads-before-once')
    }
    busy = true
    automatic?.suspend()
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
    // Use the same private editor challenge as a cold author. Desktop
    // checks the URL, the plugin must also match any key it can report.
    const wire = autoReader ? { action:'pair', target:job.target, persistent:keyedResident } : job
    channel = await receiver({ paths, job:wire,
      number:number ?? (backgroundKey && !capture ? documentListener({role:'reader',key:backgroundKey,
        session,driver,title:job.target.title,signal:controller.signal,onFailure:interrupt}) : undefined), onFailure: interrupt, maxReads })
    active()
    const launcher = backgroundKey ? retryingObserver(driver) : driver
    desktop = await launcher.launch({
      manifest: paths.manifest, park:channel.park,
      ...(autoReader ? {title:job.target.title} : job.target), ...(paths.binding && { reader: true }),
      ...(backgroundKey && { backgroundKey, write: false }),
      command: wire.action === 'pair' ? 'Pair' : 'Read only', signal: controller.signal,
      onReady: ({ documentKey }) => { active(); return channel.arm(documentKey) }
    })
    desktop.closed.then(() => {
      if (!closing && !releasing) interrupt(new Error('desktop-context-lost'))
    }, interrupt)
    const report = await channel.claim(claimTimeout).catch(error => {
      if (backgroundKey && error.message === 'bridge-timeout') throw new Error('background-plugin-unconfirmed')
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
    if (wire.action === 'pair' && (capture || backgroundKey || paths.binding)) {
      // Verify the private challenge through the ordinary read path. Never
      // fall back to prompting if a keyed connection fails.
      if (capture) timer = setTimeout(() => interrupt(new Error('pairing-expired')), pairing)
      let code
      if (backgroundKey || paths.binding) {
        check(typeof desktop.readPairingCode === 'function', 'background-pairing-unavailable')
        code = await desktop.readPairingCode()
      } else code = await codeFromEditor('reader', prompt.signal)
      clearTimeout(timer)
      active()
      check(typeof code === 'string' && /^\d{8}$/.test(code), 'pairing-failed')
      if (autoReader) return await read({ ...job, code })
      if (!capture) return await read({ request: { kind: 'index' }, code, once: false })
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
