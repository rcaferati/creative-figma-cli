import { verifyPaintCrops } from './paint-proof.mjs'
import { translated, roundedChild, ambiguousPaint, corroboratedSpan } from './geometry.mjs'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { copyPixelDiff, sameRaster } from './pixel-diff.mjs'
import { isLayerField } from './verify.mjs'

// Apply the same limits when emitting an error and reading an untrusted
// journal. Never carry document values, labels or nested property paths.
export function copyFields(detail) {
  if (!detail) return {}
  const { source, copy, index, property } = detail
  const id = value => typeof value === 'string' && value.length <= 512 &&
    /^(?:\d+:\d+|I\d+:\d+(?:;\d+:\d+)+)$/.test(value)
  if (!id(source) || !id(copy) || source === copy || !Number.isSafeInteger(index) ||
      index < 0 || index >= 10000 || !isLayerField(property)) return {}
  return { copyMismatch: { source, copy, index, property } }
}

function mismatch(source, expected, copy) {
  const error = new Error('copy-layer-mismatch')
  const at = expected.findIndex((layer, i) => !equal(layer, copy.layers[i]))
  const index = at < 0 ? 0 : at
  const before = at < 0 ? source : expected[index]
  const after = at < 0 ? copy : copy.layers[index]
  const property = [...Object.keys(before), ...Object.keys(after)].find(key =>
    isLayerField(key) && (at >= 0 || key !== 'id') &&
    (Object.hasOwn(before, key) !== Object.hasOwn(after, key) || !equal(before[key], after[key])))
  return Object.assign(error, copyFields({ source: source.layers[index].id, copy: copy.layers[index].id, index, property }))
}

// Undefined means use the ordinary translation proof. Only a provably
// excluded descendant can have null ink. The copied root must stay visible.
function clippedInk(box, world, clip, descendant) {
  if (!world || !clip || ![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
      box.width <= 0 || box.height <= 0) return
  const left = box.x + world.dx, top = box.y + world.dy
  const x = Math.max(left, clip.x), y = Math.max(top, clip.y)
  const right = Math.min(left + box.width, clip.x + clip.width)
  const bottom = Math.min(top + box.height, clip.y + clip.height)
  if (right <= x || bottom <= y) return descendant ? null : undefined
  if (left === x && top === y && right === left + box.width && bottom === top + box.height) return
  return { x, y, width: right - x, height: bottom - y }
}

// Promotion always requires a complete frame at the approved page position.
export function verifyCopy(source, copy, { x, y }) {
  check(source.layers[0]?.type === 'FRAME', 'copy-parent-mismatch')
  return verifyCopiedTree(source, copy, { x, y, parent: null })
}

// One rule for remeasured, stationary paint. Callers must verify all
// non-paint fields, the immutable tree and independent native pixels.
// A distant effect cannot increase the budget beyond the layout's scale.
export function roundedInk(node, seen) {
  const a = node?.absoluteRenderBounds, b = seen?.absoluteRenderBounds
  if (!a || !b || equal(a, b) || node.type !== seen.type) return false
  if (node.type === 'VECTOR') {
    if (!Array.isArray(node.vectorPaths) || !node.vectorPaths.length || !equal(node.vectorPaths, seen.vectorPaths)) return false
  } else if (!['RECTANGLE', 'ELLIPSE'].includes(node.type) || node.vectorPaths !== undefined) return false
  for (const box of [a, b]) {
    if (Object.keys(box).length !== 4 || !(box.width > 0 && box.height > 0) ||
        !['x', 'y', 'width', 'height'].every(k => Number.isFinite(box[k]) && Math.fround(box[k]) === box[k])) return false
  }
  for (const [axis, size] of [['x', 'width'], ['y', 'height']]) {
    const end = a[axis] + a[size], other = b[axis] + b[size]
    const scale = Math.max(1, Math.abs(a[axis]), Math.abs(end), Math.abs(b[axis]), Math.abs(other))
    const layout = node.absoluteBoundingBox
    const anchor = layout && Math.max(Math.abs(layout[axis]), Math.abs(layout[axis] + layout[size]))
    const cap = anchor >= 8192 ? Math.min(1 / 64, 2 ** (Math.floor(Math.log2(anchor)) - 23))
      : anchor < 1024 ? 1 / 8192 : 1 / 2048
    const step = Math.min(cap, 2 ** (Math.floor(Math.log2(scale)) - 23))
    if (Math.abs(a[axis] - b[axis]) > step || Math.abs(end - other) > step ||
        Math.abs(a[size] - b[size]) > Math.max(step, 1 / 2048)) return false
  }
  return true
}

export function roundedSourceInk(original, observed, picks) {
  const rounded = []
  const frames = observed.frames.map((frame, k) => {
    const source = original.frames[k]
    if (!source || !picks.some(p => p.source === frame.id)) return frame
    const layers = frame.layers.map((node, i) => {
      const saved = source.layers[i]
      if (equal(saved?.absoluteRenderBounds, node.absoluteRenderBounds)) return node
      check(roundedInk(saved, node), 'protected-state-changed')
      rounded.push(node.id)
      return { ...node, absoluteRenderBounds: saved.absoluteRenderBounds }
    })
    return { ...frame, layers }
  })
  check(equal(original, { ...observed, frames }), 'protected-state-changed')
  return rounded
}

// A pinned frame set can be compared across observations only with all
// its own images. Never infer equivalence from a layer count or a crop.
export function protectedInk(original, observed, before, after, reason) {
  check(Array.isArray(before) && before.length === original.frames.length && Array.isArray(after) &&
    before.length === after.length && sameRaster(before, after), reason)
  if (equal(original, observed)) return []
  try {
    return roundedSourceInk(original, observed, original.frames.map(f => ({ source: f.id })))
  } catch { throw new Error(reason) }
}

export function verifyRenderedCopy(source, copy, pick, beforePNG, afterPNG, { reportMismatch = false } = {}) {
  const rounded = []
  const original = source.layers[0]
  let compared = copy
  if (original && original.x === pick.x && original.y === pick.y &&
    source.layers.length === copy.layers.length && sameRaster(beforePNG, afterPNG)) {
    const layers = copy.layers.map((seen, index) => {
      const node = source.layers[index]
      if (!roundedInk(node, seen)) return seen
      rounded.push(node.id)
      return { ...seen, absoluteRenderBounds: node.absoluteRenderBounds }
    })
    compared = { ...copy, layers }
  }
  let paintReview
  check(original?.type === 'FRAME', 'copy-parent-mismatch')
  const mapping = verifyCopiedTree(source, compared, { x: pick.x, y: pick.y, parent: null,
    reviewPaint(pairs) {
      const details = {}
      const matched = verifyPaintCrops({ ...source, png: beforePNG }, { ...compared, png: afterPNG }, pairs,
        { dx: pick.x - original.x, dy: pick.y - original.y }, details)
      if (details.reason) throw new Error(details.reason)
      if (!matched) return false
      paintReview = pairs.map(({ node }) => node.id)
      return true
    } })
  const moved = Number.isFinite(original.x) && Number.isFinite(original.y) &&
    (original.x !== pick.x || original.y !== pick.y)
  const pixels = copyPixelDiff(beforePNG, afterPNG, source, moved)
  check(!pixels.changedPixels || pixels.renderEvidence.classification === 'bounded-edge' ||
    reportMismatch === true, 'copy-pixels-mismatch')
  return { mapping, rounded, pixels, ...(paintReview && { paintReview }) }
}

// Match in native preorder, never by layer name. Only remap structural
// references. Component identities, strings that look like IDs, styles,
// variable bindings and copy stay literal. With different parents, absolute
// bounds and the root's parent-relative transform have different offsets.
export function verifyCopiedTree(source, copy, { x, y, parent, world, clip, reviewPaint, diagnostics }, disputedInk) {
  check(Number.isFinite(x) && Number.isFinite(y) && source.layers.length &&
    source.layers.length === copy.layers.length, 'copy-scope-mismatch')
  const original = source.layers[0]
  const dx = x - original.x
  const dy = y - original.y
  const ids = new Map(source.layers.map((n, i) => [n.id, copy.layers[i].id]))
  check(ids.size === source.layers.length && new Set(ids.values()).size === ids.size &&
    source.id === original.id && copy.id === ids.get(source.id), 'copy-id-mismatch')
  const direct = id => typeof id === 'string' && /^\d+:\d+$/.test(id)
  const instanceNodes = source.layers.filter(n => n.type === 'INSTANCE')
  const instances = new Set(instanceNodes.map(n => n.id))
  const components = new Set(instanceNodes.map(n => n.mainComponentId))
  const parents = new Map()
  const pending = []
  const layers = source.layers.map((node, i) => {
    const seen = copy.layers[i]
    const id = ids.get(node.id)
    check(!ids.has(id) && !components.has(id), 'copy-id-reused')
    if (direct(node.id)) {
      check(direct(id), 'copy-id-mismatch')
    } else {
      // I<instance>;<component child>[;...] carries the original component
      // path. The local instance ID is the only part that can change.
      const path = /^I(\d+:\d+)((?:;\d+:\d+)+)$/.exec(node.id)
      check(path && instances.has(path[1]) && id === 'I' + ids.get(path[1]) + path[2],
        'copy-instance-path-mismatch')
    }
    const parentId = i ? ids.get(node.parentId) : parent
    check(i ? parentId : node.parentId === null, 'copy-parent-mismatch')
    const expected = { ...node, id, parentId }
    if (!i) {
      expected.x = x
      expected.y = y
      if (node.relativeTransform) {
        check(Array.isArray(node.relativeTransform) && node.relativeTransform.length === 2 &&
          node.relativeTransform.every(row => Array.isArray(row) && row.length === 3 &&
            row.every(Number.isFinite)), 'copy-transform-mismatch')
        const [a, b] = node.relativeTransform
        expected.relativeTransform = [[a[0], a[1], a[2] + dx], [b[0], b[1], b[2] + dy]]
      }
    }
    if (node.type === 'INSTANCE') {
      expected.overrides = node.overrides.map(override => {
        check(ids.has(override.id), 'copy-override-unmapped')
        return { ...override, id: ids.get(override.id) }
      })
    }
    return expected
  })
  // Finish the complete editable comparison before consulting computed
  // bounds. A paint failure must never hide a changed property later on.
  const projected = layers.map((layer, i) => {
    const result = { ...layer }
    for (const key of ['absoluteBoundingBox','absoluteRenderBounds']) {
      if (layer[key] && Object.hasOwn(copy.layers[i], key)) result[key] = copy.layers[i][key]
    }
    return result
  })
  if (!equal({ ...source, id:copy.id, layers:projected }, copy)) throw mismatch(source, projected, copy)
  for (const [i, node] of source.layers.entries()) {
    const expected = layers[i], seen = copy.layers[i], id = expected.id
    const ancestor = parents.get(node.parentId)
    for (const key of ['absoluteBoundingBox', 'absoluteRenderBounds']) {
      if (!node[key]) continue
      const crop = key === 'absoluteRenderBounds' ? clippedInk(node[key], world, clip, i > 0) : undefined
      const deltaX = world?.dx ?? dx, deltaY = world?.dy ?? dy
      try {
        expected[key] = crop !== undefined ? crop :
          translated(node[key], seen[key], deltaX, deltaY,
            ancestor && ((axis, size, tolerance, delta) => {
              if (roundedChild(node, seen, ancestor, key, Boolean(world), axis, size, tolerance, delta)) return true
              if (!reviewPaint || key !== 'absoluteRenderBounds' || clip) return false
              const provenSpan = corroboratedSpan(node, seen, ancestor, deltaX, deltaY)
              if (!provenSpan && !ambiguousPaint(node, seen, ancestor, axis, size, delta)) return false
              if (pending.at(-1)?.node !== node) pending.push({ node, seen, provenSpan })
              return true
            }))
        if (diagnostics && crop === undefined && ['x','y','width','height'].some(field =>
          expected[key][field] !== node[key][field] + (field === 'x' ? deltaX : field === 'y' ? deltaY : 0))) {
          diagnostics.roundedBounds = true
        }
      } catch (error) {
        // Only the separate diagnosis pass can collect disputed paint.
        // All layout, path, style, ID and parent checks still run to completion.
        if (!disputedInk || error.message !== 'copy-bounds-mismatch' ||
            key !== 'absoluteRenderBounds' || !world || !ancestor ||
            !localPaintDifference(node, seen, deltaX, deltaY)) throw error
        disputedInk.push({ source: node.id, copy: id })
        expected[key] = seen[key]
      }
    }
    if (world || parent === null) parents.set(node.id, { node, seen })
  }
  if (!equal({ ...source, id: copy.id, layers }, copy)) throw mismatch(source, layers, copy)
  // No pixels can compensate for a structural or editable difference.
  if (pending.length) check(reviewPaint(pending), 'copy-bounds-mismatch')
  return Array.from(ids, ([source, copy]) => ({ source, copy }))
}

// This is a limit on what can be quarantined, never a passing tolerance.
// Reject missing, malformed, clipped or grossly shifted measurements.
function localPaintDifference(node, seen, dx, dy) {
  const a = node.absoluteRenderBounds, b = seen.absoluteRenderBounds
  if (!['VECTOR', 'RECTANGLE', 'ELLIPSE', 'TEXT'].includes(node.type) ||
      !node.absoluteBoundingBox || !seen.absoluteBoundingBox ||
      (node.type === 'VECTOR' && !node.vectorPaths?.length)) return false
  for (const box of [a, b]) {
    if (!box || Object.keys(box).length !== 4 || !(box.width > 0 && box.height > 0) ||
        !['x','y','width','height'].every(k => Number.isFinite(box[k]))) return false
  }
  for (const [axis, size, delta] of [['x', 'width', dx], ['y', 'height', dy]]) {
    const start = b[axis] - a[axis] - delta, span = b[size] - a[size]
    if (Math.max(Math.abs(start), Math.abs(start + span), Math.abs(span)) > (delta ? 1 / 16 : 0)) return false
  }
  return true
}
