import { check } from './commands.mjs'
import { inspect, unresolvedWrites, checkBrowserWrites, checkDesktopWrites } from './journal.mjs'
import { checkGrant, once, stamp } from './plan.mjs'
import { readiness } from './browser-home.mjs'
import { interrupt } from './outcomes.mjs'

export function checkPrepared(ctx) {
  const { operation, parentOperation, expiresAt } = ctx.plan
  check(inspect(ctx.paths.base, operation).status === 'prepared', 'operation-already-used')
  checkBrowserWrites(ctx.paths.base, ctx.plan.binding, ctx.plan)
  if (parentOperation) check(!unresolvedWrites(ctx.paths.base, parentOperation).size, 'write-unresolved')
  check(Date.now() < Date.parse(expiresAt), 'approval-expired')
}

// A cold writer owns no approval until it has delivered a verified live
// baseline. A linked author already performed that handshake in its owner.
export async function writeAttempt(ctx, grant, reload, execute, runtime) {
  const { operation, action } = ctx.plan
  let started = false
  function begin(answer, verifiedAt) {
    checkDesktopWrites(ctx.paths.base, ctx.plan)
    if (typeof grant !== 'function') checkBrowserWrites(ctx.paths.base, ctx.plan.binding, ctx.plan)
    const { mode } = checkGrant(ctx, answer, runtime)
    once(ctx.dir, 'started.json', { operation, digest: ctx.digest, at: stamp(), authorizationMode: mode,
      ...(ctx.plan.binding && { binding: ctx.plan.binding }), ...(verifiedAt && { verifiedAt }) })
    started = true
  }
  let permit = grant
  if (typeof grant === 'function') {
    checkPrepared(ctx)
    let asked = false
    const current = () => {
      checkPrepared(ctx)
      check(reload().digest === ctx.digest, 'plan-changed')
    }
    permit = async signal => {
      check(!asked, 'operation-already-used')
      asked = true
      signal.throwIfAborted()
      current()
      const verifiedAt = stamp()
      const answer = await grant({ operation, action, digest: ctx.digest, verifiedAt,
        writeAuthority: false, ...readiness(ctx.plan.binding) }, signal)
      signal.throwIfAborted()
      current()
      begin(answer, verifiedAt)
      return answer
    }
  } else {
    // Only the linked author can supply a completed verification. Cold
    // requests must provide a callback, never a prefetched grant.
    check(runtime?.link && Number.isFinite(Date.parse(runtime.verifiedAt)), 'independent-approval-required')
    begin(grant, runtime.verifiedAt)
  }
  try {
    return await execute(permit)
  } catch (e) {
    // A failed launch, declined question or competing caller must never
    // create an interruption in somebody else's journal.
    if (!started) throw e
    interrupt(ctx, e)
  }
}
