import { isDeepStrictEqual as equal } from 'node:util'
import { join } from 'node:path'
import { check } from './commands.mjs'
import { sameRaster } from './pixel-diff.mjs'
import { readPrivate } from './private-platform.mjs'
import { digest, read } from './local.mjs'
import { verifyDrafts } from './verify-drafts.mjs'

const hash = value => digest(JSON.stringify(value))
const directId = id => typeof id === 'string' && /^\d+:\d+$/.test(id)

// Separate remote observations from the host's intended target and order.
// Tags help locate a late result. They cannot establish equivalence.
export function destinationFrames(destination) {
  if (destination === null) return { frames: [], pngs: [] }
  const { id, name, stamp, tags, draft } = destination
  check(directId(id) && typeof name === 'string' && typeof stamp === 'string' &&
    Array.isArray(tags) && tags.length <= 24 && tags.every(tag => directId(tag?.id) &&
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

export function sameDestination(a, b) {
  if (equal(a, b)) return true
  if (!a?.draft || !b?.draft) return false
  const structure = d => ({ ...d, draft: { ...d.draft, frames: d.draft.frames.map(({ png, ...frame }) => frame) } })
  return equal(structure(a), structure(b)) && sameRaster(destinationFrames(a).pngs, destinationFrames(b).pngs)
}

export function checkDestination(ctx, dest) {
  const spec = ctx.plan.destination
  if (hash(dest) === spec.hash) return
  check(ctx.dir && !spec.create, 'destination-changed')
  const pinned = read(join(ctx.dir, 'destination.json'))
  check(hash(pinned) === spec.hash && sameDestination(pinned, dest), 'destination-changed')
}

// When a live export has a different PNG encoding, retain the original
// selection too. Its raw hash is part of the immutable approval.
export function selectedPNG(dir, pick, index, observed) {
  if (digest(observed) === pick.pngHash) return observed
  const approved = readPrivate(join(dir, 'approved-' + (index + 1) + '.png'), 'stale-source', 12 * 1024 * 1024)
  check(digest(approved) === pick.pngHash && sameRaster(approved, observed), 'stale-source')
  return approved
}
