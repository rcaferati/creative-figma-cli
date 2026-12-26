import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { pixelDiff } from './pixel-diff.mjs'

// Translating a Figma frame can round both edges of an absolute box to
// float32. Keep the unchanged axis exact, including when the copy is at the
// same coordinates on a different page. Never relax local sizes or styles.
function translated(box, seen, dx, dy, childAxis) {
  const expected = { ...box }
  for (const [axis, size, delta] of [['x', 'width', dx], ['y', 'height', dy]]) {
    if (!delta) continue
    const start = box[axis] + delta
    const scale = Math.max(1, Math.abs(start), Math.abs(box[axis]), Math.abs(box[size]))
    const tolerance = Math.min(1 / 1024, scale * 2 ** -21)
    check(Number.isFinite(seen?.[axis]) && Number.isFinite(seen[size]) &&
      ((Math.abs(seen[axis] - start) <= tolerance && Math.abs(seen[size] - box[size]) <= tolerance) ||
        childAxis?.(axis, size, tolerance)),
    'copy-bounds-mismatch')
    expected[axis] = seen[axis]
    expected[size] = seen[size]
  }
  return expected
}

// At 8192 px a float32 step reaches 1/1024 px. Nested translations can round
// more than once. For a derived child only, reconstruct each absolute origin
// from its own parent. Never infer a new translation from the disputed ink.
function roundedChild(node, seen, from, to, key, axis, size, tolerance) {
  const a = node.absoluteBoundingBox?.[axis]
  const b = seen.absoluteBoundingBox?.[axis]
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.max(Math.abs(a), Math.abs(b)) < 8192) return false
  for (const [child, parent] of [[node, from], [seen, to]]) {
    if (!parent?.absoluteBoundingBox || !equal(child.relativeTransform, [[1, 0, child.x], [0, 1, child.y]]) ||
        !equal(parent.relativeTransform, [[1, 0, parent.x], [0, 1, parent.y]]) ||
        child.absoluteBoundingBox[axis] !== Math.fround(parent.absoluteBoundingBox[axis] + child[axis])) return false
  }
  const src = node[key], dst = seen[key]
  if (key === 'absoluteBoundingBox') return src[size] === dst[size]
  const left = Math.fround(b + (src[axis] - a))
  const right = Math.fround(b + (src[axis] + src[size] - a))
  return dst[axis] === left && (Math.abs(dst[size] - src[size]) <= tolerance || dst[size] === right - left)
}

// Promotion always requires a complete frame at the approved page position.
export function verifyCopy(source, copy, { x, y }) {
  check(source.layers[0]?.type === 'FRAME', 'copy-parent-mismatch')
  return verifyCopiedTree(source, copy, { x, y, parent: null })
}

// Figma can recompute the ink rectangle of a cloned path. Only a rendered
// promotion with identical PNG bytes may account for this. The ordinary
// structural proof still compares paths, transforms, bounds and all styles.
function roundedInk(node, seen) {
  const a = node.absoluteRenderBounds
  const b = seen?.absoluteRenderBounds
  if (!a || !b || equal(a, b) || node.type !== 'VECTOR' || seen.type !== 'VECTOR' ||
    !Array.isArray(node.vectorPaths) || !node.vectorPaths.length || !equal(node.vectorPaths, seen.vectorPaths)) return false
  for (const box of [a, b]) {
    if (Object.keys(box).length !== 4 || !(box.width > 0 && box.height > 0)) return false
    for (const key of ['x', 'y', 'width', 'height']) {
      if (!Number.isFinite(box[key]) || Math.fround(box[key]) !== box[key]) return false
    }
  }
  for (const [origin, length] of [['x', 'width'], ['y', 'height']]) {
    const end = a[origin] + a[length]
    const scale = Math.max(1, Math.abs(a[origin]), a[length], Math.abs(end))
    const epsilon = Math.min(1 / 8192, scale * 2 ** -23)
    if (Math.abs(a[origin] - b[origin]) > epsilon || Math.abs(a[length] - b[length]) > epsilon ||
      Math.abs(end - (b[origin] + b[length])) > epsilon) return false
  }
  return true
}

export function verifyRenderedCopy(source, copy, pick, beforePNG, afterPNG) {
  const rounded = []
  const original = source.layers[0]
  let compared = copy
  if (original && original.x === pick.x && original.y === pick.y &&
    source.layers.length === copy.layers.length && beforePNG.equals(afterPNG)) {
    const layers = copy.layers.map((seen, index) => {
      const node = source.layers[index]
      if (!roundedInk(node, seen)) return seen
      rounded.push(node.id)
      return { ...seen, absoluteRenderBounds: node.absoluteRenderBounds }
    })
    compared = { ...copy, layers }
  }
  const mapping = verifyCopy(source, compared, pick)
  const pixels = pixelDiff(beforePNG, afterPNG, { x: 0, y: 0, width: source.width, height: source.height })
  check(pixels.changedPixels === 0, 'copy-pixels-mismatch')
  return { mapping, rounded, pixels }
}

// Match in native preorder, never by layer name. Only remap structural
// references. Component identities, strings that look like IDs, styles,
// variable bindings and copy stay literal. With different parents, absolute
// bounds and the root's parent-relative transform have different offsets.
export function verifyCopiedTree(source, copy, { x, y, parent, world }) {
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
    const ancestor = world && parents.get(node.parentId)
    for (const key of ['absoluteBoundingBox', 'absoluteRenderBounds']) {
      if (node[key]) expected[key] = translated(node[key], seen[key], world?.dx ?? dx, world?.dy ?? dy,
        ancestor && ((...args) => roundedChild(node, seen, ancestor.node, ancestor.seen, key, ...args)))
    }
    if (world) parents.set(node.id, { node, seen })
    if (node.type === 'INSTANCE') {
      expected.overrides = node.overrides.map(override => {
        check(ids.has(override.id), 'copy-override-unmapped')
        return { ...override, id: ids.get(override.id) }
      })
    }
    return expected
  })
  check(equal({ ...source, id: copy.id, layers }, copy), 'copy-layer-mismatch')
  return Array.from(ids, ([source, copy]) => ({ source, copy }))
}
