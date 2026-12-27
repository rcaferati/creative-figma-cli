import { limits, jsonSize } from './evidence-limits.mjs'
import { verify } from './verify.mjs'

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function fields(value, names) {
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)),
    'Unexpected draft fields')
}

const directId = id => typeof id === 'string' && id.length <= 512 && /^\d+:\d+$/.test(id)
const nodeId = id => typeof id === 'string' && id.length <= 512 && /^I?\d+:\d+(;\d+:\d+)*$/.test(id)

// This checker uses the request supplied by the host. Frames and PNGs follow
// that order. The page stacking order is a separate observation to compare
// with the intended effect of the operation.
export function verifyDrafts(request, result, { destination = false } = {}) {
  fields(request, ['pageId', 'frameIds'])
  fields(result, ['pageId', 'pageName', 'order', 'frames'])
  const { pageId, frameIds } = request
  check(directId(pageId) && result.pageId === pageId && typeof result.pageName === 'string' &&
    Array.isArray(frameIds) && frameIds.length > 0 && frameIds.length <= (destination ? limits.frames : 8) && frameIds.every(directId),
    'Invalid draft scope')
  const wanted = new Set(frameIds)
  check(wanted.size === frameIds.length && !wanted.has(pageId) &&
    Array.isArray(result.frames) && result.frames.length === wanted.size &&
    Array.isArray(result.order) && result.order.length === wanted.size &&
    new Set(result.order).size === wanted.size && result.order.every(id => wanted.has(id)),
    'Invalid draft membership or order')
  const types = new Map()
  const links = new Set()
  const pngs = []
  const frames = result.frames.map((frame, index) => {
    fields(frame, ['id', 'name', 'width', 'height', 'layers', 'png'])
    const { id, name, width, height, layers, png } = frame
    check(id === frameIds[index] && Array.isArray(layers) && layers.length &&
      layers.length <= 10000 && layers.length + types.size <= (destination ? limits.layers : 10000), 'Invalid draft target or layer count')
    const root = layers[0]
    check(root?.type === 'FRAME' && name === root.name && width === root.width && height === root.height,
      'Draft metadata disagrees with root')
    const tree = layers.map(layer => {
      check(nodeId(layer?.id) && layer.id !== pageId && !types.has(layer.id), 'Duplicate or invalid draft node')
      check(types.get(layer.parentId) !== 'TEXT', 'Invalid text descendant')
      types.set(layer.id, layer.type)
      check([layer.x, layer.y, layer.width, layer.height].every(Number.isFinite), 'Missing draft geometry')
      if (layer.type === 'TEXT') {
        check(typeof layer.hasMissingFont === 'boolean', 'Missing font status')
        // Keep draft-only metadata in the receipt, outside the shared read schema.
        if (Object.hasOwn(layer, 'autoRename')) {
          const { autoRename, ...text } = layer
          check(typeof autoRename === 'boolean', 'Invalid text naming mode')
          return text
        }
      }
      if (layer.type !== 'INSTANCE') return layer
      // The standard render checker understands overrides and properties.
      // Validate the extra component link here, then remove it only from
      // the temporary tree used by that checker.
      const { mainComponentId, ...instance } = layer
      if (mainComponentId !== null) {
        check(directId(mainComponentId) && mainComponentId !== pageId, 'Invalid draft component link')
        links.add(mainComponentId)
      }
      check(Array.isArray(instance.overrides) && instance.overrides.every(item =>
        nodeId(item?.id) && Array.isArray(item.overriddenFields) &&
        item.overriddenFields.every(field => typeof field === 'string')), 'Invalid draft overrides')
      return instance
    })
    const scope = { kind: 'render', target: id }
    pngs.push(verify(scope, { ...scope, layers: tree, png }).png)
    return { id, name, width, height, layers }
  })
  for (const id of links) {
    check(!types.has(id) || types.get(id) === 'COMPONENT', 'Invalid draft component target')
  }
  if (destination) {
    let bytes = jsonSize({ ...result, frames: [] }) + result.frames.length - 1
    for (const frame of result.frames) {
      const size = jsonSize(frame)
      bytes += size
      check(size <= limits.frame && bytes <= limits.transfer, 'Draft evidence too large')
    }
  } else check(jsonSize(result) <= limits.frame, 'Draft evidence too large')
  return { data: { pageId, pageName: result.pageName, order: result.order, frames }, pngs }
}
