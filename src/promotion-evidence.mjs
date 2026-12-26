import { isDeepStrictEqual as equal } from 'node:util'
import { join } from 'node:path'
import { check } from './commands.mjs'
import { sameRaster } from './pixel-diff.mjs'
import { digest } from './local.mjs'
import { read, uuid } from './plan.mjs'
import { destinationFrames, checkDestination, selectedPNG, sameDestination } from './destination.mjs'
import { evidence, referenceTrees, restore, loadSample, compareObservation } from './revision-evidence.mjs'
import { roundedSourceInk, verifyRenderedCopy } from './verify-copy.mjs'

export { roundedSourceInk, destinationFrames, checkDestination }
export const hash = value => digest(JSON.stringify(value))
const directId = id => typeof id === 'string' && /^\d+:\d+$/.test(id)

export function sample(ctx, result) {
  const source = evidence(ctx, result.source)
  const dest = result.destination
  const spec = ctx.plan.destination
  if (dest !== null) {
    check(dest.name === spec.name && (spec.create || dest.id === spec.id) &&
      dest.id !== ctx.plan.pageId && dest.id !== ctx.index.pageId &&
      !ctx.plan.sources?.some(s => s.path[0].id === dest.id), 'invalid-destination')
  } else check(spec.create, 'invalid-destination')
  destinationFrames(dest)
  source.scope.destination = dest
  return source
}

// Reserve room for new IDs, position-dependent number lengths and PNG
// variation. This is an admission estimate. Always enforce actual read limits.
export function checkCapacity(ctx, raw) {
  const mib = 1024 * 1024
  const size = data => Buffer.byteLength(JSON.stringify(data))
  const frames = raw.destination?.draft?.frames ?? []
  let bytes = size(raw.destination)
  let layers = frames.reduce((sum, f) => sum + f.layers.length, 0)
  check(frames.length + ctx.plan.picks.length <= 24, 'destination-full')
  for (const pick of ctx.plan.picks) {
    const frame = raw.source.draft.frames.find(f => f.id === pick.source)
    check(frame, 'wrong-frame')
    layers += frame.layers.length
    const estimate = size(frame) + frame.layers.length * 32 + 4096
    check(estimate <= 30 * mib, 'destination-full')
    bytes += estimate
  }
  const reference = size(ctx.reference)
  const source = size(raw.source)
  check(layers <= 40000 && bytes <= 64 * mib && bytes + source + reference +
    size(ctx.index) < 156 * mib && bytes + reference + size(raw.source.additional) +
    size(ctx.index) < 95 * mib, 'destination-full')
}

export function checkSelection(ctx, live) {
  for (const pick of ctx.plan.picks) {
    const index = ctx.request.frameIds.indexOf(pick.source)
    check(index >= 0 && equal(live.data.frames[index], ctx.approved.data.frames[index]) &&
      (digest(live.pngs[index]) === pick.pngHash ||
        (ctx.approved.pngs?.[index] && digest(ctx.approved.pngs[index]) === pick.pngHash &&
          sameRaster(live.pngs[index], ctx.approved.pngs[index]))), 'stale-source')
  }
}

export function placement(frames, picks) {
  check(frames.length + picks.length <= 24, 'destination-full')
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

export function comparePromotion(ctx, before, after, { reportMismatch = false } = {}) {
  const { plan } = ctx
  const { destination: prior, ...beforeScope } = before.scope
  const { destination: dest, ...afterScope } = after.scope
  check(equal(beforeScope.view, afterScope.view), 'context-changed')
  check(equal(beforeScope, afterScope) && sameRaster(before.reference, after.reference) && sameRaster(before.pngs, after.pngs),
  'protected-state-changed')
  const rounded = roundedSourceInk(before.data, after.data, plan.picks)
  checkSelection(ctx, before)
  checkDestination(ctx, prior)
  check(dest && dest.name === plan.destination.name, 'promotion-not-observed')
  const old = destinationFrames(prior)
  const result = destinationFrames(dest)
  const count = old.frames.length
  if (prior) {
    check(dest.id === prior.id && dest.stamp === prior.stamp &&
      equal(dest.tags.slice(0, count), prior.tags) && equal(result.frames.slice(0, count), old.frames) &&
      old.pngs.every((p, i) => sameRaster(p, result.pngs[i])), 'prior-entries-changed')
  } else check(dest.stamp === plan.operation, 'destination-stamp-mismatch')
  check(result.frames.length === count + plan.picks.length, 'unexpected-copy-count')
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
    const { mapping, rounded, pixels } = verifyRenderedCopy(source, frame, pick, before.pngs[j], png, { reportMismatch })
    return { source: pick.source, copy: frame.id, name: source.name, x: pick.x, y: pick.y,
      layers: mapping.length, textLayers: frame.layers.filter(n => n.type === 'TEXT').length,
      instances: frame.layers.filter(n => n.type === 'INSTANCE').length,
      ...(rounded.length ? { roundedVectorInk: rounded } : {}),
      ...(pixels.renderEvidence && { renderEvidence: pixels.renderEvidence }),
      pixelChanges: pixels.changedPixels, identicalPng: png.equals(before.pngs[j]), pngHash: digest(png), mapping }
  })
  return { destination: { id: dest.id, name: dest.name }, copies, previousEntries: count,
    ...(rounded.length && { roundedSourceInk: rounded }),
    unchangedSources: before.data.frames.map(f => f.id), referenceUnchanged: true, viewUnchanged: true,
    unchangedSourceLayers: before.data.frames.reduce((total, f) => total + f.layers.length, 0) }
}

// Use only together with sameDestination, which independently checks all
// copied images. The two receipts still retain their individual raw hashes.
export function sameCopyProof(a, b) {
  const summary = ({ pngHash, identicalPng, ...copy }) => copy
  return equal(a.map(summary), b.map(summary))
}

// A failure code alone is never enough to narrow a write hold. Rebuild the
// actual comparison from the pinned baseline and both independent captures.
// Receipts point only to private child directories, never absolute paths.
export function renderProof(dir, plan, ack, scope, pair, baseline) {
  const valid = value => check(value, 'invalid-render-evidence')
  valid(ack && plan.action === 'promote' && Array.isArray(pair) && pair.length === 2 &&
    pair[0].receipt !== pair[1].receipt && scope.parentOperation === plan.parentOperation)
  const { index, reference } = scope
  const frameIds = read(join(dir, 'before', 'layers.json')).frames.map(f => f.id)
  const ctx = { dir, plan, index, reference, registered: plan.registered, request: { frameIds } }
  const before = restore(ctx)
  valid(before.data.pageId === plan.pageId && equal(before.data.order, plan.order))
  for (const pick of plan.picks) {
    const frame = before.data.frames.find(f => f.id === pick.source)
    valid(frame && hash(frame) === pick.layerHash)
  }
  ctx.approved = { ...before, pngs: before.pngs.slice() }
  for (const pick of plan.picks) {
    const i = frameIds.indexOf(pick.source)
    ctx.approved.pngs[i] = selectedPNG(dir, pick, i, before.pngs[i])
  }
  let result, observedData, observedDestination
  for (const { receipt, afterHash } of pair) {
    valid(typeof receipt === 'string' && receipt.startsWith('after-') && uuid(receipt.slice(6)))
    const after = loadSample(ctx, receipt, afterHash)
    // View changes between observations are checked separately by the
    // normal reader. No other differences between observations are allowed.
    const proof = compareObservation(ctx, before, after, baseline,
      (a, b) => comparePromotion(ctx, a, b, { reportMismatch: true }))
    const { destination, copies } = proof
    valid(equal(ack, { destination, copies: copies.map(({ source, copy }) => ({ source, copy })) }))
    valid(!result || (sameCopyProof(result.copies, copies) && equal(observedData, after.data) &&
      sameDestination(observedDestination, after.scope.destination)))
    observedDestination = after.scope.destination
    result = proof
    observedData = after.data
  }
  valid(result.roundedSourceInk || result.copies.some(c => c.pixelChanges > 0))
  return result
}

// Only after renderProof has confirmed every copy and protected sibling.
// A pinned sibling under the same canon page is independent. A write to
// the destination itself, the same draft, or a referenced subtree is not.
export function independentOfPromotion(plan, ack, copies, target) {
  if (!target || target.operation === plan.operation || target.parentOperation === plan.parentOperation ||
      target.operation === plan.parentOperation || target.title !== plan.title) return false
  if (target.action === 'explore') {
    if (target.effect !== 'create-one-new-draft-page' || !target.page ||
        [plan.page, ack.destination.name].includes(target.page)) return false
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
  if (target.sources) {
    return target.sources.length > 0 && target.referenceId === target.sources[0].target &&
      target.sources.every(pin => pin.path.length >= 2 && pin.path.at(-1).id === pin.target &&
        pin.path.every(node => node.id && !affected.has(node.id)))
  }
  // A legacy direct reference is pinned to a top-level node by baselines().
  // Every ID in each affected subtree is included, even under instances.
  if (typeof target.referenceId === 'string') return directId(target.referenceId) && !affected.has(target.referenceId)
  return target.referenceId === null && (target.action !== 'explore' || target.blank === true)
}
