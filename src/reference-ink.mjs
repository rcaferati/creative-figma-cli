import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { digest, privateDir } from './local.mjs'
import { read, once, uuid } from './plan.mjs'
import { verify } from './verify.mjs'
import { protectedInk } from './verify-copy.mjs'
import { assertDecodable } from './pixel-diff.mjs'

const reason = 'reference-changed'
const trees = ref => ref.kind === 'sources' ? ref.sources : [ref]

function image(tree, png, native) {
  const request = { kind:'render', target:tree.target, ...(native && { native:true }) }
  const bytes = verify(request, { kind:'render', target:tree.target, layers:tree.layers, png }).png
  assertDecodable(bytes)
  return bytes
}

// The original (exact) proposal read stays immutable. A render is optional
// until an observer needs to explain a difference in computed shape paint.
export function pinReference(ctx, images) {
  if (!images) return
  const inputs = trees(ctx.reference)
  check(Array.isArray(images) && images.length === inputs.length, reason)
  const pins = inputs.map((tree, i) => {
    if (!images[i]) return null
    try { return image(tree, images[i], ctx.plan.derive).toString('base64') }
    catch { return null }
  })
  if (!pins.some(Boolean)) return
  const bytes = JSON.stringify(pins)
  check(Buffer.byteLength(bytes) < 25 * 1024 * 1024, reason)
  once(ctx.dir, 'reference-ink.json', bytes)
  return { referenceInkHash:digest(bytes) }
}

function witness(ctx) {
  const { plan, paths:{ base } } = ctx
  const owner = plan.parentOperation ?? plan.operation
  check(uuid(owner), reason)
  const dir = privateDir(join(privateDir(join(base,'operations')),owner))
  const { plan:parent, digest:sum } = read(join(dir,'plan.json'))
  check(parent.operation === owner && parent.action === 'explore' &&
    sum === (plan.parentDigest ?? ctx.digest) && sum === digest(JSON.stringify(parent)) &&
    parent.referenceHash === digest(JSON.stringify(ctx.reference)), reason)
  check(existsSync(join(dir,'issued.json')), reason)
  const issued = read(join(dir,'issued.json'))
  check(issued.operation === owner && uuid(issued.checkpoint), reason)
  if (issued.referenceInkHash) {
    const pins = read(join(dir,'reference-ink.json'))
    check(issued.referenceInkHash === digest(JSON.stringify(pins)), reason)
    return pins
  }
  // Old appends can have the same top-level source as a protected sibling.
  // Never substitute a nearby frame, a nested crop or a later read.
  check(parent.appendTo && issued.siblingHash, reason)
  const siblings = read(join(dir,'siblings.json'))
  check(digest(JSON.stringify(siblings)) === issued.siblingHash, reason)
  return trees(ctx.reference).map(tree => {
    const index = siblings.trees.findIndex(s => s.target === tree.target && equal(s.layers,tree.layers))
    return index < 0 ? null : siblings.images[index]
  })
}

export function checkReference(ctx, observed, images, changes) {
  const original = ctx.reference
  if (equal(original, observed)) return []
  try {
    const observedTrees = trees(observed), inputs = trees(original)
    check(observedTrees.length === inputs.length, reason)
    const normalized = observedTrees.map((tree,i) => ({ ...tree, layers:inputs[i].layers }))
    check(equal(original, observed.kind === 'sources' ? { ...observed, sources:normalized } : normalized[0]), reason)
    const pins = witness(ctx)
    check(Array.isArray(pins) && pins.length === inputs.length && images?.length === inputs.length, reason)
    return inputs.flatMap((tree,i) => {
      const next = observedTrees[i]
      if (equal(tree.layers,next.layers)) return []
      const before = image(tree,pins[i],ctx.plan.derive)
      const after = image(next,images[i],ctx.plan.derive)
      const data = t => ({ frames:[{ id:t.target, layers:t.layers }] })
      const ids = protectedInk(data(tree), data(next), [before], [after], reason)
      if (changes) {
        const affected = new Set(ids)
        const bounds = next.layers.filter(n => affected.has(n.id)).map(n => [n.id,n.absoluteRenderBounds])
        changes.push({ index:i, bounds, ...(ctx.plan.action === 'explore' && { png:images[i] }) })
      }
      return ids
    })
  } catch { throw new Error(reason) }
}

// Keep the original reference digest. Only store changed bounds and the
// observed image (child operations already keep each reference PNG).
export function verifyReferenceChanges(ctx, changes, imageAt) {
  const observed = structuredClone(ctx.reference)
  const sources = trees(observed)
  const images = sources.map(() => null)
  check(Array.isArray(changes) && changes.length && changes.length <= sources.length, reason)
  for (const { index, bounds, png } of changes) {
    check(Number.isInteger(index) && sources[index] && !images[index], reason)
    const layers = new Map(sources[index].layers.map(n => [n.id,n]))
    for (const [id, box] of bounds) {
      check(layers.has(id), reason)
      layers.get(id).absoluteRenderBounds = box
    }
    images[index] = imageAt ? imageAt(index) : png
  }
  const expected = []
  const ids = checkReference(ctx, observed, images, expected)
  check(ids.length && equal(expected,changes), reason)
  return ids
}
