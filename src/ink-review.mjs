import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { disputedPaint } from './derive-proof.mjs'
import { digest } from './local.mjs'
import { once, sourcePins, uuid, verifiedRead } from './plan.mjs'
import { readPrivate } from './private-platform.mjs'
import { verifyDrafts } from './verify-drafts.mjs'

const hash = value => digest(JSON.stringify(value))

// Never put a disputed observation in a review directory. These files can
// prove the extent of a hold, never provide a verified baseline for a write.
export const paintFailure = reason => ['copy-bounds-mismatch', 'render-limit', 'render-unavailable', 'render-difference'].includes(reason)

export function recordInkReview(ctx, draft, result, data) {
  disputedPaint(ctx.reference, data, draft.derivations)
  const file = 'ink-' + randomUUID() + '.json'
  const bytes = JSON.stringify({ operation: ctx.plan.operation, digest: ctx.digest,
    checkpoint: draft.checkpoint, derivations: draft.derivations, result })
  once(ctx.dir, file, bytes)
  return { file, sha256: digest(bytes) }
}

export function inkReceipts(value) {
  check(Array.isArray(value) && value.length === 2 && value[0].file !== value[1].file,
    'invalid-journal')
  return value.map(({ file, sha256 }) => {
    check(typeof file === 'string' && file.startsWith('ink-') && file.endsWith('.json') &&
      uuid(file.slice(4, -5)) && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256), 'invalid-journal')
    return { file, sha256 }
  })
}

export function inspectInkReview(dir, plan, issued, draft, pair) {
  const root = dirname(dirname(dir))
  const { record, data: reference } = verifiedRead(root, plan.reference, ['sources'])
  check(plan.derive && uuid(issued.checkpoint) && record.request.native &&
    equal(record.browser, plan.binding) && record.documentHash === plan.documentHash &&
    hash(reference) === plan.referenceHash && equal(sourcePins(reference), plan.sources), 'invalid-journal')
  const { pageId, frameIds, order, derivations } = draft
  let first
  for (const { file, sha256 } of inkReceipts(pair)) {
    const bytes = readPrivate(join(dir, file), 'invalid-journal', 32 * 1024 * 1024)
    check(digest(bytes) === sha256, 'invalid-journal')
    const sample = JSON.parse(bytes)
    check(sample.operation === plan.operation && sample.digest === hash(plan) &&
      sample.checkpoint === issued.checkpoint && equal(sample.derivations, derivations), 'invalid-journal')
    if (first && !equal(first, sample.result)) return
    first = sample.result
  }
  const { data } = verifyDrafts({ pageId, frameIds }, first)
  check(data.pageName === plan.page && equal(data.order, order), 'invalid-journal')
  const differences = disputedPaint(reference, data, derivations, { archived: true })
  return { differences, data, reference }
}

// The complete derived page and its inputs remain unavailable. Require a
// known disjoint owner for every subsequent target, reference and output.
export function independentOfDraft(plan, draft, evidence, target, inputs = []) {
  if (!target || !['explore', 'revise', 'promote'].includes(target.action) ||
      target.operation === plan.operation || target.parentOperation === plan.operation ||
      target.title !== plan.title || !equal(target.binding, plan.binding)) return false
  const pages = new Set([draft.pageId, ...plan.sources.map(s => s.path[0].id)])
  const roots = new Set([...draft.frameIds, ...plan.sources.map(s => s.path[1].id)])
  const affected = new Set([...pages, ...roots])
  for (const f of [...evidence.data.frames, ...evidence.reference.sources]) {
    for (const layer of f.layers) {
      affected.add(layer.id)
      if (layer.mainComponentId) affected.add(layer.mainComponentId)
    }
  }
  if (!target.page || target.page === plan.page) return false
  if (target.action === 'explore') {
    if (target.effect === 'append-draft-frames') {
      if (typeof target.appendTo !== 'string' || !/^\d+:\d+$/.test(target.appendTo) ||
          affected.has(target.appendTo) || inputs.some(id => affected.has(id))) return false
      if (!target.sources && target.referenceId === null) return target.reference === null && target.referenceHash === null
    } else if (target.effect !== 'create-one-new-draft-page' || target.appendTo !== undefined) return false
  } else if (!target.parentOperation || !target.pageId || pages.has(target.pageId)) return false
  if (target.action === 'promote' && (!target.destination ||
      target.destination.name === plan.page || pages.has(target.destination.id))) return false
  if (target.sources) return target.sources.length > 0 && target.referenceId === target.sources[0].target &&
    target.sources.every(pin => pin.path.length >= 2 && pin.path.at(-1).id === pin.target &&
      pin.path.every(node => node.id && !affected.has(node.id)))
  // Legacy direct references identify a checked top-level frame by ID.
  return typeof target.referenceId === 'string' && /^\d+:\d+$/.test(target.referenceId) &&
    !affected.has(target.referenceId)
}
