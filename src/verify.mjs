import { crc32 } from 'node:zlib'
import { isDeepStrictEqual as equal } from 'node:util'

// This module consumes wire data only. It never invokes the observer or trusts
// its counts, target, media type or reported dimensions without checking them.
function check(ok, message) {
  if (!ok) throw new Error(message)
}

const record = item => item !== null && typeof item === 'object' && Object.getPrototypeOf(item) === Object.prototype
const id = value => typeof value === 'string' && value.length <= 512 && /^I?\d+:\d+(;\d+:\d+)*$/.test(value)
const list = items => Array.isArray(items) && items.length <= 10000

function shape(item, fields) {
  check(record(item) && Object.keys(item).length === fields.length && fields.every(key => Object.hasOwn(item, key)),
    'Unexpected read fields')
}

function unique(ids, item) {
  check(record(item) && id(item.id) && !ids.has(item.id), 'Invalid or duplicate node ID')
  ids.add(item.id)
}

function scene(item) {
  check(typeof item.name === 'string' && typeof item.type === 'string' && /^[A-Z][A-Z_0-9]*$/.test(item.type) &&
    !['PAGE', 'DOCUMENT'].includes(item.type), 'Invalid scene node')
}

function index(result) {
  shape(result, ['kind', 'pageId', 'pages', 'children'])
  check(list(result.pages), 'Invalid index size')
  const ids = new Set()
  for (const page of result.pages) {
    shape(page, ['id', 'name'])
    unique(ids, page)
    check(typeof page.name === 'string', 'Invalid page name')
  }
  check(ids.has(result.pageId), 'Missing current page')
  children(result.children, ids)
}

function children(nodes, ids) {
  check(list(nodes), 'Invalid children list')
  for (const child of nodes) {
    shape(child, ['id', 'name', 'type'])
    unique(ids, child)
    scene(child)
  }
}

function sources(request, result, native) {
  shape(request, native ? ['kind', 'targets', 'native'] : ['kind', 'targets'])
  shape(result, ['kind', 'sources'])
  const { targets } = request
  check(Array.isArray(targets) && targets.length > 0 && targets.length <= 16 &&
    new Set(targets).size === targets.length && Array.from(targets).every(id) &&
    Array.isArray(result.sources) && result.sources.length === targets.length,
  'Invalid source targets')

  // A pin can contain another selected subtree. All views of a layer must
  // agree on its identity, sibling position, properties and exact child count.
  const nodes = new Map()
  const positions = new Map()
  const contents = new Map()
  function place(node, parentId, index) {
    const item = { type: node.type, name: node.name, parentId, index }
    const position = parentId + '/' + index
    check((!nodes.has(node.id) || equal(nodes.get(node.id), item)) &&
      (!positions.has(position) || positions.get(position) === node.id), 'Conflicting source position')
    nodes.set(node.id, item)
    positions.set(position, node.id)
  }
  let count = 0
  for (const [i, source] of result.sources.entries()) {
    shape(source, ['target', 'path', 'layers'])
    const { target, path, layers } = source
    check(target === targets[i] && Array.isArray(path) && path.length >= 2 &&
      path.length <= 128 && path.at(-1)?.id === target, 'Invalid source path or target')
    const ids = new Set()
    let parent = null
    for (const step of path) {
      shape(step, native && step?.locked === true ? ['id', 'type', 'name', 'index', 'locked']
        : ['id', 'type', 'name', 'index'])
      unique(ids, step)
      check(Number.isSafeInteger(step.index) && step.index >= 0 && parent?.type !== 'TEXT',
        'Invalid source ancestry')
      if (parent) scene(step)
      else check(step.type === 'PAGE' && /^\d+:\d+$/.test(step.id) &&
        typeof step.name === 'string', 'Invalid source page')
      place(step, parent?.id ?? null, step.index)
      parent = step
    }
    check(Array.isArray(layers) && count + layers.length <= 10000, 'Source layer limit exceeded')
    count += layers.length
    tree(layers, target, native)
    const childCounts = new Map()
    for (const layer of layers) {
      const parentId = layer.parentId ?? path.at(-2).id
      const index = layer.parentId === null ? path.at(-1).index : childCounts.get(parentId)
      place(layer, parentId, index)
      childCounts.set(layer.id, 0)
      if (layer.parentId !== null) childCounts.set(parentId, index + 1)
    }
    for (const layer of layers) {
      const item = { ...layer, parentId: nodes.get(layer.id).parentId, children: childCounts.get(layer.id) }
      check(!contents.has(layer.id) || equal(contents.get(layer.id), item), 'Conflicting source content')
      contents.set(layer.id, item)
    }
  }
  for (const { parentId, index } of nodes.values()) {
    check(nodes.get(parentId)?.type !== 'TEXT' &&
      (!contents.has(parentId) || index < contents.get(parentId).children), 'Invalid source descendant')
  }
  if (native) componentTargets(contents, nodes)
}

const fields = new Set((
  'id parentId type name visible locked x y width height relativeTransform absoluteBoundingBox absoluteRenderBounds ' +
  'rotation opacity blendMode fills strokes strokeWeight strokeAlign strokeCap strokeJoin dashPattern ' +
  'strokeTopWeight strokeRightWeight strokeBottomWeight strokeLeftWeight effects cornerRadius ' +
  'topLeftRadius topRightRadius bottomRightRadius bottomLeftRadius cornerSmoothing clipsContent ' +
  'layoutMode layoutWrap layoutPositioning layoutSizingHorizontal layoutSizingVertical layoutGrow ' +
  'layoutAlign itemSpacing paddingTop paddingRight paddingBottom paddingLeft primaryAxisAlignItems ' +
  'counterAxisAlignItems constraints textAlignHorizontal textAlignVertical textAutoResize paragraphSpacing ' +
  'vectorPaths arcData pointCount innerRadius characters textTruncation maxLines paragraphIndent ' +
  'textCase textDecoration fontName fontSize fontWeight letterSpacing lineHeight hasMissingFont ' +
  'boundVariables maskType isMask exportSettings fillStyleId strokeStyleId textStyleId effectStyleId ' +
  'explicitVariableModes componentProperties overrides segments'
).split(' '))

// Diagnostics may name a known top-level field, never document-defined keys.
export function isLayerField(key) {
  return fields.has(key) || key === 'mainComponentId' || key === 'autoRename'
}

function property(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return
  check(depth < 32 && (Array.isArray(value) || record(value)), 'Invalid layer property')
  for (const nested of Object.values(value)) property(nested, depth + 1)
}

function componentTargets(contents, nodes) {
  for (const { mainComponentId } of contents.values()) {
    check(!nodes.has(mainComponentId) || nodes.get(mainComponentId).type === 'COMPONENT',
      'Invalid source component target')
  }
}

function tree(layers, target, native) {
  check(list(layers) && layers.length && layers[0]?.id === target && layers[0].parentId === null, 'Invalid root layer')
  const ids = new Set()
  const path = []
  for (const layer of layers) {
    unique(ids, layer)
    scene(layer)
    if (path.length) {
      // Preorder cannot revisit a branch once a sibling starts.
      while (path.length && path.at(-1) !== layer.parentId) path.pop()
      check(path.length, 'Invalid layer parent or order')
    }
    path.push(layer.id)
    for (const key of Object.keys(layer)) {
      check(fields.has(key) ||
        (native && layer.type === 'INSTANCE' && key === 'mainComponentId') ||
        (native && layer.type === 'TEXT' && key === 'autoRename' && layer.autoRename === true), 'Unexpected layer field')
      property(layer[key])
    }
    if (native && layer.type === 'INSTANCE') {
      const link = layer.mainComponentId
      check(link === null || (id(link) && /^\d+:\d+$/.test(link)), 'Invalid source component link')
      check(Array.isArray(layer.overrides) && layer.overrides.every(item =>
        record(item) && id(item.id) && Array.isArray(item.overriddenFields) &&
        item.overriddenFields.every(field => typeof field === 'string')), 'Invalid source overrides')
    } else if (native) check(!Object.hasOwn(layer, 'overrides'), 'Unexpected source overrides')
    for (const key of ['width', 'height', 'x', 'y']) {
      if (Object.hasOwn(layer, key)) check(Number.isFinite(layer[key]), 'Invalid layer geometry')
    }
    check(!(layer.width < 0 || layer.height < 0), 'Invalid layer size')
    if (layer.type === 'TEXT') {
      check(typeof layer.characters === 'string', 'Invalid text layer')
      if (Object.hasOwn(layer, 'segments')) check(Array.isArray(layer.segments), 'Invalid text segments')
    } else {
      check(!Object.hasOwn(layer, 'characters') && !Object.hasOwn(layer, 'segments'), 'Unexpected text')
    }
  }
}

// Check the complete PNG envelope without inflating untrusted pixel data.
// This does not establish that the pixels depict the requested design.
function image(encoded, root) {
  const limit = 12 * 1024 * 1024
  check(typeof encoded === 'string' && encoded.length <= 4 * limit / 3, 'Invalid PNG size')
  const bytes = Buffer.from(encoded, 'base64')
  check(bytes.toString('base64') === encoded && bytes.length >= 33 &&
    bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' &&
    bytes.readUInt32BE(8) === 13 && bytes.toString('latin1', 12, 16) === 'IHDR', 'Invalid PNG header')
  check(root.width > 0 && root.height > 0 && bytes.readUInt32BE(16) === Math.ceil(root.width) &&
    bytes.readUInt32BE(20) === Math.ceil(root.height), 'PNG dimensions do not match target')
  const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
  check(depths[bytes[25]]?.includes(bytes[24]) && !bytes[26] && !bytes[27] && bytes[28] <= 1, 'Invalid PNG format')
  let imageSize = 0
  let previous
  let palette = false
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(pos)
    const type = bytes.toString('latin1', pos + 4, pos + 8)
    const end = pos + 12 + size
    check(end <= bytes.length && /^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(type) &&
      crc32(bytes.subarray(pos + 4, end - 4)) === bytes.readUInt32BE(end - 4), 'Corrupt PNG chunk')
    if (type === 'IHDR') {
      check(pos === 8, 'Duplicate PNG header')
    } else if (type === 'PLTE') {
      check(!palette && !imageSize && size > 0 && size <= 768 && size % 3 === 0, 'Invalid PNG palette')
      palette = true
    } else if (type === 'IDAT') {
      check((!imageSize || previous === 'IDAT') && (bytes[25] !== 3 || palette), 'Invalid PNG image data order')
      imageSize += size
    } else if (type === 'IEND') {
      check(imageSize && !size && end === bytes.length, 'Invalid PNG ending')
      return bytes
    } else {
      check(/^[a-z]/.test(type), 'Unknown critical PNG chunk')
    }
    previous = type
    pos = end
  }
  throw new Error('Incomplete PNG')
}

export function verify(request, result) {
  check(record(request) && record(result) && request.kind === result.kind, 'Wrong read kind')
  const { kind, target } = request
  const native = Object.hasOwn(request, 'native')
  if (native) check(request.native === true && (kind === 'sources' || kind === 'render'), 'Invalid native scope')
  if (kind === 'index') {
    shape(request, ['kind'])
    index(result)
  } else if (kind === 'sources') {
    sources(request, result, native)
  } else if (kind === 'children') {
    shape(request, ['kind', 'target'])
    shape(result, ['kind', 'target', 'children'])
    check(id(target) && /^\d+:\d+$/.test(target) && target === result.target, 'Wrong page target')
    children(result.children, new Set([target]))
  } else {
    shape(request, native ? ['kind', 'target', 'native'] : ['kind', 'target'])
    check(id(target) && target === result.target, 'Wrong read target')
    if (kind === 'text') {
      shape(result, ['kind', 'target', 'texts'])
      check(list(result.texts), 'Invalid text list')
      const ids = new Set()
      for (const item of result.texts) {
        shape(item, ['id', 'characters'])
        unique(ids, item)
        check(typeof item.characters === 'string', 'Invalid text content')
      }
    } else {
      check(kind === 'layers' || kind === 'render', 'Unknown read kind')
      shape(result, kind === 'render' ? ['kind', 'target', 'layers', 'png'] : ['kind', 'target', 'layers'])
      tree(result.layers, target, native)
      if (native) {
        const nodes = new Map(result.layers.map(n => [n.id, n]))
        componentTargets(nodes, nodes)
      }
      if (kind === 'render') {
        const { png, ...data } = result
        return { data, png: image(png, result.layers[0]) }
      }
    }
  }
  return { data: result }
}
