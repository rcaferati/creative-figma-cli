import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { pixelDiffRegions } from './pixel-diff.mjs'
import { referenceTrees } from './revision-evidence.mjs'

// Figma rounds absolute edges to float32. Only axes affected by the
// operation get a tolerance, never local coordinates, transforms or styles.
function shifted(box, observed, dx, dy, dw) {
  const expected = { ...box }
  for (const [axis, size, delta, resize] of [['x', 'width', dx, dw], ['y', 'height', dy, 0]]) {
    if (!delta && !resize) continue
    const start = box[axis] + delta
    const extent = box[size] + resize
    const scale = Math.max(1, Math.abs(start), Math.abs(box[axis]), Math.abs(box[size]), Math.abs(extent))
    const tolerance = Math.min(1 / 1024, scale * 2 ** -21)
    check(Number.isFinite(observed?.[axis]) && Number.isFinite(observed[size]) &&
      Math.abs(observed[axis] - start) <= tolerance && Math.abs(observed[size] - extent) <= tolerance,
    'unexpected-layer-change')
    expected[axis] = observed[axis]
    expected[size] = observed[size]
  }
  return expected
}

function expectGeometry(wanted, seen, dx, dy, dw, newText) {
  if (wanted.absoluteBoundingBox) {
    wanted.absoluteBoundingBox = shifted(wanted.absoluteBoundingBox, seen.absoluteBoundingBox, dx, dy, dw)
  }
  if (newText) {
    const box = wanted.absoluteBoundingBox
    const ink = seen.absoluteRenderBounds
    check(box && ink && [ink.x, ink.y, ink.width, ink.height].every(Number.isFinite) &&
      ink.width >= 0 && ink.height >= 0 && ink.x >= box.x - 2 && ink.y >= box.y - 2 &&
      ink.x + ink.width <= box.x + box.width + 2 && ink.y + ink.height <= box.y + box.height + 2,
    'unexpected-ink-bounds')
    wanted.absoluteRenderBounds = ink
  } else if (wanted.absoluteRenderBounds) {
    wanted.absoluteRenderBounds = shifted(wanted.absoluteRenderBounds, seen.absoluteRenderBounds, dx, dy, dw)
  }
}

function region(frame, layer, phase) {
  const root = frame.layers[0].absoluteBoundingBox
  const box = layer.absoluteBoundingBox
  check(box && root && box.x >= root.x && box.y >= root.y &&
    box.x + box.width <= root.x + frame.width && box.y + box.height <= root.y + frame.height,
  'target-exceeds-frame')
  // Strokes and italic letters can extend past their layout box.
  const ink = layer.absoluteRenderBounds ?? box
  const left = Math.min(box.x, ink.x)
  const top = Math.min(box.y, ink.y)
  return { node: layer.id, phase, x: left - root.x - 2, y: top - root.y - 2,
    width: Math.max(box.x + box.width, ink.x + ink.width) - left + 4,
    height: Math.max(box.y + box.height, ink.y + ink.height) - top + 4 }
}

function expectTarget(frame, wanted, seen, edits, hasChildren) {
  const original = { ...wanted }
  const keys = new Set()
  for (const { property, before, value, frame: id } of edits) {
    check(id === frame.id && wanted.id !== id && !keys.has(property) &&
      ['x', 'y', 'width', 'opacity', 'characters'].includes(property) && original[property] === before &&
      value !== before && seen[property] === value &&
      (property === 'characters' ? typeof value === 'string' : Number.isFinite(value)), 'edit-mismatch')
    keys.add(property)
    wanted[property] = value
  }
  if (wanted.type === 'FRAME') check(wanted.layoutMode === 'NONE', 'unsafe-target')
  else check(!hasChildren, 'unsafe-target')
  if (keys.has('width')) {
    check(!hasChildren && wanted.width > 0 && ['RECTANGLE', 'FRAME'].includes(wanted.type) &&
      wanted.layoutSizingHorizontal === 'FIXED' && wanted.boundVariables !== 'MIXED' &&
      !wanted.boundVariables?.width, 'unsafe-target')
  }
  const dx = wanted.x - original.x
  const dy = wanted.y - original.y
  if (wanted.relativeTransform && (dx || dy)) {
    const [a, b] = wanted.relativeTransform
    wanted.relativeTransform = [[a[0], a[1], a[2] + dx], [b[0], b[1], b[2] + dy]]
  }
  if (keys.has('characters')) {
    check(wanted.type === 'TEXT' && wanted.segments?.length === 1 && !keys.has('width'), 'unsafe-text')
    wanted.segments[0].characters = wanted.characters
    wanted.segments[0].end = wanted.characters.length
    check(Number.isFinite(seen.width) && seen.width > 0 && seen.width <= frame.width, 'invalid-text-width')
    wanted.width = seen.width
  }
  expectGeometry(wanted, seen, dx, dy, wanted.width - original.width, keys.has('characters'))
  return { dx, dy }
}

// Both samples have already passed verifyDrafts, including unique IDs and
// native preorder. Predict the whole post-edit tree from the original. A
// moved frame translates absolute bounds down the tree, never local values.
export function compareLayout(edits, before, after) {
  check(equal(before.scope.view, after.scope.view), 'context-changed')
  check(equal(before.scope, after.scope), 'scope-changed')
  check(equal(before.reference, after.reference), 'reference-render-changed')
  check(Array.isArray(edits) && edits.length, 'edit-mismatch')
  const pending = new Map()
  for (const edit of edits) {
    if (!pending.has(edit.node)) pending.set(edit.node, [])
    pending.get(edit.node).push(edit)
  }
  const expected = structuredClone(before.data)
  const targets = pending.size
  const regionsByFrame = new Map()
  let movedDescendants = 0
  for (const [i, frame] of expected.frames.entries()) {
    const moves = new Map()
    const parents = new Set(frame.layers.map(layer => layer.parentId))
    const regions = []
    for (const [j, wanted] of frame.layers.entries()) {
      const seen = after.data.frames[i]?.layers[j]
      check(seen?.id === wanted.id, 'unexpected-layer-change')
      const inherited = moves.get(wanted.parentId)
      const group = pending.get(wanted.id)
      if (group) {
        check(!inherited, 'unsafe-target')
        const move = expectTarget(frame, wanted, seen, group, parents.has(wanted.id))
        moves.set(wanted.id, move)
        pending.delete(wanted.id)
        regions.push(region(frame, before.data.frames[i].layers[j], 'before'), region(frame, wanted, 'after'))
      } else if (inherited) {
        expectGeometry(wanted, seen, inherited.dx, inherited.dy, 0, false)
        moves.set(wanted.id, inherited)
        movedDescendants++
      }
    }
    if (regions.length) regionsByFrame.set(frame.id, regions)
  }
  check(!pending.size, 'edit-mismatch')
  check(equal(expected, after.data), 'unexpected-layer-change')
  const controls = [], comparisons = []
  for (const [i, frame] of expected.frames.entries()) {
    const regions = regionsByFrame.get(frame.id)
    if (!regions) {
      check(before.pngs[i].equals(after.pngs[i]), 'control-render-changed')
      controls.push(frame.id)
      continue
    }
    const pixels = pixelDiffRegions(before.pngs[i], after.pngs[i], regions)
    check(!pixels.outsidePixels, 'unexpected-pixel-change')
    check(pixels.changedPixels > 0, 'no-visible-change')
    comparisons.push({ frame: frame.id, regions, pixels })
  }
  return {
    changes: edits.map(({ frame, node, property, before, value: after }) => ({ frame, node, property, before, after })),
    comparisons, controls, movedDescendants,
    unchangedDraftLayers: expected.frames.reduce((sum, f) => sum + f.layers.length, 0) - targets - movedDescendants,
    additionalLayers: before.scope.additional.reduce((sum, a) => sum + a.layers.length, 0),
    referenceLayers: referenceTrees(before.scope.reference).reduce((sum, ref) => sum + ref.layers.length, 0),
    referenceUnchanged: true, viewUnchanged: true, orderUnchanged: true
  }
}
