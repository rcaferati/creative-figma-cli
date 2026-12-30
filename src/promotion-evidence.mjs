import { isDeepStrictEqual as equal } from 'node:util'
import { join } from 'node:path'
import { proof as browserProof } from './browser-proof.mjs'
import { limits, jsonSize as size } from './evidence-limits.mjs'
import { check } from './commands.mjs'
import { sameRaster } from './pixel-diff.mjs'
import { digest } from './local.mjs'
import { read, uuid } from './plan.mjs'
import { destinationFrames, checkDestination, checkAppend, selectedFrame, selectedPNG, sameDestination } from './destination.mjs'
import { evidence, referenceTrees, restore, loadSample, compareObservation } from './revision-evidence.mjs'
import { compareScope, protectedInk, roundedSourceInk, verifyRenderedCopy } from './verify-copy.mjs'

export { roundedSourceInk, destinationFrames, checkDestination }
export const hash = value => digest(JSON.stringify(value))
const directId = id => typeof id === 'string' && /^\d+:\d+$/.test(id)

export function sample(ctx, result) {
  const source = evidence(ctx, result.source)
  const dest = result.destination
  const spec = ctx.plan.destination
  if (dest !== null) {
    check(dest.name === spec.name && (spec.create || dest.id === spec.id) &&
      dest.id !== ctx.plan.pageId && (dest.id !== ctx.index.pageId || ctx.plan.referenceId !== null || ctx.plan.appendTo), 'invalid-destination')
  } else check(spec.create, 'invalid-destination')
  const { frames } = destinationFrames(dest)
  if (dest) {
    // A source-bearing destination must independently contain each pinned
    // root at its original position. An empty or partial witness cannot pass.
    for (const pin of ctx.plan.sources ?? []) {
      const [page, root] = pin.path
      if (page.id !== dest.id) continue
      const frame = frames[root.index]
      check(page.name === dest.name && frame?.id === root.id && frame.name === root.name &&
        frame.layers.some(n => n.id === pin.target), 'invalid-destination')
    }
    if (!ctx.plan.sources && ctx.plan.referenceId !== null && dest.id === ctx.index.pageId) {
      check(frames.some(f => f.id === ctx.plan.referenceId), 'invalid-destination')
    }
  }
  source.scope.destination = dest
  return source
}

// Reserve room for new IDs, position-dependent number lengths and PNG
// variation. This is an admission estimate. Always enforce actual read limits.
export function checkCapacity(ctx, raw) {
  const frames = raw.destination?.draft?.frames ?? []
  let bytes = size(raw.destination)
  let layers = frames.reduce((sum, f) => sum + f.layers.length, 0)
  check(frames.length + ctx.plan.picks.length <= limits.frames, 'destination-full')
  for (const pick of ctx.plan.picks) {
    const frame = raw.source.draft.frames.find(f => f.id === pick.source)
    check(frame, 'wrong-frame')
    layers += frame.layers.length
    const estimate = size(frame) + frame.layers.length * 32 + 4096
    check(estimate <= limits.frame, 'destination-full')
    bytes += estimate
  }
  const reference = size(ctx.reference)
  const source = size(raw.source)
  // The envelope includes the source, index and pinned references. It
  // strictly contains the stored scope and its projected destination.
  check(layers <= limits.layers && bytes + source + reference +
    size(ctx.index) + limits.reserve <= limits.transfer, 'destination-full')
}

export function checkSelection(ctx, live) {
  const rounded = []
  for (const pick of ctx.plan.picks) {
    const index = ctx.request.frameIds.indexOf(pick.source)
    check(index >= 0 && Buffer.isBuffer(live.pngs[index]), 'stale-source')
    const observedPNG = live.pngs[index]
    const approvedPNG = digest(observedPNG) === pick.pngHash ? observedPNG : ctx.approved.pngs?.[index]
    check(Buffer.isBuffer(approvedPNG) && digest(approvedPNG) === pick.pngHash &&
      sameRaster(observedPNG, approvedPNG), 'stale-source')
    const approved = ctx.approved.data.frames[index], observed = live.data.frames[index]
    if (equal(observed, approved)) continue
    check(approved?.id === pick.source && hash(approved) === pick.layerHash, 'stale-source')
    try {
      rounded.push(...roundedSourceInk({ frames:[approved] }, { frames:[observed] }, [pick],
        [approvedPNG], [observedPNG]))
    } catch { throw new Error('stale-source') }
  }
  return rounded
}

export function placement(frames, picks) {
  check(frames.length + picks.length <= limits.frames, 'destination-full')
  const ends = frames.map(f => {
    const node = f.layers[0]
    const box = node.absoluteBoundingBox || node
    const ink = node.absoluteRenderBounds || box
    return Math.max(box.x + box.width, ink.x + ink.width)
  })
  let x = ends.length ? Math.ceil(Math.max(...ends)) + 80 : 0
  return picks.map(pick => {
    check(Number.isSafeInteger(x) && Math.abs(x) + pick.width < 1000000, 'invalid-placement')
    const item = { ...pick, x, y: 0 }
    x += Math.ceil(pick.width) + 80
    return item
  })
}

export function comparePromotion(ctx, before, after, { reportMismatch = false, translatedInk = true } = {}) {
  const { plan } = ctx
  const { destination: prior, ...beforeScope } = before.scope
  const { destination: dest, ...afterScope } = after.scope
  check(equal(beforeScope.view, afterScope.view), 'context-changed')
  const siblings = compareScope(beforeScope, afterScope)
  check(sameRaster(before.reference, after.reference), 'protected-state-changed')
  const sinceRead = protectedInk(before.data, after.data, before.pngs, after.pngs, 'protected-state-changed')
  const sinceApproval = checkSelection(ctx, before)
  // Do not allow two individually small changes to accumulate.
  if (sinceApproval.length && sinceRead.length) checkSelection(ctx, after)
  const rounded = [...new Set([...sinceRead, ...sinceApproval])]
  check(dest && dest.name === plan.destination.name, 'promotion-not-observed')
  const old = destinationFrames(prior)
  const result = destinationFrames(dest)
  const count = old.frames.length
  if (prior) {
    check(dest.id === prior.id && dest.stamp === prior.stamp &&
      equal(dest.tags.slice(0, count), prior.tags), 'prior-entries-changed')
  } else check(dest.stamp === plan.operation, 'destination-stamp-mismatch')
  check(result.frames.length === count + plan.picks.length, 'unexpected-copy-count')
  const priorChanges = checkAppend(ctx, prior, old, result)
  const protectedIds = new Set([plan.pageId, dest.id, ...ctx.index.pages.map(p => p.id),
    ...ctx.index.children.map(n => n.id), ...ctx.registered.map(p => p.id)])
  const references = referenceTrees(beforeScope.reference)
  for (const pin of plan.sources ?? []) {
    for (const n of pin.path) protectedIds.add(n.id)
  }
  for (const tree of [...before.data.frames, ...references, ...beforeScope.additional, ...old.frames]) {
    for (const n of tree.layers) protectedIds.add(n.id)
  }
  const copies = plan.picks.map((pick, i) => {
    const k = count + i
    const tag = dest.tags[k]
    const frame = result.frames[k]
    check(tag.operation === plan.operation && tag.source === pick.source &&
      frame.layers.every(n => !protectedIds.has(n.id)), 'unexpected-copy')
    const j = ctx.request.frameIds.indexOf(pick.source)
    const source = before.data.frames[j]
    const png = result.pngs[k]
    const { mapping, rounded, pixels, paintReview } = verifyRenderedCopy(source, frame, pick, before.pngs[j], png, { reportMismatch, translatedInk })
    // At the same placement the approved tree is also an independent anchor.
    if (sinceApproval.length && source.layers[0].x === pick.x && source.layers[0].y === pick.y) {
      verifyRenderedCopy(ctx.approved.data.frames[j], frame, pick, ctx.approved.pngs[j], png, { reportMismatch })
    }
    const vectors = new Set(source.layers.filter(n => n.type === 'VECTOR').map(n => n.id))
    const vectorInk = rounded.filter(id => vectors.has(id)), shapeInk = rounded.filter(id => !vectors.has(id))
    return { source: pick.source, copy: frame.id, name: source.name, x: pick.x, y: pick.y,
      layers: mapping.length, textLayers: frame.layers.filter(n => n.type === 'TEXT').length,
      instances: frame.layers.filter(n => n.type === 'INSTANCE').length,
      ...(vectorInk.length && { roundedVectorInk: vectorInk }),
      ...(shapeInk.length && { roundedShapeInk: shapeInk }),
      ...(paintReview && { paintReview }),
      ...(pixels.renderEvidence && { renderEvidence: pixels.renderEvidence }),
      pixelChanges: pixels.changedPixels, identicalPng: png.equals(before.pngs[j]), pngHash: digest(png), mapping }
  })
  return { destination: { id: dest.id, name: dest.name }, copies, previousEntries: count,
    ...(rounded.length && { roundedSourceInk: rounded }),
    ...(siblings.length && { roundedSiblingInk: siblings }),
    ...(priorChanges.length && { roundedPriorInk: priorChanges }),
    unchangedSources: before.data.frames.map(f => f.id), referenceUnchanged: true, viewUnchanged: true,
    unchangedSourceLayers: before.data.frames.reduce((total, f) => total + f.layers.length, 0) }
}

// Use only together with sameDestination, which independently checks all
// copied images. The two receipts still retain their individual raw hashes.
export function sameCopyProof(a, b) {
  const summary = ({ pngHash, identicalPng, roundedVectorInk, roundedShapeInk, ...copy }) => copy
  return equal(a.map(summary), b.map(summary))
}

export function needsConfirmation(changes) {
  return Boolean(changes.roundedSiblingInk?.length || changes.roundedSourceInk?.length || changes.roundedPriorInk?.length ||
    changes.copies.some(c => c.pixelChanges || c.roundedVectorInk?.length || c.roundedShapeInk?.length))
}

// A lost response supplies no evidence. The ordinary comparison has
// already matched the exact operation, destination, fresh IDs, tags,
// sources and all protected entries. Chrome additionally needs the
// original checkpoint. Never convert pixel drift to a lost-reply success.
function witness(dir, plan, ack, changes) {
  const expected = { destination: changes.destination, copies: changes.copies.map(({ source, copy }) => ({ source, copy })) }
  if (ack) check(equal(ack, expected), 'invalid-render-evidence')
  else {
    check(!changes.copies.some(c => c.pixelChanges), 'promotion-unconfirmed')
    if (plan.binding) browserProof(dir, plan, read(join(dir, 'issued.json')), expected)
  }
}

// Compare each sample to its pinned controls first. This cross-check
// cannot authorize drift or substitute a different copy on a later read.
export function confirmPair(first, second) {
  const a = first.changes, b = second.changes
  const controls = ({ view, destination, ...scope }) => scope
  compareScope(controls(first.after.scope), controls(second.after.scope))
  protectedInk(first.after.data, second.after.data, first.after.pngs, second.after.pngs, 'protected-state-changed')
  check(sameCopyProof(a.copies, b.copies) && sameDestination(first.after.scope.destination, second.after.scope.destination),
    a.copies.some(c => c.pixelChanges) || b.copies.some(c => c.pixelChanges)
      ? 'copy-pixels-mismatch' : 'confirmation-mismatch')
}

// A failure code alone is never enough to narrow a write hold. Rebuild the
// actual comparison from the pinned baseline and both independent captures.
// Receipts point only to private child directories, never absolute paths.
export function renderProof(dir, plan, ack, scope, pair, baseline, translatedInk = true) {
  const valid = value => check(value, 'invalid-render-evidence')
  valid(plan.action === 'promote' && Array.isArray(pair) && pair.length === 2 &&
    pair[0].receipt !== pair[1].receipt && scope.parentOperation === plan.parentOperation)
  const { index, reference } = scope
  const frameIds = read(join(dir, 'before', 'layers.json')).frames.map(f => f.id)
  const ctx = { dir, plan, index, reference, registered: plan.registered, request: { frameIds } }
  const before = restore(ctx)
  valid(before.data.pageId === plan.pageId && equal(before.data.order, plan.order))
  ctx.approved = { ...before, data: { ...before.data, frames: before.data.frames.slice() }, pngs: before.pngs.slice() }
  for (const pick of plan.picks) {
    const i = frameIds.indexOf(pick.source)
    ctx.approved.pngs[i] = selectedPNG(dir, pick, i, before.pngs[i])
    ctx.approved.data.frames[i] = selectedFrame(dir, pick, i, before.data.frames[i], ctx.approved.pngs[i], before.pngs[i])
  }
  let previous
  for (const { receipt, afterHash } of pair) {
    valid(typeof receipt === 'string' && receipt.startsWith('after-') && uuid(receipt.slice(6)))
    const after = loadSample(ctx, receipt, afterHash)
    // View changes between observations are checked separately by the
    // normal reader. No other differences between observations are allowed.
    const proof = compareObservation(ctx, before, after, baseline,
      (a, b) => comparePromotion(ctx, a, b, { reportMismatch: true, translatedInk }))
    valid(needsConfirmation(proof))
    witness(dir, plan, ack, proof)
    const current = { changes: proof, after }
    if (previous) confirmPair(previous, current)
    previous = current
  }
  return previous.changes
}

// Only after renderProof has confirmed every copy and protected sibling.
// A pinned sibling under the same canon page is independent. A write to
// the destination itself, the same draft, or a referenced subtree is not.
export function independentOfPromotion(plan, ack, copies, target, inputs = [], originals = []) {
  if (!target || target.operation === plan.operation || target.parentOperation === plan.parentOperation ||
      target.operation === plan.parentOperation || target.title !== plan.title) return false
  if (target.action === 'explore') {
    if (!equal(plan.binding, target.binding) || !target.page || [plan.page, ack.destination.name].includes(target.page)) return false
    if (target.effect === 'append-draft-frames') {
      if (!directId(target.appendTo) || [plan.pageId, ack.destination.id].includes(target.appendTo)) return false
    } else if (target.effect !== 'create-one-new-draft-page' || target.appendTo !== undefined) return false
  } else if (target.action === 'revise' || target.action === 'promote') {
    if (!target.parentOperation || !target.pageId || [plan.pageId, ack.destination.id].includes(target.pageId)) return false
    if (target.action === 'promote' && (!target.destination ||
        [plan.pageId, ack.destination.id].includes(target.destination.id) ||
        [plan.page, ack.destination.name].includes(target.destination.name))) return false
  } else return false
  const affected = new Set()
  for (const c of copies) for (const { source, copy } of c.mapping) {
    affected.add(source)
    affected.add(copy)
  }
  if (target.action === 'explore' && target.appendTo !== undefined) {
    for (const tree of originals) for (const n of tree.layers) {
      if (affected.has(n.id) && n.mainComponentId) affected.add(n.mainComponentId)
    }
    if (affected.has(target.appendTo) || inputs.some(id => affected.has(id))) return false
    if (!target.sources && target.referenceId === null) return target.reference === null && target.referenceHash === null
  }
  if (target.sources) {
    return target.sources.length > 0 && target.referenceId === target.sources[0].target &&
      target.sources.every(pin => pin.path.length >= 2 && pin.path.at(-1).id === pin.target &&
        pin.path.every(node => node.id && !affected.has(node.id)))
  }
  // A legacy direct reference is pinned to a top-level node by baselines().
  // Every ID in each affected subtree is included, even under instances.
  if (typeof target.referenceId === 'string') return directId(target.referenceId) && !affected.has(target.referenceId)
  return target.referenceId === null && (target.action !== 'explore' || target.blank === true || target.independentPage === true)
}
