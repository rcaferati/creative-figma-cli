import { isDeepStrictEqual as equal } from 'node:util'
import { join } from 'node:path'
import { limits } from './evidence-limits.mjs'
import { check } from './commands.mjs'
import { sameRaster } from './pixel-diff.mjs'
import { readPrivate } from './private-platform.mjs'
import { digest, read } from './local.mjs'
import { verifyDrafts } from './verify-drafts.mjs'
import { roundedSourceInk, protectedInk } from './verify-copy.mjs'

const hash = value => digest(JSON.stringify(value))
const directId = id => typeof id === 'string' && /^\d+:\d+$/.test(id)

// Separate remote observations from the host's intended target and order.
// Tags help locate a late result. They cannot establish equivalence.
export function destinationFrames(destination) {
  if (destination === null) return { frames: [], pngs: [] }
  const { id, name, stamp, tags, draft } = destination
  check(directId(id) && typeof name === 'string' && typeof stamp === 'string' &&
    Array.isArray(tags) && tags.length <= limits.frames && tags.every(tag => directId(tag?.id) &&
      typeof tag.operation === 'string' && typeof tag.source === 'string'), 'invalid-destination')
  if (!tags.length) {
    check(draft === null, 'invalid-destination')
    return { frames: [], pngs: [] }
  }
  const frameIds = tags.map(tag => tag.id)
  const { data, pngs } = verifyDrafts({ pageId: id, frameIds }, draft, { destination: true })
  check(data.pageName === name && equal(data.order, frameIds), 'destination-changed')
  return { frames: data.frames, pngs }
}

// A prior entry retains its IDs, order, stamp, native properties and pixels.
// Keep the complete raw captures. Only computed shape paint can differ.
export function priorInk(old, result, reason = 'prior-entries-changed') {
  const count = old.frames.length
  return protectedInk({ frames: old.frames }, { frames: result.frames.slice(0, count) },
    old.pngs, result.pngs.slice(0, count), reason)
}

function destinationInk(a, b) {
  if (equal(a, b)) return []
  check(a?.draft && b?.draft, 'destination-changed')
  const metadata = d => ({ ...d, draft: { ...d.draft, frames: [] } })
  check(equal(metadata(a), metadata(b)), 'destination-changed')
  return priorInk(destinationFrames(a), destinationFrames(b), 'destination-changed')
}

export function sameDestination(a, b) {
  try { destinationInk(a, b); return true } catch { return false }
}

export function checkDestination(ctx, dest) {
  const spec = ctx.plan.destination
  if (hash(dest) === spec.hash) return []
  check(ctx.dir && !spec.create, 'destination-changed')
  const pinned = read(join(ctx.dir, 'destination.json'))
  check(hash(pinned) === spec.hash, 'destination-changed')
  return destinationInk(pinned, dest)
}

// Anchor both ends to the proposal as well as to each other. Never add
// two one-step differences to manufacture a larger drift allowance.
export function checkAppend(ctx, prior, old, result) {
  const initial = checkDestination(ctx, prior)
  const during = priorInk(old, result)
  if (initial.length && during.length) {
    const pinned = read(join(ctx.dir, 'destination.json'))
    check(hash(pinned) === ctx.plan.destination.hash, 'destination-changed')
    priorInk(destinationFrames(pinned), result)
  }
  return [...new Set([...initial, ...during])]
}

// When a live export has a different PNG encoding, retain the original
// selection too. Its raw hash is part of the immutable approval.
export function selectedPNG(dir, pick, index, observed) {
  if (digest(observed) === pick.pngHash) return observed
  const approved = readPrivate(join(dir, 'approved-' + (index + 1) + '.png'), 'stale-source', 12 * 1024 * 1024)
  check(digest(approved) === pick.pngHash && sameRaster(approved, observed), 'stale-source')
  return approved
}

// Keep the approved bytes independent of the live observation. The approved
// layer hash never changes, even if the renderer recomputed a shape's ink.
export function selectedFrame(dir, pick, index, observed, approvedPNG, observedPNG) {
  check(observed?.id === pick.source, 'stale-source')
  if (hash(observed) === pick.layerHash) return observed
  const file = join(dir, 'approved-' + (index + 1) + '.json')
  const frame = JSON.parse(readPrivate(file, 'stale-source', 32 * 1024 * 1024))
  check(hash(frame) === pick.layerHash, 'stale-source')
  check(digest(approvedPNG) === pick.pngHash, 'stale-source')
  roundedSourceInk({ frames:[frame] }, { frames:[observed] }, [pick], [approvedPNG], [observedPNG])
  return frame
}
