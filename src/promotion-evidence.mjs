import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { digest } from './local.mjs'
import { verifyDrafts } from './verify-drafts.mjs'
import { evidence, referenceTrees } from './revision-evidence.mjs'
import { verifyRenderedCopy } from './verify-copy.mjs'

export const hash = value => digest(JSON.stringify(value))
const directId = id => typeof id === 'string' && /^\d+:\d+$/.test(id)

// Separate remote observations from the host's intended target and order.
// Tags help locate a late result. They cannot establish equivalence.
export function destinationFrames(destination) {
  if (destination === null) return { frames: [], pngs: [] }
  const { id, name, stamp, tags, draft } = destination
  check(directId(id) && typeof name === 'string' && typeof stamp === 'string' &&
    Array.isArray(tags) && tags.length <= 8 && tags.every(tag => directId(tag?.id) &&
      typeof tag.operation === 'string' && typeof tag.source === 'string'), 'invalid-destination')
  if (!tags.length) {
    check(draft === null, 'invalid-destination')
    return { frames: [], pngs: [] }
  }
  const frameIds = tags.map(tag => tag.id)
  const { data, pngs } = verifyDrafts({ pageId: id, frameIds }, draft)
  check(data.pageName === name && equal(data.order, frameIds), 'destination-changed')
  return { frames: data.frames, pngs }
}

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

export function checkSelection(ctx, live) {
  for (const pick of ctx.plan.picks) {
    const index = ctx.request.frameIds.indexOf(pick.source)
    check(index >= 0 && equal(live.data.frames[index], ctx.approved.data.frames[index]) &&
      digest(live.pngs[index]) === pick.pngHash, 'stale-source')
  }
}

export function placement(frames, picks) {
  check(frames.length + picks.length <= 8, 'destination-full')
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

export function comparePromotion(ctx, before, after) {
  const { plan } = ctx
  const { destination: prior, ...beforeScope } = before.scope
  const { destination: dest, ...afterScope } = after.scope
  check(equal(beforeScope.view, afterScope.view), 'context-changed')
  check(equal(beforeScope, afterScope) && equal(before.data, after.data) &&
    equal(before.reference, after.reference) && before.pngs.every((p, i) => p.equals(after.pngs[i])),
  'protected-state-changed')
  checkSelection(ctx, before)
  check(hash(prior) === plan.destination.hash, 'destination-changed')
  check(dest && dest.name === plan.destination.name, 'promotion-not-observed')
  const old = destinationFrames(prior)
  const result = destinationFrames(dest)
  const count = old.frames.length
  if (prior) {
    check(dest.id === prior.id && dest.stamp === prior.stamp &&
      equal(dest.tags.slice(0, count), prior.tags) && equal(result.frames.slice(0, count), old.frames) &&
      old.pngs.every((p, i) => p.equals(result.pngs[i])), 'prior-entries-changed')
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
    const { mapping, rounded, pixels } = verifyRenderedCopy(source, frame, pick, before.pngs[j], png)
    return { source: pick.source, copy: frame.id, name: source.name, x: pick.x, y: pick.y,
      layers: mapping.length, textLayers: frame.layers.filter(n => n.type === 'TEXT').length,
      instances: frame.layers.filter(n => n.type === 'INSTANCE').length,
      ...(rounded.length ? { roundedVectorInk: rounded } : {}),
      pixelChanges: pixels.changedPixels, identicalPng: png.equals(before.pngs[j]), pngHash: digest(png), mapping }
  })
  return { destination: { id: dest.id, name: dest.name }, copies, previousEntries: count,
    unchangedSources: before.data.frames.map(f => f.id), referenceUnchanged: true, viewUnchanged: true,
    unchangedSourceLayers: before.data.frames.reduce((total, f) => total + f.layers.length, 0) }
}
