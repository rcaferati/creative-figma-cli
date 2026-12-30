import { currentRoute } from './local.mjs'
import { deadline, remaining, waiting } from './availability.mjs'
import { setTimeout as delay } from 'node:timers/promises'

// Only these temporary conditions can be absorbed without a decision
// about identity, setup, an existing task or the outcome of a dispatch.
export const pairingBusy = code => code === 'figma-foreground' || code === 'menu-busy' || code === 'editor-off-space' ||
  Boolean(currentRoute() && ['route-view-busy','desktop-busy','launcher-busy','other-desktop'].includes(code))

// A keyed Pair may enable scoped accessibility reporting during startup.
// Health itself must remain passive and can never verify the document.
export function canAttemptPairing(health) {
  if (health.offSpace === true) return false
  return health.ready === true || (health.inactive && health.registered && !health.menuBusy &&
    health.reportingRequired &&
    ['tab-unavailable', 'editor-key-unavailable', 'editor-not-ready'].includes(health.reason))
}

// Share a single budget across pre-arm races. Probe time (including slow
// Accessibility calls) counts. The timer also covers a delayed helper exit.
export function pairingBudget(end = currentRoute()?.deadline ?? deadline()) {
  let slept = 0
  return {
    end, remaining: () => Math.max(0, Math.min(30_000 - slept, remaining(end))),
    charge: ms => { slept += ms }
  }
}

// With no initial refusal, check the owner handoff immediately. After
// refusal, wait on Health only. Never arm the plugin here or queue work
// after the caller exits.
export async function waitForPairing(driver, { title, backgroundKey, signal }, initial, budget = pairingBudget()) {
  let result = initial
  let pause = 400, last
  const expired = () => Error(last === 'editor-off-space' ? last : 'pairing-deferred')
  for (;;) {
    signal?.throwIfAborted()
    if (result) {
      if (result.offSpace === true && (result.ready === true ||
          ['tab-unavailable','editor-key-unavailable'].includes(result.reason))) {
        result = {...result,ready:false,reason:'editor-off-space'}
      }
      if (result.ready === true) return result
      const loading = result.inactive && result.registered && !result.menuBusy &&
        ['tab-unavailable', 'editor-key-unavailable', 'editor-not-ready'].includes(result.reason) &&
        !canAttemptPairing(result)
      if (!loading && !pairingBusy(result.reason) && result.reason !== 'pair-start-interrupted') return result
      if (budget.end && result.reason !== last) waiting(last = result.reason,budget.end)
      const ms = Math.min(pause, budget.remaining())
      if (!ms) throw expired()
      if (driver.pairingDelay) await driver.pairingDelay(ms, signal)
      else await delay(ms, undefined, { signal })
      budget.charge(ms)
      pause = Math.min(2500, pause * 2)
    }
    signal?.throwIfAborted()
    const remaining = budget.remaining()
    if (!remaining) throw expired()
    const timeout = AbortSignal.timeout(remaining)
    const probe = signal ? AbortSignal.any([signal, timeout]) : timeout
    let health = await driver.health({ title, backgroundKey, signal:probe })
    if (driver.routeHealth && health?.reason === 'inactive-target-required' && !probe.aborted)
      health = await driver.routeHealth({title,backgroundKey,signal:probe})
    signal?.throwIfAborted()
    if (timeout.aborted || !budget.remaining()) throw expired()
    if (!health || typeof health !== 'object') throw Error('invalid-health')
    result = health
  }
}
