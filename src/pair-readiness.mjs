import { setTimeout as delay } from 'node:timers/promises'

// Only these temporary conditions can be absorbed without a decision
// about identity, setup, an existing task or the outcome of a dispatch.
export const pairingBusy = code => code === 'figma-foreground' || code === 'menu-busy'

// A keyed Pair may enable scoped accessibility reporting during startup.
// Health itself must remain passive and can never verify the document.
export function canAttemptPairing(health) {
  return health.ready === true || (health.inactive && health.registered && !health.menuBusy &&
    health.reportingRequired && ['tab-unavailable', 'editor-not-ready'].includes(health.reason))
}

// Share a single budget across pre-arm races. Probe time (including slow
// Accessibility calls) counts. The timer also covers a delayed helper exit.
export function pairingBudget() {
  const end = performance.now() + 30_000
  let slept = 0
  return {
    remaining: () => Math.max(0, Math.min(30_000 - slept, Math.ceil(end - performance.now()))),
    charge: ms => { slept += ms }
  }
}

// With no initial refusal, check the owner handoff immediately. After
// refusal, wait on Health only. Never arm the plugin here or queue work
// after the caller exits.
export async function waitForPairing(driver, { title, backgroundKey, signal }, initial, budget = pairingBudget()) {
  let result = initial
  let pause = 400
  for (;;) {
    signal?.throwIfAborted()
    if (result) {
      if (!pairingBusy(result.reason) && result.reason !== 'pair-start-interrupted') return result
      const ms = Math.min(pause, budget.remaining())
      if (!ms) throw Error('pairing-deferred')
      if (driver.pairingDelay) await driver.pairingDelay(ms, signal)
      else await delay(ms, undefined, { signal })
      budget.charge(ms)
      pause = Math.min(2500, pause * 2)
    }
    signal?.throwIfAborted()
    const remaining = budget.remaining()
    if (!remaining) throw Error('pairing-deferred')
    const timeout = AbortSignal.timeout(remaining)
    const probe = signal ? AbortSignal.any([signal, timeout]) : timeout
    const health = await driver.health({ title, backgroundKey, signal:probe })
    signal?.throwIfAborted()
    if (timeout.aborted || !budget.remaining()) throw Error('pairing-deferred')
    if (!health || typeof health !== 'object') throw Error('invalid-health')
    result = health
  }
}
