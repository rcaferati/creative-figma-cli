import { randomBytes } from 'node:crypto'
import { readiness } from './browser-home.mjs'
import { check } from './commands.mjs'

// Only explicit persistent readers and authors use the extended lease.
// The worker enforces both deadlines. No activity on the transport renews them.
export const persistent = Object.freeze({ idle: 30 * 60000, lifetime: 8 * 3600000, reads: 4096 })

export function sessionInfo(kind, session, connection, idle, expires, until, binding) {
  return { kind, session, ...connection.status(), ...readiness(binding), writeAuthority: false,
    idleTimeoutMs: idle, idleExpiresAt: new Date(expires).toISOString(), expiresAt: new Date(until).toISOString() }
}

// Created only after pairing. The continuation credential goes directly to
// that running plugin, never into the staged file, local socket or receipt.
export function idleChannel(fail, wait, { author = false } = {}) {
  const token = randomBytes(32).toString('hex')
  let phase = 'initial', generation = 0, reconnects = 0
  let duplicatePolls = 0, repeated = false
  let available = Promise.withResolvers(), timer, current, challenge
  function close() {
    clearTimeout(timer)
    // If local cleanup failed while the plugin was idle, still tell it
    // to stop. Otherwise an intentional shutdown looks like a lost poll.
    if (phase === 'waiting' && current && !current.res.destroyed) {
      try { current.reply({ stop: true }) } catch { /* shutdown is already in progress */ }
    }
    current = undefined
    phase = 'closed'
    if (challenge) available.resolve()
  }
  function requireMessage(ok, reason) {
    if (!ok && challenge) close()
    check(ok, reason)
  }
  function disconnected() {
    clearTimeout(timer)
    current = undefined
    if (challenge) return close()
    phase = 'reconnecting'
    repeated = false
    available = Promise.withResolvers()
    timer = setTimeout(() => fail(new Error('bridge-disconnected')), 30000)
  }
  function accept(res, data, reply) {
    requireMessage(['initial', 'returning', 'renewing', 'reconnecting', 'pulsed'].includes(phase), 'unexpected-bridge-message')
    requireMessage(data?.token === token && Number.isSafeInteger(data.poll) && data.poll > 0 &&
      typeof data.retry === 'boolean' && Object.keys(data).length === 3, 'invalid-continuation')
    // A lost response or a retried poll cannot confirm a probe.
    if (phase === 'pulsed') requireMessage(!data.retry && data.poll === generation + 1, 'invalid-continuation')
    // Desktop can resubmit the previous HTTP request below the plugin's
    // fetch boundary. A duplicate can solicit only a new, view-checked
    // poll. It cannot receive work, extend the grace period or unblock a caller.
    if (phase === 'reconnecting' && data.poll === generation && !repeated) {
      repeated = true
      duplicatePolls++
      return reply({ renew: true })
    }
    requireMessage(data.poll > generation, 'invalid-continuation')
    clearTimeout(timer)
    if (phase === 'reconnecting' || data.retry) reconnects++
    generation = data.poll
    phase = 'waiting'
    current = { res, reply }
    res.once('close', () => {
      if (current?.res === res && !res.writableEnded) disconnected()
    })
    available.resolve()
    timer = setTimeout(() => {
      if (current?.res !== res) return
      current = undefined
      phase = 'renewing'
      available = Promise.withResolvers()
      timer = setTimeout(() => fail(new Error('bridge-disconnected')), 30000)
      reply({ renew: true })
    }, 10000)
    if (res.destroyed) disconnected()
  }
  async function ready(ms = 7000) {
    if (phase !== 'waiting') await wait(available.promise, ms)
    check(phase === 'waiting' && !current.res.destroyed, 'session-reconnecting')
  }
  // The idle shutdown timer can coincide with the ten-second poll rotation.
  // Observe only that rotation, without probing the editor, renewing leases
  // or treating a lost, retried or skipped poll as a clean handoff.
  function settleRenewal(signal) {
    if (phase !== 'renewing' || challenge) return
    const pending = available, expected = generation + 1, retries = reconnects
    const started = Date.now(), graceMs = 500
    return new Promise(resolve => {
      const timeout = setTimeout(cancel, graceMs)
      function cancel() { finish(false) }
      function finish(clean) {
        clearTimeout(timeout)
        signal.removeEventListener('abort', cancel)
        resolve(clean)
      }
      if (signal.aborted) return cancel()
      signal.addEventListener('abort', cancel, { once:true })
      pending.promise.then(() => {
        // On wake, buffered I/O may run before an overdue timeout callback.
        const elapsed = Date.now() - started
        finish(elapsed >= 0 && elapsed < graceMs && phase === 'waiting' && !current.res.destroyed &&
          !challenge && available === pending && generation === expected && reconnects === retries)
      })
    })
  }
  function dispatch(data, next) {
    check(phase === 'waiting' && !current.res.destroyed, 'session-reconnecting')
    clearTimeout(timer)
    const { reply } = current
    current = undefined
    phase = next
    available = Promise.withResolvers()
    reply(data)
  }
  function send(data) {
    check(!challenge && !Object.hasOwn(data, 'challenge'), 'unexpected-bridge-message')
    dispatch(data, data.stop ? 'stopping' : 'inflight')
  }
  // Only the author can request a fresh, view-checked response. A matching
  // pulse alone is insufficient: the very next idle poll must also arrive.
  async function probe() {
    check(!challenge && ['waiting', 'renewing', 'returning', 'reconnecting'].includes(phase), 'session-reconnecting')
    challenge = randomBytes(32).toString('hex')
    try {
      await ready()
      dispatch({ challenge }, 'probing')
      await ready()
      check(phase === 'waiting' && !current.res.destroyed, 'session-reconnecting')
    } catch (error) {
      close()
      fail(error)
      throw error
    } finally {
      challenge = undefined
    }
  }
  function pulse(data) {
    requireMessage(phase === 'probing' && data && Object.getPrototypeOf(data) === Object.prototype &&
      Object.keys(data).length === 1 && Object.hasOwn(data, 'challenge') && data.challenge === challenge,
    'unexpected-bridge-message')
    phase = 'pulsed'
  }
  function complete() {
    check(phase === 'inflight', 'unexpected-bridge-message')
    phase = 'returning'
    timer = setTimeout(() => fail(new Error('bridge-disconnected')), 30000)
  }
  async function reconnect() {
    check(!challenge, 'session-reconnecting')
    if (phase === 'reconnecting') return ready(30000)
    await ready()
    // Deliberately close the idle HTTP stream. Success requires a new,
    // authenticated poll from the original plugin, even on a different Space.
    check(phase === 'waiting', 'session-reconnecting')
    const { res } = current
    disconnected()
    res.destroy()
    await ready(30000)
  }
  return {
    token, accept, ready, send, complete, reconnect, close,
    ...(author ? { probe, pulse, settleRenewal } : {}),
    status: () => ({ state: phase === 'reconnecting' ? phase :
      ['initial', 'returning', 'renewing'].includes(phase) ? 'renewing' :
        phase === 'waiting' ? 'connected' : phase, reconnects, duplicatePolls })
  }
}
