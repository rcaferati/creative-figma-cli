import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { digest, privateDir } from './local.mjs'
import { read, uuid } from './plan.mjs'
import { inspect } from './journal.mjs'
import { compare, loadSample, restore } from './revision-evidence.mjs'
import { verifyDerivation } from './derive-proof.mjs'

const hash = value => digest(JSON.stringify(value))

// A later, independently approved revision can intentionally change the copy.
// Trace exact, verified after -> before pairs back to the native copy proof.
// Never excuse a difference just because a property has been edited before.
function trace(ctx, draft, data, revision) {
  const seen = new Set()
  const root = ctx.paths.base
  const revisions = privateDir(join(root, 'revisions'))
  let current = data
  let id = revision
  while (id !== undefined) {
    check(uuid(id) && !seen.has(id), 'invalid-review')
    seen.add(id)
    const dir = privateDir(join(revisions, id))
    const { plan } = read(join(dir, 'plan.json'))
    check(plan.action === 'revise' && plan.operation === id && plan.derive === true &&
      plan.parentOperation === ctx.plan.operation && plan.parentDigest === ctx.digest &&
      plan.pageId === draft.pageId && plan.baseline.startsWith('review-') && uuid(plan.baseline.slice(7)),
    'invalid-review')
    const row = inspect(root, id)
    check(row.status === 'verified' && row.action === 'revise', 'invalid-review')
    const name = row.verification.viewportBaseline ?? row.verification.receipt
    const report = read(join(privateDir(join(dir, name)), 'verified.json'))
    const request = { pageId: draft.pageId, frameIds: draft.frameIds }
    const scope = { ...ctx, dir, plan, request }
    const after = loadSample(scope, name, report.afterHash)
    check(report.matchedOriginalReview === true && equal(after.data, current), 'review-changed')
    const before = restore(scope)
    const prior = read(join(privateDir(join(ctx.dir, plan.baseline)), 'verified.json'))
    check(hash(prior) === plan.reviewHash && prior.operation === ctx.plan.operation &&
      prior.files['layers.json'].sha256 === digest(JSON.stringify(before.data) + '\n'), 'review-changed')
    compare(plan.edit, before, after)
    current = before.data
    id = prior.derivedAfter
  }
  return { proof: verifyDerivation(ctx.reference, current, draft.derivations), derivedAfter: revision }
}

export function derivationReview(ctx, draft, data, { find = false, derivedAfter } = {}) {
  if (derivedAfter !== undefined) return trace(ctx, draft, data, derivedAfter)
  // A translated copy can still pass the native copy check directly.
  // Prefer the matching verified history so the approval stays discoverable.
  const revisions = join(ctx.paths.base, 'revisions')
  if (find && existsSync(revisions)) {
    for (const id of readdirSync(privateDir(revisions)).filter(uuid)) {
      try { return trace(ctx, draft, data, id) }
      catch { /* Only an intact chain for this exact observation can qualify. */ }
    }
  }
  return { proof: verifyDerivation(ctx.reference, data, draft.derivations) }
}
