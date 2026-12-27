import { check } from './commands.mjs'
import { digest } from './local.mjs'

export const layoutProperties = ['x', 'y', 'width', 'height', 'name', 'fill', 'fontSize', 'cornerRadius', 'strokeWeight']
export const fillColor = hex => Object.fromEntries(['r','g','b'].map((key,i) =>
  [key, Math.fround(parseInt(hex.slice(i * 2 + 1, i * 2 + 3), 16) / 255)]))

// The full paint, style, variables and other properties remain in the
// dependency hash. Only the color of a single plain solid is assignable.
export function editValue(layer, property) {
  if (property !== 'fill') return layer[property]
  const paint = layer.fills?.[0]
  if (!Array.isArray(layer.fills) || layer.fills.length !== 1 || paint?.type !== 'SOLID' ||
      !['r','g','b'].every(k => Number.isFinite(paint.color?.[k]) && paint.color[k] >= 0 && paint.color[k] <= 1)) return undefined
  return '#' + ['r','g','b'].map(k => Math.round(255 * paint.color[k]).toString(16).padStart(2, '0')).join('')
}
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
  if (property === 'name') {
    check(typeof target.name === 'string' && !target.autoRename, 'unsafe-target')
  } else if (property === 'fill') {
    check(editValue(target, property) && !target.fillStyleId && !target.boundVariables?.fills &&
      !target.fills[0].boundVariables?.color && target.fills[0].visible !== false &&
      target.fills[0].opacity !== 0 && target.type !== 'TEXT', 'unsafe-target')
  } else if (property === 'fontSize') {
    check(target.type === 'TEXT' && Number.isFinite(target.fontSize) && !target.textStyleId &&
      !target.hasMissingFont && target.fontName?.family && target.fontName.style && !target.autoRename &&
      target.segments?.length === 1 && !target.segments[0].textStyleId &&
      target.textAutoResize === 'WIDTH_AND_HEIGHT' && target.textAlignHorizontal === 'LEFT' &&
      !/[\r\n\u2028\u2029]/.test(target.characters), 'unsafe-text')
  } else if (property === 'cornerRadius' || property === 'strokeWeight') {
    const keys = property === 'cornerRadius' ? ['topLeftRadius','topRightRadius','bottomLeftRadius','bottomRightRadius']
      : ['strokeTopWeight','strokeRightWeight','strokeBottomWeight','strokeLeftWeight']
    check(['FRAME','RECTANGLE'].includes(target.type) && Number.isFinite(target[property]) &&
      keys.every(k => !target.boundVariables?.[k] && (target[k] === undefined || target[k] === target[property])) &&
      (property !== 'strokeWeight' || (target.strokes?.length && !target.strokeStyleId &&
        ['INSIDE','CENTER','OUTSIDE'].includes(target.strokeAlign) && !target.effects?.length)), 'unsafe-target')
  }
  if (property === 'width' || property === 'height') {
    check((target.type === 'RECTANGLE' || target.type === 'FRAME') &&
      (property === 'height' ? target.layoutSizingVertical : target.layoutSizingHorizontal) === 'FIXED', 'unsafe-width')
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
  for (const property of layoutProperties) {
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
    check(layoutProperties.includes(property) || property === 'characters' || property === 'opacity', 'unsupported-edit')
    if (!targets.has(node)) targets.set(node, { values: {} })
    const target = targets.get(node)
    check(!Object.hasOwn(target.values, property), 'duplicate-edit')
    if (!layoutProperties.includes(property)) {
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
    const before = editValue(layer, property)
    let value = input.value
    if (property === 'name') {
      check(typeof value === 'string' && value.trim() && value.length <= 256 &&
        !/[\x00-\x1f\x7f\u2028\u2029]/.test(value), 'invalid-edit-value')
    } else if (property === 'fill') {
      check(typeof value === 'string' && /^#[a-f0-9]{6}$/i.test(value), 'invalid-edit-value')
      value = value.toLowerCase()
    } else {
      const positive = ['width','height','fontSize','strokeWeight'].includes(property)
      check(Number.isFinite(value) && value >= (positive ? Math.fround(0.01) : 0) &&
        value <= (property === 'fontSize' ? 1000 : property === 'strokeWeight' ? 100 : 1e6), 'invalid-edit-value')
      value = Math.fround(value) || 0
    }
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
    if (!path) continue
    const final = { ...path[0], ...values }
    if ('cornerRadius' in values) check(values.cornerRadius <= Math.min(final.width, final.height) / 2, 'invalid-edit-value')
    withinBounds(path, final)
  }
  return result
}
