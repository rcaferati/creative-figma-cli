import { check } from './commands.mjs'
import { digest } from './local.mjs'

const geometry = ['x', 'y', 'width']
const leaves = ['TEXT', 'RECTANGLE', 'ELLIPSE', 'POLYGON', 'STAR', 'VECTOR']
const fields = ['frame', 'node', 'property', 'value']

function translationOnly(matrix) {
  return matrix === undefined || (matrix?.[0]?.[0] === 1 && matrix[0][1] === 0 &&
    matrix[1]?.[0] === 0 && matrix[1][1] === 1)
}

// Walk only the owning branch. Moving a static frame translates its existing
// subtree rigidly. Resizing a container with children could reflow them.
function geometryPath(frame, index, node, property) {
  check(frame !== node, 'frame-root')
  const path = []
  for (let layer = index.get(node); layer; layer = index.get(layer.parentId)) {
    check(path.length < index.size, 'wrong-frame')
    check(!layer.locked, 'locked-target')
    check(layer.visible !== false && !layer.isMask && !layer.rotation && layer.opacity !== 0 &&
      translationOnly(layer.relativeTransform), 'unsafe-target')
    if (path.length || layer.type === 'FRAME') {
      check(layer.type === 'FRAME' && layer.layoutMode === 'NONE', 'unsafe-parent')
    }
    path.push(layer)
  }
  check(path.at(-1)?.id === frame, 'wrong-frame')
  const target = path[0]
  check(leaves.includes(target.type) || target.type === 'FRAME', 'unsafe-target')
  check(target.boundVariables !== 'MIXED' && !target.boundVariables?.[property], 'unsafe-target')
  check(target.type !== 'TEXT' || (target.fontName !== 'MIXED' && target.fontSize !== 'MIXED'), 'unsafe-text')
  if (property === 'width') {
    check((target.type === 'RECTANGLE' || target.type === 'FRAME') &&
      target.layoutSizingHorizontal === 'FIXED', 'unsafe-width')
    if (target.type === 'FRAME') {
      for (const child of index.values()) check(child.parentId !== node, 'unsafe-width')
    }
  }
  check([target.x, target.y, target.width, target.height].every(Number.isFinite) &&
    target.width > 0 && target.height > 0, 'unsafe-target')
  withinBounds(path, target)
  return path
}

function withinBounds(path, { x, y, width, height }) {
  const target = path[0]
  const box = target.absoluteBoundingBox
  check(box && box.width > 0 && box.height > 0, 'target-exceeds-frame')
  const left = box.x + (x - target.x)
  const top = box.y + (y - target.y)
  for (const ancestor of path.slice(1)) {
    const bounds = ancestor.absoluteBoundingBox
    check(bounds && left >= bounds.x && top >= bounds.y &&
      left + width <= bounds.x + bounds.width && top + height <= bounds.y + bounds.height,
    'target-exceeds-frame')
  }
}

export function layoutEligibility(frame, index, layer) {
  const editable = [], blocked = {}
  for (const property of geometry) {
    try {
      geometryPath(frame, index, layer.id, property)
      editable.push(property)
    } catch (error) {
      blocked[property] = error.message
    }
  }
  return { editable, blocked }
}

export function describeLayout(base, edits, describeSingle) {
  check(Array.isArray(edits) && edits.length > 0 && edits.length <= 64, 'invalid-edits')
  const indexes = new Map()
  const targets = new Map()
  const result = []
  for (const input of edits) {
    check(input && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype &&
      Object.keys(input).length === fields.length && fields.every(key => Object.hasOwn(input, key)) &&
      typeof input.frame === 'string' && typeof input.node === 'string', 'invalid-edit')
    const { frame, node, property } = input
    check(geometry.includes(property) || property === 'characters' || property === 'opacity', 'unsupported-edit')
    if (!targets.has(node)) targets.set(node, { values: {} })
    const target = targets.get(node)
    check(!Object.hasOwn(target.values, property), 'duplicate-edit')
    if (!geometry.includes(property)) {
      const edit = describeSingle(base, input)
      const layer = base.data.frames.find(f => f.id === frame).layers.find(n => n.id === node)
      check(layer.boundVariables !== 'MIXED', 'unsafe-target')
      target.values[property] = edit.value
      result.push(edit)
      continue
    }
    if (!indexes.has(frame)) {
      const layers = base.data.frames.find(f => f.id === frame)?.layers
      check(layers, 'wrong-frame')
      indexes.set(frame, new Map(layers.map(layer => [layer.id, layer])))
    }
    const path = geometryPath(frame, indexes.get(frame), node, property)
    const layer = path[0]
    const before = layer[property]
    check(Number.isFinite(input.value) && input.value >= (property === 'width' ? Math.fround(0.01) : 0) &&
      input.value <= 1e6, 'invalid-edit-value')
    const value = Math.fround(input.value) || 0
    check(value !== before, 'unchanged-value')
    target.path = path
    target.values[property] = value
    result.push({ frame, node, name: layer.name, type: layer.type, property, before, value,
      path: path.map(n => n.id), dependencies: digest(JSON.stringify(path)) })
  }

  // Validate the intended final geometry together, independent of list order.
  // A child may not also be targeted when its owning frame is moving.
  for (const edit of result) {
    check(!edit.path.slice(1).some(id => targets.has(id)), 'overlapping-targets')
  }
  for (const { path, values } of targets.values()) {
    if (path) withinBounds(path, { ...path[0], ...values })
  }
  return result
}
