// Only an automatic, keyed Desktop owner can be recreated by the next CLI.
// Keep its soft idle timer separate from leases and the hard session limit.
function restartBlock(health) {
  // Native probes emit a fixed reason code. Never retain error text, file
  // keys, paths, menu titles or a dump of the accessibility response.
  if (health?.ready !== true && typeof health?.reason === 'string' &&
      /^[a-z][a-z-]{1,63}$/.test(health.reason)) return health.reason
  if (!health || health.ready !== true) return 'probe-not-ready'
  if (health.documentKey !== 'matching') return health.documentKey === 'mismatch' ? 'document-mismatch' : 'editor-key-unavailable'
  if (health.offSpace !== false) return health.offSpace === true ? 'other-desktop' : 'desktop-unconfirmed'
  if (health.inactive !== true) return 'inactive-window-required'
  if (health.selected !== true) return 'target-ambiguous-or-unselected'
  if (health.registered !== true) return 'bridge-registration-required'
  if (health.menuAvailable !== true) return 'menu-unavailable'
  if (health.menuBusy !== false) return 'menu-busy'
  if (health.reportingRequired !== false) return 'reporting-required'
  return null
}

export const canRestart = health => restartBlock(health) === null

export function idleShutdown({ eligible, probe, retire, settleRenewal, onHold }, {
  quietMs = 60_000, burstMs = 120_000, retryMs = 60_000
} = {}) {
  let timer, current, state, lastDetach, quietUntil = 0, heldUntil = 0
  const probes = new Set()

  function suspend() {
    clearTimeout(timer)
    current?.abort()
    current = state = undefined
  }

  function schedule(delay, hold) {
    const controller = current = new AbortController()
    state = { checkAt: new Date(Date.now() + delay).toISOString(), ...hold }
    if (hold && onHold) {
      try { onHold({ at:new Date().toISOString(), ...state }) }
      catch { state.recorded = false } // A diagnostic failure must never close the bridge.
    }
    timer = setTimeout(async () => {
      if (current !== controller) return
      state = { checking: true }
      let reason, step = 'renewal'
      try {
        // Both edges can coincide with the normal 10-second poll renewal.
        // Only await that handoff. Final eligibility and retirement stay
        // synchronous so an attaching client always wins.
        for (const afterProbe of [false, true]) {
          step = 'renewal'
          const renewal = settleRenewal?.(controller.signal)
          const settled = !renewal || await renewal
          if (current !== controller) return
          if (!settled) {
            reason = { held:'connection', detail:'renewal-unconfirmed' }
            break
          }
          step = 'eligibility'
          reason = eligible()
          if (reason) break
          if (afterProbe) {
            suspend()
            return retire()
          }
          step = 'readiness'
          const reading = Promise.resolve(probe(controller.signal))
          probes.add(reading)
          let health
          try { health = await reading } finally { probes.delete(reading) }
          // A new client takes priority, even if it finished during the
          // probe. Never act on the previous detached period's result.
          if (current !== controller) return
          const detail = restartBlock(health)
          if (detail) {
            reason = { held:'readiness', detail }
            break
          }
        }
      } catch { reason = { held:'check-unavailable', detail:step + '-failed' } }
      if (current !== controller) return
      // No repeated accessibility checks during a busy work period.
      // A fresh attachment resets the delay.
      schedule(hold && hold.held !== 'creative-session' ? Math.min(Math.max(delay, retryMs) * 2, 300_000) : retryMs,
        typeof reason === 'string' ? { held:reason } : reason)
    }, delay)
  }

  // A creative hold is an explicit extension of the normal detached period.
  // It survives short CLI attachments, but their activity never renews it.
  // Suspending also discards any readiness result already in flight.
  function arm() {
    suspend()
    const now = Date.now()
    if (heldUntil > Math.max(now, quietUntil)) {
      schedule(heldUntil - now, { held:'creative-session', detail:'explicit-hold' })
    } else schedule(Math.max(0, quietUntil - now))
  }
  function hold(deadline) {
    heldUntil = Math.min(deadline, Date.now() + 600_000)
    arm()
  }
  function release() {
    heldUntil = 0
    if (state?.held === 'creative-session') arm()
  }
  function detached(completed = true) {
    const now = Date.now()
    const burst = lastDetach !== undefined && now - lastDetach < quietMs
    // Launching a worker is not a user operation. A cold start followed
    // by one read still gets the short timeout.
    if (completed) lastDetach = now
    quietUntil = now + (burst ? burstMs : quietMs)
    arm()
  }
  // During handoff let a cancelled native check restore accessibility
  // reporting and release the launcher lock before another worker starts.
  return { detached, suspend, hold, release, blocker:eligible,
    creativeHoldUntil: () => heldUntil > Date.now() ? new Date(heldUntil).toISOString() : undefined,
    status: () => state, drain: () => Promise.allSettled(probes) }
}
