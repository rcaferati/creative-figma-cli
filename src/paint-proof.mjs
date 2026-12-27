import { matchingCrops } from './pixel-diff.mjs'

function flat(node) {
  return node.visible === true && node.opacity === 1 && !node.isMask && !node.effects?.length &&
    !node.rotation && node.relativeTransform?.[0]?.[0] === 1 && node.relativeTransform[1]?.[1] === 1 &&
    node.relativeTransform[0][1] === 0 && node.relativeTransform[1][0] === 0
}

function origin(frame) {
  const root = frame.layers[0]
  const box = root.absoluteBoundingBox
  if (root.type !== 'FRAME' || !flat(root) || !box || box.x !== root.x || box.y !== root.y ||
      box.width !== root.width || box.height !== root.height ||
      ![box.x,box.y,box.width,box.height].every(Number.isSafeInteger)) return
  return box
}

// Compare the union of layout and ink on both sides, including a two
// pixel halo. The location comes from the tree, never from pixel search.
export function verifyPaintCrops(before, after, pairs, { dx, dy }, details = {}) {
  const a = origin(before), b = origin(after)
  if (!a || !b || ![dx,dy].every(Number.isSafeInteger) || (!dx && !dy)) return false
  const regions = []
  for (const { node, seen, provenSpan } of pairs) {
    if (!flat(node) || !flat(seen) || node.hasMissingFont ||
        (node.type === 'VECTOR' && !node.vectorPaths?.length)) return false
    const boxes = [node.absoluteBoundingBox, node.absoluteRenderBounds,
      seen.absoluteBoundingBox, seen.absoluteRenderBounds]
    if (!boxes.every(box => box && box.width > 0 && box.height > 0)) return false
    function edges(axis, size, delta) {
      const starts = boxes.map((box, i) => box[axis] - (i < 2 ? 0 : delta))
      return [Math.floor(Math.min(...starts)) - 2,
        Math.ceil(Math.max(...starts.map((v, i) => v + boxes[i][size]))) + 2]
    }
    const [x, right] = edges('x','width',dx)
    const [y, bottom] = edges('y','height',dy)
    regions.push({ x: x - a.x, y: y - a.y, u: x + dx - b.x, v: y + dy - b.y,
      width: right - x, height: bottom - y, provenSpan:provenSpan === true })
  }
  return matchingCrops({ ...a, png: before.png }, { ...b, png: after.png }, regions, details)
}
