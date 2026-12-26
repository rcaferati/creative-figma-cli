import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'

// Translating a Figma frame can round both edges of an absolute box to
// float32. Keep the unchanged axis exact, including when the copy is at the
// same coordinates on a different page. Never relax local sizes or styles.
export function translated(box, seen, dx, dy, childAxis, dw = 0, reason = 'copy-bounds-mismatch') {
  const expected = { ...box }
  for (const [axis, size, delta] of [['x', 'width', dx], ['y', 'height', dy]]) {
    const resize = axis === 'x' ? dw : 0
    if (!delta && !resize) continue
    const extent = box[size] + resize
    const start = box[axis] + delta
    const scale = Math.max(1, Math.abs(start), Math.abs(box[axis]), Math.abs(box[size]), Math.abs(extent))
    const tolerance = Math.min(1 / 1024, scale * 2 ** -21)
    check(Number.isFinite(seen?.[axis]) && Number.isFinite(seen[size]) &&
      ((Math.abs(seen[axis] - start) <= tolerance && Math.abs(seen[size] - extent) <= tolerance) ||
        !resize && childAxis?.(axis, size, tolerance, delta)),
    reason)
    expected[axis] = seen[axis]
    expected[size] = seen[size]
  }
  return expected
}

// Distance to the midpoint with the adjacent float32 in this direction.
// A power of two has different spacing on either side.
function halfStep(value, direction) {
  const magnitude = Math.abs(value)
  const exponent = Math.floor(Math.log2(magnitude))
  const inward = value * direction < 0 && magnitude === 2 ** exponent
  return 2 ** Math.max(-150, exponent - (inward ? 25 : 24))
}

// Both measured edges were rounded. Translate the source rounding interval
// by the independently known tree displacement and require overlap with the
// destination interval. A shared midpoint belongs only to an even float.
function samePaintedEdge(source, copy, delta, inkLimit) {
  if (![source, copy].every(n => Number.isFinite(n) && Math.fround(n) === n)) return false
  const gap = (copy - source) - delta
  if (gap === 0) return true
  if (Math.abs(gap) > inkLimit) return false
  const direction = Math.sign(gap)
  const a = halfStep(source, direction), b = halfStep(copy, -direction)
  return Math.abs(gap) < a + b || (Math.abs(gap) === a + b &&
    Math.fround(source + direction * a) === source && Math.fround(copy - direction * b) === copy)
}

// At 8192 px a float32 step reaches 1/1024 px. Reconstruct both child
// origins from their parents. Never infer movement from the disputed ink.
export function roundedChild(node, seen, ancestor, key, derived, axis, size, tolerance, delta) {
  const a = node.absoluteBoundingBox?.[axis]
  const b = seen.absoluteBoundingBox?.[axis]
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.max(Math.abs(a), Math.abs(b)) < 8192) return false
  for (const [child, parent] of [[node, ancestor.node], [seen, ancestor.seen]]) {
    if (!parent?.absoluteBoundingBox || !equal(child.relativeTransform, [[1, 0, child.x], [0, 1, child.y]]) ||
        !equal(parent.relativeTransform, [[1, 0, parent.x], [0, 1, parent.y]]) ||
        child.absoluteBoundingBox[axis] !== Math.fround(parent.absoluteBoundingBox[axis] + child[axis])) return false
  }
  // One representable step at the proven layout position, never at the
  // possibly much larger effect bounds. Both edge intervals still must meet.
  const scale = Math.max(Math.abs(a), Math.abs(b))
  const inkLimit = Math.min(1 / 16, Math.max(1 / 512, 2 ** (Math.floor(Math.log2(scale)) - 23)))
  const src = node[key], dst = seen[key]
  if (key === 'absoluteBoundingBox') return src[size] === dst[size] && (derived || Math.abs((b - a) - delta) <= inkLimit)
  if (derived) {
    const left = Math.fround(b + (src[axis] - a))
    const right = Math.fround(b + (src[axis] + src[size] - a))
    if (dst[axis] === left && (Math.abs(dst[size] - src[size]) <= tolerance || dst[size] === right - left)) return true
  }
  // Stroked paths can quantize again when the renderer expands the
  // path at the already rounded child origin. Check both independent
  // origins, the local offsets of both painted edges and the span. A
  // full extra grid step is a different measurement, even at a tie.
  const step = Math.min(1 / 16, 2 ** (Math.floor(Math.log2(scale)) - 23))
  const offset = (b - a) - delta
  if (key === 'absoluteRenderBounds' && offset !== 0 && Math.abs(offset) <= step &&
      node.type === 'VECTOR' && node.strokeWeight > 0 && Number.isFinite(node.strokeWeight) &&
      Array.isArray(node.strokes) && node.strokes.some(paint => paint.visible !== false) && node.vectorPaths?.length &&
      !node.effects?.length && [src, dst].every(box => box[size] > 0 &&
        [box[axis], box[size], box[axis] + box[size]].every(v => Number.isFinite(v) && Math.fround(v) === v))) {
    const left = (dst[axis] - b) - (src[axis] - a)
    const span = dst[size] - src[size]
    if (Math.max(Math.abs(left), Math.abs(left + span), Math.abs(span)) < step) return true
  }
  return [src, dst].every(box => box[size] > 0 && Math.fround(box[size]) === box[size]) &&
    Math.abs(dst[size] - src[size]) <= inkLimit &&
    samePaintedEdge(src[axis], dst[axis], delta, inkLimit) &&
    samePaintedEdge(src[axis] + src[size], dst[axis] + dst[size], delta, inkLimit)
}
