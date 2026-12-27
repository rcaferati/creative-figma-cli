import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { pixelDiffRegions, sameRaster } from './pixel-diff.mjs'
import { referenceTrees } from './revision-evidence.mjs'
import { compareScope, roundedInk } from './verify-copy.mjs'
import { layoutProperties, fillColor, editValue } from './layout-plan.mjs'
import { translated, roundedChild } from './geometry.mjs'

function expectGeometry(wanted, seen, dx, dy, dw, newText, node, ancestor, dh = 0, outset = 0) {
  const shifted = (key, edge = 0) => translated(node[key], seen[key], dx - edge, dy - edge,
    ancestor && ((...args) => roundedChild(node, seen, ancestor, key, false, ...args)),
    dw + 2 * edge, 'unexpected-layer-change', dh + 2 * edge)
  if (wanted.absoluteBoundingBox) {
    wanted.absoluteBoundingBox = shifted('absoluteBoundingBox')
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
    wanted.absoluteRenderBounds = shifted('absoluteRenderBounds', outset)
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

function expectTarget(frame, wanted, seen, edits, hasChildren, ancestor) {
  const original = { ...wanted }
  const keys = new Set()
  for (const { property, before, value, frame: id } of edits) {
    check(id === frame.id && wanted.id !== id && !keys.has(property) &&
      [...layoutProperties, 'opacity', 'characters'].includes(property) && editValue(original, property) === before &&
      value !== before && editValue(seen, property) === value &&
      (['characters','name','fill'].includes(property) ? typeof value === 'string' : Number.isFinite(value)), 'edit-mismatch')
    keys.add(property)
    if (property === 'fill') wanted.fills[0].color = fillColor(value)
    else wanted[property] = value
    const related = property === 'cornerRadius' ? ['topLeftRadius','topRightRadius','bottomLeftRadius','bottomRightRadius']
      : property === 'strokeWeight' ? ['strokeTopWeight','strokeRightWeight','strokeBottomWeight','strokeLeftWeight'] : []
    for (const key of related) if (Object.hasOwn(wanted, key)) wanted[key] = value
  }
  if (wanted.type === 'FRAME') check(wanted.layoutMode === 'NONE', 'unsafe-target')
  else check(!hasChildren, 'unsafe-target')
  if (keys.has('width')) {
    check(!hasChildren && wanted.width > 0 && ['RECTANGLE', 'FRAME'].includes(wanted.type) &&
      wanted.layoutSizingHorizontal === 'FIXED' && wanted.boundVariables !== 'MIXED' &&
      !wanted.boundVariables?.width, 'unsafe-target')
  }
  if (keys.has('height')) {
    check(!hasChildren && wanted.height > 0 && ['RECTANGLE', 'FRAME'].includes(wanted.type) &&
      wanted.layoutSizingVertical === 'FIXED' && wanted.boundVariables !== 'MIXED' &&
      !wanted.boundVariables?.height, 'unsafe-target')
  }
  const dx = wanted.x - original.x
  const dy = wanted.y - original.y
  if (wanted.relativeTransform && (dx || dy)) {
    const [a, b] = wanted.relativeTransform
    wanted.relativeTransform = [[a[0], a[1], a[2] + dx], [b[0], b[1], b[2] + dy]]
  }
  if (keys.has('characters') || keys.has('fontSize')) {
    check(wanted.type === 'TEXT' && wanted.segments?.length === 1 && !keys.has('width'), 'unsafe-text')
    wanted.segments[0].characters = wanted.characters
    wanted.segments[0].end = wanted.characters.length
    check(Number.isFinite(seen.width) && seen.width > 0 && seen.width <= frame.width, 'invalid-text-width')
    if (keys.has('fontSize')) {
      if (Object.hasOwn(wanted.segments[0], 'fontSize')) wanted.segments[0].fontSize = wanted.fontSize
      check(Number.isFinite(seen.height) && seen.height > 0 && seen.height <= frame.height, 'target-exceeds-frame')
      wanted.height = seen.height
    }
    wanted.width = seen.width
  }
  const outset = keys.has('strokeWeight') ? (wanted.strokeWeight - original.strokeWeight) *
    ({ INSIDE:0, CENTER:0.5, OUTSIDE:1 })[wanted.strokeAlign] : 0
  expectGeometry(wanted, seen, dx, dy, wanted.width - original.width, keys.has('characters') || keys.has('fontSize'),
    original, ancestor, wanted.height - original.height, outset)
  return { dx, dy }
}

// Both samples have already passed verifyDrafts, including unique IDs and
// native preorder. Predict the whole post-edit tree from the original. A
// moved frame translates absolute bounds down the tree, never local values.
export function compareLayout(edits, before, after) {
  check(equal(before.scope.view, after.scope.view), 'context-changed')
  const siblings = compareScope(before.scope, after.scope, 'scope-changed')
  check(sameRaster(before.reference, after.reference), 'reference-render-changed')
  check(Array.isArray(edits) && edits.length, 'edit-mismatch')
  const pending = new Map()
  for (const edit of edits) {
    if (!pending.has(edit.node)) pending.set(edit.node, [])
    pending.get(edit.node).push(edit)
  }
  const expected = structuredClone(before.data)
  const targets = pending.size
  const regionsByFrame = new Map(), rounded = []
  let movedDescendants = 0
  for (const [i, frame] of expected.frames.entries()) {
    const moves = new Map(), ancestors = new Map()
    const parents = new Set(frame.layers.map(layer => layer.parentId))
    const regions = [], remeasured = []
    for (const [j, wanted] of frame.layers.entries()) {
      const seen = after.data.frames[i]?.layers[j]
      check(seen?.id === wanted.id, 'unexpected-layer-change')
      const node = before.data.frames[i].layers[j]
      const ancestor = ancestors.get(node.parentId)
      ancestors.set(node.id, { node, seen })
      const inherited = moves.get(wanted.parentId)
      const group = pending.get(wanted.id)
      if (group) {
        check(!inherited, 'unsafe-target')
        const move = expectTarget(frame, wanted, seen, group, parents.has(wanted.id), ancestor)
        moves.set(wanted.id, move)
        pending.delete(wanted.id)
        // A rename has no visual effect and must not open a pixel mask.
        if (group.some(edit => edit.property !== 'name')) {
          regions.push(region(frame, before.data.frames[i].layers[j], 'before'), region(frame, wanted, 'after'))
        }
      } else if (inherited) {
        expectGeometry(wanted, seen, inherited.dx, inherited.dy, 0, false, node, ancestor)
        moves.set(wanted.id, inherited)
        movedDescendants++
      } else if (roundedInk(node, seen, before.pngs[i], after.pngs[i])) {
        // The edit mask cannot provide evidence for a different layer.
        // Compare its entire paint extent outside the authorized pixels.
        remeasured.push([node, seen])
        wanted.absoluteRenderBounds = seen.absoluteRenderBounds
      }
    }
    for (const pair of remeasured) {
      const root = frame.layers[0].absoluteBoundingBox
      for (const { absoluteRenderBounds: ink } of pair) {
        check(!regions.some(r => Math.floor(ink.x - root.x) < Math.ceil(r.x + r.width) &&
          Math.floor(ink.y - root.y) < Math.ceil(r.y + r.height) &&
          Math.ceil(ink.x + ink.width - root.x) > Math.floor(r.x) &&
          Math.ceil(ink.y + ink.height - root.y) > Math.floor(r.y)), 'unexpected-layer-change')
      }
      rounded.push(pair[0].id)
    }
    if (regions.length || edits.some(e => e.frame === frame.id)) regionsByFrame.set(frame.id, regions)
  }
  check(!pending.size, 'edit-mismatch')
  check(equal(expected, after.data), 'unexpected-layer-change')
  const controls = [], comparisons = []
  for (const [i, frame] of expected.frames.entries()) {
    const regions = regionsByFrame.get(frame.id)
    if (!regions) {
      check(sameRaster(before.pngs[i], after.pngs[i]), 'control-render-changed')
      controls.push(frame.id)
      continue
    }
    if (!regions.length) {
      check(sameRaster(before.pngs[i], after.pngs[i]), 'unexpected-pixel-change')
      comparisons.push({ frame:frame.id, regions, pixels:{ changedPixels:0, outsidePixels:0 } })
      continue
    }
    const pixels = pixelDiffRegions(before.pngs[i], after.pngs[i], regions)
    check(!pixels.outsidePixels, 'unexpected-pixel-change')
    // A proven native edit can quantize to the same exported samples.
    // Keep requiring a visible signal for larger changes and new text.
    check(pixels.changedPixels > 0 || edits.filter(e => e.frame === frame.id).every(e =>
      (e.property === 'opacity' && Math.abs(e.value - e.before) <= 1 / 255) ||
      e.property === 'name' || (['x', 'y', 'width', 'height', 'cornerRadius', 'strokeWeight', 'fontSize'].includes(e.property) && Math.abs(e.value - e.before) <= 1 / 256)),
    'no-visible-change')
    comparisons.push({ frame: frame.id, regions, pixels })
  }
  return {
    changes: edits.map(({ frame, node, property, before, value: after }) => ({ frame, node, property, before, after })),
    comparisons, controls, movedDescendants, ...(rounded.length && { roundedControlInk: rounded }),
    unchangedDraftLayers: expected.frames.reduce((sum, f) => sum + f.layers.length, 0) - targets - movedDescendants,
    ...(siblings.length && { roundedSiblingInk:siblings }),
    additionalLayers: before.scope.additional.reduce((sum, a) => sum + a.layers.length, 0),
    referenceLayers: referenceTrees(before.scope.reference).reduce((sum, ref) => sum + ref.layers.length, 0),
    referenceUnchanged: true, viewUnchanged: true, orderUnchanged: true
  }
}
