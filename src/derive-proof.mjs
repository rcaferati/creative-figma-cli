import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { verifyCopiedTree } from './verify-copy.mjs'

const direct = id => typeof id === 'string' && id.length <= 512 && /^\d+:\d+$/.test(id)

// The observer has verified frame membership and preorder. Compute each
// subtree's exclusive end from that observation, never from the recipe's
// claimed copy length. This also catches extra children on the last branch.
function indexDraft(data, protectedIds, sharedPage) {
  const nodes = new Map()
  check(direct(data.pageId) && (sharedPage || !protectedIds.has(data.pageId)), 'copy-id-reused')
  for (const { id: frame, layers } of data.frames) {
    const stack = []
    for (const [start, layer] of layers.entries()) {
      check(layer.id !== data.pageId && !protectedIds.has(layer.id) && !nodes.has(layer.id), 'copy-id-reused')
      while (stack.length && stack.at(-1).layer.id !== layer.parentId) stack.pop().end = start
      check(start ? stack.length : layer.parentId === null && layer.id === frame, 'copy-parent-mismatch')
      const entry = { layer, frame, layers, start, end: layers.length }
      nodes.set(layer.id, entry)
      stack.push(entry)
    }
  }
  return nodes
}

function translation(pin, copy, nodes) {
  const original = pin.layers[0]
  let x = copy.x
  let y = copy.y
  // The new parent can itself be nested. Only a translation is justified
  // by this proof. A parent transform that rotates or scales the copy needs
  // a different comparison, even when the copy's local dimensions match.
  for (let id = copy.parentId; id !== null;) {
    const parent = nodes.get(id).layer
    const m = parent.relativeTransform
    check(!parent.rotation && (!m || (m[0]?.[0] === 1 && m[0]?.[1] === 0 &&
      m[1]?.[0] === 0 && m[1]?.[1] === 1)), 'copy-transform-mismatch')
    x += parent.x
    y += parent.y
    id = parent.parentId
  }
  // Page-level originals have a known origin. A nested source pin only
  // encodes the ancestors' identity and position in their parent. Use its
  // observed bounds to establish a common movement for the whole subtree.
  if (pin.path.length === 2) return { dx: x - original.x, dy: y - original.y }
  const a = original.absoluteBoundingBox ?? original.absoluteRenderBounds
  const b = copy.absoluteBoundingBox ?? copy.absoluteRenderBounds
  if (!a || !b) return
  const dx = b.x - a.x
  const dy = b.y - a.y
  check(Number.isFinite(dx) && Number.isFinite(dy), 'copy-bounds-mismatch')
  return { dx, dy }
}

// A newly authored viewport can crop a native copy without changing any
// layer. Prove a simple rectangular clip from the independent draft read.
// Don't infer a clip or the world translation from the disputed ink.
function viewportClip(parent, source, copy) {
  if (!parent || parent.type !== 'FRAME' || parent.parentId !== null || parent.clipsContent !== true ||
      parent.visible !== true || parent.isMask !== false || parent.rotation !== 0 ||
      ![parent.cornerRadius, parent.topLeftRadius, parent.topRightRadius, parent.bottomLeftRadius,
        parent.bottomRightRadius].every(radius => radius === 0)) return
  const { x, y, width, height } = parent
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
      !equal(parent.relativeTransform, [[1, 0, x], [0, 1, y]]) ||
      !equal(parent.absoluteBoundingBox, { x, y, width, height })) return
  for (const node of [source, copy]) {
    const box = node.absoluteBoundingBox
    if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
        box.width <= 0 || box.height <= 0 || node.visible !== true || node.isMask !== false ||
        !equal(node.relativeTransform, [[1, 0, node.x], [0, 1, node.y]])) return
  }
  if (copy.absoluteBoundingBox.x !== Math.fround(x + copy.x) ||
      copy.absoluteBoundingBox.y !== Math.fround(y + copy.y)) return
  return parent.absoluteBoundingBox
}

export function derivationPins(reference) {
  check(reference?.kind === 'sources' && Array.isArray(reference.sources) &&
    reference.sources.length > 0 && reference.sources.length <= 16,
  'invalid-derivation')
  const pins = new Map()
  const protectedIds = new Set()
  for (const { target, path, layers } of reference.sources) {
    check(direct(target) && !pins.has(target) && path.at(-1)?.id === target &&
      layers[0]?.id === target && !path.slice(0, -1).some(step => step.type === 'INSTANCE'),
    'invalid-derivation-source')
    check(!layers[0].locked && !path.some(step => step.locked), 'locked-target')
    pins.set(target, { path, layers })
    for (const step of path) protectedIds.add(step.id)
    const members = new Map(layers.map(layer => [layer.id, layer.type]))
    for (const layer of layers) {
      check([layer.x, layer.y, layer.width, layer.height].every(Number.isFinite), 'invalid-derivation-source')
      if (!direct(layer.id)) {
        const path = /^I(\d+:\d+)(?:;\d+:\d+)+$/.exec(layer.id)
        check(path && members.get(path[1]) === 'INSTANCE', 'invalid-derivation-source')
      }
      protectedIds.add(layer.id)
      if (layer.type === 'INSTANCE') {
        check(direct(layer.mainComponentId) && Array.isArray(layer.overrides) &&
          layer.overrides.every(o => members.has(o.id)), 'invalid-derivation-source')
        protectedIds.add(layer.mainComponentId)
      }
    }
  }
  return { pins, protectedIds }
}

function checkClaim(claim) {
  check(claim && Object.getPrototypeOf(claim) === Object.prototype &&
    Object.keys(claim).length === 4 && ['source', 'copy', 'parent', 'frame'].every(key =>
      Object.hasOwn(claim, key) && direct(claim[key])), 'invalid-derivation')
}

// Validate even a partial acknowledgement before writing it to the journal.
export function checkClaims(plan, { frameIds, pageId, derivations }) {
  if (!plan.derive) return check(derivations === undefined, 'invalid-derivation')
  const pending = new Set(plan.sources.map(pin => pin.target))
  const copies = new Set()
  check(Array.isArray(derivations) && derivations.length > 0 && derivations.length <= 128, 'invalid-derivation')
  for (const claim of derivations) {
    checkClaim(claim)
    const { source, copy, parent, frame } = claim
    check(plan.sources.some(pin => pin.target === source) && frameIds.includes(frame) &&
      !copies.has(copy) && copy !== source && copy !== parent && copy !== pageId &&
      (parent === pageId) === (copy === frame), 'invalid-derivation')
    pending.delete(source)
    copies.add(copy)
  }
  check(!pending.size, 'incomplete-derivation')
}

export const derivationSummary = proofs =>
  proofs.map(({ mapping, ...claim }) => ({ ...claim, layers: mapping.length }))

// Both inputs are independently checked snapshots (sources and verifyDrafts).
// Claims only identify candidate roots. Rebuild the complete mapping in order.
export function verifyDerivation(reference, data, derivations, review, diagnostics) {
  return compareDerivation(reference, data, derivations, undefined, review, diagnostics)
}

// This path never returns a proof. Even one non-paint conflict aborts it.
export function disputedPaint(reference, data, derivations, { archived = false } = {}) {
  const differences = []
  compareDerivation(reference, data, derivations, differences)
  // A historical capture may be explainable by a newer verifier. A fresh
  // observation is still mandatory before the draft becomes a baseline.
  check(archived || differences.length > 0, 'missing-paint-conflict')
  return differences
}

function compareDerivation(reference, data, derivations, differences, review, diagnostics) {
  check(Array.isArray(derivations) && derivations.length > 0 && derivations.length <= 128, 'invalid-derivation')
  const { pins, protectedIds } = derivationPins(reference)
  // A shared page is a container. Its source layers remain protected.
  const nodes = indexDraft(data, protectedIds, reference.sources.some(s =>
    s.path[0].type === 'PAGE' && s.path[0].id === data.pageId))
  const used = new Set()
  const covered = new Set()
  const visual = []
  const proofs = Array.from(derivations, claim => {
    checkClaim(claim)
    const { source, copy, parent, frame } = claim
    const entry = nodes.get(copy)
    const pin = pins.get(source)
    check(pin && entry && entry.frame === frame && (entry.layer.parentId ?? data.pageId) === parent,
      'derivation-target-mismatch')
    check(entry.end - entry.start === pin.layers.length, 'copy-scope-mismatch')
    const layers = entry.layers.slice(entry.start, entry.end)
    for (const layer of layers) {
      check(!used.has(layer.id), 'derivation-overlap')
      used.add(layer.id)
    }
    const { x, y, parentId } = entry.layer
    const world = translation(pin, entry.layer, nodes)
    const clip = viewportClip(nodes.get(parentId)?.layer, pin.layers[0], entry.layer)
    const result = { source, copy, parent, frame }
    const reviewPaint = review && world && (pairs => {
      visual.push(() => {
        result.paintReview = review(pin, entry, pairs, world)
        check(result.paintReview, 'render-unavailable')
      })
      return true
    })
    const mapping = verifyCopiedTree({ id: source, layers: pin.layers }, { id: copy, layers },
      { x, y, parent: parentId, world, clip, reviewPaint, diagnostics }, differences)
    covered.add(source)
    result.mapping = mapping
    return result
  })
  check(covered.size === pins.size, 'incomplete-derivation')
  // Confirm every native mapping before looking at any image.
  for (const validate of visual) validate()
  return proofs
}
