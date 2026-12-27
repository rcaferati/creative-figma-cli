import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { once, stamp } from './plan.mjs'
import { reason } from './socket.mjs'
import { paintFailure } from './ink-review.mjs'
import { diagnosticFields } from './one-shot.mjs'

export const kinds = {
  explore: { folder: 'operations', receipt: 'created', pending: 'created-unverified' },
  revise: { folder: 'revisions', receipt: 'changed', pending: 'revised-unverified' },
  promote: { folder: 'promotions', receipt: 'promoted', pending: 'promoted-unverified' }
}

export function failureFields(error, observing) {
  const code = reason(error)
  const preparing = ['init-required', 'bridge-not-idle', 'unsafe-bridge-file', 'unsafe-private-directory',
    'different-manifest', 'different-plugin', 'pending-promotion', 'plan-changed', 'invalid-reference'].includes(code)
  return { reason: code, ...(observing && code === 'copy-pixels-mismatch' && error.renderCheck && { renderCheck: error.renderCheck }),
    ...(observing && paintFailure(code) && error.inkReview && { inkReview: error.inkReview }),
    ...(observing && error.recheckCapture && { recheckCapture: error.recheckCapture }),
    ...(error.assignments && { assignments: error.assignments }), ...(preparing ? { stage: 'prepare', role: observing ? 'observer' : 'writer' }
    : observing ? { stage: 'verify', role: 'observer' } : {}), ...diagnosticFields(error) }
}

// Derive the uncertainty from durable milestones, never from a failure message.
// Preserve the original interruption even when a later observation succeeds.
export function interrupt(ctx, error) {
  const { operation, action } = ctx.plan
  const kind = kinds[action]
  const issued = existsSync(join(ctx.dir, 'issued.json'))
  const acknowledged = existsSync(join(ctx.dir, kind.receipt + '.json'))
  const status = acknowledged ? kind.pending : issued ? 'write-unresolved' : 'refused'
  const details = { operation, status, at: stamp(), ...failureFields(error, acknowledged) }
  once(ctx.dir, 'interruption.json', details)
  const failure = issued ? new Error(status, { cause: error }) : error
  failure.operationFailure = details
  throw failure
}
