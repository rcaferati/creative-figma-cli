import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'

// Translating a Figma frame can round both edges of an absolute box to
// float32. Keep the unchanged axis exact, including when the copy is at the
// same coordinates on a different page. Never relax local sizes or styles.
export function translated(box, seen, dx, dy, childAxis, dw = 0, reason = 'copy-bounds-mismatch', dh = 0) {
  const expected = { ...box }
  for (const [axis, size, delta] of [['x', 'width', dx], ['y', 'height', dy]]) {
    const resize = axis === 'x' ? dw : dh
    if (!delta && !resize) continue
    const extent = box[size] + resize
    const start = box[axis] + delta
    const scale = Math.max(1, Math.abs(start), Math.abs(box[axis]), Math.abs(box[size]), Math.abs(extent))
    const tolerance = Math.min(1 / 1024, scale * 2 ** -21)
    check(Number.isFinite(seen?.[axis]) && Number.isFinite(seen[size]) && seen[size] >= 0 && extent >= 0 &&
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

// A filled, clipped frame can expose either its exact layout extent or
// the difference of two rounded absolute edges after an editor restart.
// Only use this with an independently identical raster and unchanged tree.
export function remeasuredClip(node, seen) {
  const { absoluteBoundingBox:box, relativeTransform:m } = node
  const a = node.absoluteRenderBounds, b = seen?.absoluteRenderBounds
  if (node.type !== 'FRAME' || !box || !a || !b || node.visible !== true ||
      node.isMask !== false || node.clipsContent !== true || node.rotation !== 0 ||
      node.opacity !== 1 || !Number.isFinite(node.cornerRadius) || node.cornerRadius < 0 ||
      node.cornerRadius > Math.min(box.width, box.height)/2 || node.strokes?.length !== 0 ||
      node.effects?.length !== 0 || !node.fills?.some(f => f.type === 'SOLID' && f.visible && f.opacity === 1) ||
      m?.[0]?.[0] !== 1 || m[0][1] !== 0 || m?.[1]?.[0] !== 0 || m[1][1] !== 1 ||
      !equal(box, seen.absoluteBoundingBox) || (!equal(a, box) && !equal(b, box))) return false
  const measured = equal(a,box) ? b : a
  if (Object.keys(measured).length !== 4) return false
  return [['x','width'],['y','height']].every(([axis,size]) => {
    const start = box[axis], span = box[size], extent = measured[size]
    return start === measured[axis] && span === node[size] && span > 0 && extent > 0 &&
      Math.fround(extent) === extent && Math.fround(span) === span &&
      (extent === span || samePaintedEdge(start, start + extent, span, 1 / 64) ||
        // An outward-rounded clip can use the next representable endpoint
        // even if nearest rounding chose the lower value. Require exact
        // origin and an upper float whose predecessor lies below the edge.
        (extent > span && Math.fround(start + extent) === start + extent &&
          extent - span < Math.min(1 / 64, 2 * halfStep(start + extent, -1))))
  })
}

// Derive both origins from the layout tree. A paint rectangle can never
// supply its own translation, nor increase the precision budget.
// Project all four corners of a fixed local rectangle into the containing
// frame. Only a rigid transform with an independently known parent origin
// can explain a rounded world box. Require both axes and extents to match.
function rigidBox(child, parent) {
  const m = child.relativeTransform
  if (!Array.isArray(m) || m.length !== 2 ||
      !m.every(row => Array.isArray(row) && row.length === 3 && row.every(Number.isFinite))) return false
  const [[a,b,x],[c,d,y]] = m
  if (x !== child.x || y !== child.y || a !== d || b !== -c ||
      Math.abs(a*a + c*c - 1) > 2 ** -22 || !(child.width > 0 && child.height > 0)) return false
  const box = child.absoluteBoundingBox
  for (const [axis, size, u, v] of [['x','width',a,b],['y','height',c,d]]) {
    const w = u * child.width, h = v * child.height
    const left = parent.absoluteBoundingBox[axis] + child[axis] + Math.min(0,w) + Math.min(0,h)
    const extent = Math.abs(w) + Math.abs(h)
    if (box[axis] !== Math.fround(left) || box[size] !== Math.fround(extent)) return false
  }
  return true
}

function origins(node, seen, ancestor, axis) {
  const a = node.absoluteBoundingBox?.[axis]
  const b = seen.absoluteBoundingBox?.[axis]
  if (!ancestor || !Number.isFinite(a) || !Number.isFinite(b)) return
  for (const [child, parent] of [[node, ancestor.node], [seen, ancestor.seen]]) {
    if (!parent?.absoluteBoundingBox || !equal(parent.relativeTransform, [[1, 0, parent.x], [0, 1, parent.y]])) return
    if (equal(child.relativeTransform, [[1, 0, child.x], [0, 1, child.y]])) {
      if (child.absoluteBoundingBox[axis] !== Math.fround(parent.absoluteBoundingBox[axis] + child[axis])) return
    } else if (!rigidBox(child, parent)) return
  }
  return { a, b, step: Math.min(1 / 16, 2 ** (Math.floor(Math.log2(Math.max(Math.abs(a), Math.abs(b)))) - 23)) }
}

function measured(box, axis, size) {
  return box?.[size] > 0 && [box[axis], box[size], box[axis] + box[size]]
    .every(v => Number.isFinite(v) && Math.fround(v) === v)
}

function endpoints(rect, axis, size) {
  if (measured(rect, axis, size)) return [rect[axis] + rect[size]]
  // A width stored in single precision can lose the low bits of the
  // start coordinate. Require the reconstructed edge to reproduce the
  // recorded width exactly. Never round an arbitrary observed position.
  const start = rect[axis], span = rect[size]
  if (!(span > 0) || Math.fround(start) !== start || Math.fround(span) !== span) return []
  const sum = start + span
  // When the box crosses zero its width can be less precise than either
  // endpoint. Probe the center and both limits of the width's rounding
  // interval. Each witness must reproduce the exact observed width.
  return [sum, sum - halfStep(span, -1), sum + halfStep(span, 1)].map(Math.fround)
    .filter(v => Number.isFinite(v) && v > start && Math.fround(v - start) === span)
}

function sharedEdges(src, dst, axis, size, movement, limit) {
  return samePaintedEdge(src[axis], dst[axis], movement, limit) &&
    endpoints(src, axis, size).some(a => endpoints(dst, axis, size)
      .some(b => samePaintedEdge(a, b, movement, limit)))
}

// A common endpoint witness, independent of shape-specific paint math.
// The exact editable extent must fit BOTH measured endpoint intervals.
// Require at least one direct reconstruction, never infer a size from ink.
function anchoredSpan(node, seen, { a, b, step }, axis, size) {
  const src = node.absoluteRenderBounds, dst = seen.absoluteRenderBounds
  const span = node[size]
  return (node.type === 'ELLIPSE' || node.type === 'RECTANGLE' ||
      (node.type === 'VECTOR' && node.vectorPaths?.length)) &&
    node.visible === true && node.isMask === false && !node.rotation && node.effects?.length === 0 &&
    span > 0 && span === node.absoluteBoundingBox[size] && span === seen.absoluteBoundingBox[size] &&
    src?.[axis] === a && dst?.[axis] === b && Math.abs(src[size] - dst[size]) < step &&
    measured(src, axis, size) && measured(dst, axis, size) &&
    (a + src[size] === Math.fround(a + span) || b + dst[size] === Math.fround(b + span)) &&
    samePaintedEdge(a, a + src[size], span, step) && samePaintedEdge(b, b + dst[size], span, step)
}

// Use the independently verified origin at each parent, not an epsilon
// multiplied by depth. The uncertainty in the child displacement consists
// of the inherited displacement plus rounding at this addition on each tree.
export function corroboratedSpan(node, seen, ancestor, dx, dy) {
  if (!ancestor || (!dx && !dy) || node.opacity !== 1 || node.dashPattern?.length ||
      (node.arcData && (node.arcData.innerRadius !== 0 || node.arcData.startingAngle !== 0 ||
        node.arcData.endingAngle !== Math.fround(2 * Math.PI)))) return false
  const strokes = node.strokes
  if (!Array.isArray(strokes) || (strokes.length ?
    (node.strokeAlign !== 'INSIDE' || !strokes.every(s => s.visible === true && s.opacity === 1 && s.type === 'SOLID') ||
      !(node.strokeWeight > 0 && node.strokeWeight * 2 < Math.min(node.width,node.height))) : !node.fills?.length)) return false
  for (const [axis, size, delta] of [['x','width',dx],['y','height',dy]]) {
    const layout = origins(node, seen, ancestor, axis)
    if (!layout) return false
    const { a, b } = layout
    const inherited = ancestor.seen.absoluteBoundingBox[axis] - ancestor.node.absoluteBoundingBox[axis] - delta
    const residual = b - a - delta
    const uncertainty = Math.max(halfStep(a,1),halfStep(a,-1)) + Math.max(halfStep(b,1),halfStep(b,-1))
    if (Math.abs(residual - inherited) > uncertainty || Math.abs(residual) > 1 / 16 ||
        !localSpanFits(node,seen,layout,axis,size)) return false
    if (!delta && (a !== b || node.absoluteRenderBounds[axis] !== seen.absoluteRenderBounds[axis] ||
        node.absoluteRenderBounds[size] !== seen.absoluteRenderBounds[size])) return false
  }
  return true
}

function localSpanFits(node, seen, layout, axis, size) {
  // An unchanged orthogonal span can be reported verbatim, even if its
  // far endpoint is not representable on this grid.
  const a = node.absoluteRenderBounds, b = seen.absoluteRenderBounds
  if (a?.[axis] === layout.a && b?.[axis] === layout.b && a[size] === node[size] && b[size] === node[size] &&
      node[size] === node.absoluteBoundingBox[size] && node[size] === seen.absoluteBoundingBox[size]) return true
  return anchoredSpan(node,seen,layout,axis,size)
}

export function roundedChild(node, seen, ancestor, key, derived, axis, size, tolerance, delta) {
  const layout = origins(node, seen, ancestor, axis)
  if (!layout) return false
  const { a, b, step } = layout
  // One representable step at the proven layout position, never at the
  // possibly much larger effect bounds. Both edge intervals still must meet.
  const far = Math.max(Math.abs(a), Math.abs(b)) >= 8192
  const inkLimit = far ? Math.max(1 / 512, step) : step
  const src = node[key], dst = seen[key]
  const offset = (b - a) - delta
  // Every ancestor is checked in preorder. Rounding at several successive
  // parents can exceed one step at the leaf. Require the actual float32
  // sums on BOTH sides, including the last edge of the parent chain.
  const inherited = Math.abs(offset) <= 1 / 16 &&
    ancestor.node.absoluteBoundingBox[axis] !== ancestor.seen.absoluteBoundingBox[axis]
  if (key === 'absoluteBoundingBox') return src[size] === dst[size] &&
    ((derived && far) || Math.abs(offset) <= inkLimit || inherited)
  // Figma also reports an unpainted frame's layout box verbatim. Its
  // origin and extent are measured, but their sum need not be a float32.
  if ((node.type === 'FRAME' || node.rotation && rigidBox(node, ancestor.node) && rigidBox(seen, ancestor.seen)) &&
      src[axis] === a && dst[axis] === b &&
      src[size] === dst[size] && src[size] === node.absoluteBoundingBox[size] &&
      dst[size] === seen.absoluteBoundingBox[size]) return true
  // Preserve the established derived-fill proof. Other paint that is
  // consistent with the layout span must also pass an independent crop.
  if (derived && far && step <= 1 / 256 && Math.abs(offset) <= step &&
      node.strokes?.length === 0 && node.fills?.length &&
      anchoredSpan(node, seen, layout, axis, size)) return true
  if (derived && far) {
    const left = Math.fround(b + (src[axis] - a))
    const right = Math.fround(b + (src[axis] + src[size] - a))
    if (dst[axis] === left && (Math.abs(dst[size] - src[size]) <= tolerance || dst[size] === right - left)) return true
  }
  // First test page translation. Some renderers expand paint relative to
  // an already rounded child. Test that second coordinate system as a
  // whole, never mixing the left edge from one with the right of another.
  const span = Math.abs(dst[size] - src[size])
  if (span <= inkLimit && sharedEdges(src, dst, axis, size, delta, inkLimit)) return true
  // A translated label can straddle a power of two. The far endpoint
  // then has a coarser grid than the origin. Opposite rounding directions
  // can produce a width delta larger than one origin step. Prove EACH
  // endpoint by interval overlap, with the existing cap on paint movement.
  if (derived && far && key === 'absoluteRenderBounds' && offset === 0 &&
      node.type === 'TEXT' && !node.rotation && !node.effects?.length &&
      measured(src, axis, size) && measured(dst, axis, size)) {
    const end = Math.max(Math.abs(src[axis]+src[size]), Math.abs(dst[axis]+dst[size]))
    const endStep = 2 ** (Math.floor(Math.log2(end)) - 23)
    if (endStep > step && endStep <= 1/256 && span <= endStep &&
        sharedEdges(src, dst, axis, size, delta, endStep)) return true
  }
  // Promotion can also cross a grid boundary after the child origin has
  // rounded. Bound the extra step by the unchanged layout extent, never
  // by the observed paint. Both edges must agree on one child movement.
  if (!derived && far && key === 'absoluteRenderBounds' && (Math.abs(offset) <= step || inherited) &&
      (node.type === 'TEXT' || (node.type === 'VECTOR' && node.vectorPaths?.length)) &&
      node.rotation === 0 && node.effects?.length === 0 && node[size] > 0 &&
      node[size] === node.absoluteBoundingBox[size] && node[size] === seen.absoluteBoundingBox[size] &&
      measured(src, axis, size) && measured(dst, axis, size)) {
    const end = Math.max(Math.abs(a + node[size]), Math.abs(b + node[size]))
    const endStep = 2 ** (Math.floor(Math.log2(end)) - 23)
    if (endStep > step && endStep <= 1 / 256 && span <= endStep &&
        sharedEdges(src, dst, axis, size, b - a, endStep)) return true
  }
  if (key !== 'absoluteRenderBounds' || offset === 0 || span > step) return false
  // Opposite half-step errors can change the span by an entire step.
  // Both endpoint intervals must intersect, including midpoint parity.
  if ((Math.abs(offset) <= step || inherited) && sharedEdges(src, dst, axis, size, b - a, step)) return true
  if (!far || Math.abs(offset) > step || !measured(src, axis, size) || !measured(dst, axis, size)) return false

  // Preserve the previously verified stroke-expansion case. It has an
  // extra quantization stage and requires an independently pinned path.
  if (node.type === 'VECTOR' && node.strokeWeight > 0 && Number.isFinite(node.strokeWeight) &&
      Array.isArray(node.strokes) && node.strokes.some(paint => paint.visible !== false) && node.vectorPaths?.length &&
      !node.effects?.length) {
    const left = (dst[axis] - b) - (src[axis] - a)
    const span = dst[size] - src[size]
    if (Math.max(Math.abs(left), Math.abs(left + span), Math.abs(span)) < step) return true
  }
  return false
}

// A narrow residual after both mathematical proofs failed. Never enough
// on its own. One edge still needs overlapping intervals. The other must
// differ by less than a grid step, with one known origin-rounding event.
export function ambiguousPaint(node, seen, ancestor, axis, size, delta) {
  const layout = origins(node, seen, ancestor, axis)
  if (!layout || !delta) return false
  const { a, b, step } = layout
  const src = node.absoluteRenderBounds, dst = seen.absoluteRenderBounds
  const offset = (b - a) - delta
  if (!offset || Math.max(Math.abs(a), Math.abs(b)) < 8192 || step > 1 / 256 || Math.abs(offset) > step ||
      !measured(src, axis, size) || !measured(dst, axis, size)) return false
  const left = (dst[axis] - b) - (src[axis] - a)
  const span = dst[size] - src[size]
  if (Math.max(Math.abs(left), Math.abs(left + span), Math.abs(span)) >= step) return false
  return samePaintedEdge(src[axis], dst[axis], b - a, step) ||
    samePaintedEdge(src[axis] + src[size], dst[axis] + dst[size], b - a, step)
}
