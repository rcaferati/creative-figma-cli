// Time for the exchange, never permission to start or repeat an edit.
// Each phase has a fresh clock. Only accepted, sequenced traffic can extend it.
export const phaseLimit = 480_000
export const nativeReadLimit = 180_000
export const taskTimeout = phaseLimit + 60_000
export const writeTimeout = taskTimeout * 5
export const readTimeout = taskTimeout * 2

export function taskBudget(plan, now = Date.now) {
  let started, allowance
  const sourceLayers = (plan.sources ?? []).reduce((n, pin) => n + (pin.layerCount ?? 0), 0)
  let work = Number.isSafeInteger(sourceLayers) ? sourceLayers : 0
  let bytes = 0, measured
  // A previously measured destination is part of the workload even on
  // the first independent read. Never use its size as a verification pin.
  const shared = plan.appendTo || plan.destination?.id
  const minimum = shared ? 240_000 : 180_000
  const scale = () => Math.min(phaseLimit, minimum +
    Math.min(plan.destination?.order?.length ?? 0, 64) * 5000 +
    Math.min(work, 60000) * 2 + Math.ceil(bytes / 1048576) * 1000)
  function begin(page) {
    if (page && page !== measured) {
      measured = page
      const count = page.trees.reduce((n, t) => n + t.layers.length, 0)
      work = Math.max(work, sourceLayers + count)
      bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(page)))
    }
    started = now()
    allowance = scale()
    return allowance
  }
  function progress() {
    // Never revive a phase whose deadline already passed, even when the
    // event loop was busy validating the previous chunk.
    const elapsed = Math.max(0, now() - started)
    if (elapsed >= allowance) throw Error('bridge-timeout')
    allowance = Math.min(phaseLimit, Math.max(allowance, elapsed + 90000))
    return allowance - elapsed
  }
  return { begin, progress }
}
