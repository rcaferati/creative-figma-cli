import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { backgroundBinding, check } from './commands.mjs'
import { digest, privateDir } from './local.mjs'
import { inspect, needsAttention, viewportBaseline } from './journal.mjs'
import { kinds, failureFields } from './outcomes.mjs'
import { once, stamp } from './plan.mjs'
import { retryingObserver } from './session.mjs'
import { reconcileDraft, review } from './drafts.mjs'
import { verifyRevision } from './revise.mjs'
import { reconcile as reconcilePromotion } from './promote.mjs'

const readers = { explore: reconcileDraft, revise: verifyRevision, promote: reconcilePromotion }
export { retryingObserver }

// Resolve the action from a single local journal. Do not accept recipe paths,
// permit grants, re-execution policies or caller-selected operation types.
export async function reconcileOperation(root, operation, runtime) {
  return observe(root, operation, runtime)
}

// Explicit review and verify commands must also invalidate stale guidance
// after a failed observation. Preserve their narrower scope and error exits.
export function recheck(root, operation, runtime, action) {
  check(['explore', 'revise'].includes(action), 'unsupported-command')
  return observe(root, operation, runtime, action)
}

async function observe(root, operation, { driver, number, codeFromEditor, signal, link, backgroundKey }, expected) {
  const row = inspect(root, operation, { rechecking: true })
  check(row.action && row.status !== 'damaged', row.reason)
  if (expected) check(row.action === expected, 'wrong-operation-kind')
  check(row.issued, 'operation-not-issued')
  if (row.status === 'not-executed') return { operation, action: row.action, status: row.status,
    execution: row.execution, replayed: false, next: row.next }
  const { action, acknowledged } = row
  // Do not compare today's editor with an obsolete target or record a
  // fictitious verification. The operator can explicitly read the successor.
  if (row.supersededBy) return { operation, action, status: 'superseded', previouslyVerified: true,
    supersededBy: row.supersededBy, next: row.next }
  const kind = kinds[action]
  const dir = privateDir(join(privateDir(join(privateDir(root), kind.folder)), operation))
  const attempt = 'reconcile-' + randomUUID() + '.json'
  let report
  try {
    const reader = expected === 'explore' ? review : readers[action]
    // Only a completed verification in this operation's own journal can
    // establish a historical baseline. No client option can opt out of checks.
    const runtime = { driver, number, codeFromEditor, signal, link }
    if (backgroundKey !== undefined && !link) {
      Object.assign(runtime, backgroundBinding(backgroundKey), { driver: retryingObserver(driver) })
    }
    report = await reader(root, operation, runtime, viewportBaseline(row))
  } catch (error) {
    const record = { operation, at: stamp(), status: acknowledged ? kind.pending : 'write-unresolved',
      ...failureFields(error, true) }
    once(dir, attempt, record)
    if (expected) {
      error.operationFailure = record
      throw error
    }
    if (record.reason === 'draft-checkpoint-missing' && action === 'explore') {
      const current = inspect(root, operation)
      if (current.heldAppend || current.appendPageId) return {
        ...record, action, acknowledged, previouslyVerified:false, replayed:false,
        restriction:current.outcomes.restriction, next:current.next,
        ...(current.heldAppend ? {heldAppend:current.heldAppend} : {appendPageId:current.appendPageId})
      }
    }
    if (row.status === 'verified') {
      const current = inspect(root, operation)
      if (current.observation === 'unavailable' && !needsAttention(current)) {
        return { ...record, action, acknowledged, status: 'observation-unavailable', previouslyVerified: true,
          verifiedAt: current.verifiedAt, next: current.next }
      }
    }
    return { ...record, action, acknowledged, previouslyVerified: row.status === 'verified',
      next: 'creative-figma inspect --operation ' + operation }
  }
  if (report.status === 'not-executed') return report
  // A successful recheck must point to its own independently verified
  // observation, even when a promotion retains an earlier durable receipt.
  once(dir, attempt, { operation, at: stamp(), status: 'verified',
    receipt: basename(report.directory), receiptHash: digest(JSON.stringify(report)),
    ...(report.pageChangedSinceWrite && { pageChangedSinceWrite: true }),
    ...(report.selectionChangedSinceWrite && { selectionChangedSinceWrite: true }),
    ...(report.viewportChangedSinceWrite && { viewportChangedSinceWrite: true }) })
  return report
}
