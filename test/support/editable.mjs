import { crc32, deflateSync } from 'node:zlib'

// Vary one pixel inside the label. Keep the fixture's PNG header and footer
// so the real decoder and pixel comparison run for both revisions and copies.
function render(blank, label, frame) {
  const stride = 1 + 4 * frame.width
  const data = Buffer.alloc(stride * frame.height)
  data[label.y * stride + 4 * label.x + 4] = Math.round(label.opacity * 255)
  const body = Buffer.concat([Buffer.from('IDAT'), deflateSync(data)])
  const chunk = Buffer.alloc(body.length + 8)
  chunk.writeUInt32BE(body.length - 4)
  body.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(body), chunk.length - 4)
  return Buffer.concat([blank.subarray(0, 33), chunk, blank.subarray(-12)])
}

function metadata(node) {
  const data = new Map()
  node.getPluginData = key => data.get(key) ?? ''
  node.setPluginData = (key, value) => data.set(key, value)
}

export function editableFrames(figma, { layout, hooks = {} }) {
  const { createFrame, createText } = figma
  const bounds = node => ({ x: node.x, y: node.y, width: node.width, height: node.height })
  figma.createText = () => {
    const node = createText()
    if (layout) {
      Object.assign(node, { width: 7, height: 4, opacity: 1, name: '<img src=x>' })
      return Object.defineProperties(node, {
        absoluteBoundingBox: { enumerable: true, get: () => bounds(node) },
        absoluteRenderBounds: { enumerable: true, get: () => bounds(node) },
        relativeTransform: { enumerable: true, get: () => [[1, 0, node.x], [0, 1, node.y]] }
      })
    }
    return Object.assign(node, { opacity: 1, absoluteBoundingBox: bounds(node) })
  }
  const clones = []
  figma.createFrame = () => {
    const node = createFrame()
    metadata(node)
    node.layoutMode = 'NONE'
    Object.defineProperty(node, 'absoluteBoundingBox', { enumerable:true, get:() => bounds(node) })
    const png = node.exportAsync
    node.exportAsync = async function (options) {
      const label = this.children[0]
      return render(await png.call(this, options), hooks.stale ? { ...label, opacity: 1 } : label, this)
    }
    node.clone = function () {
      const copy = { ...this, id: '4:' + (2 * clones.length + 1) }
      const label = { ...this.children[0], id: '4:' + (2 * clones.length + 2) }
      Object.defineProperty(label, 'parent', { value: copy })
      Object.defineProperty(copy, 'parent', { value: this.parent, writable: true })
      copy.children = [label]
      metadata(copy)
      this.parent.children.push(copy)
      clones.push(copy)
      return copy
    }
    return node
  }
  return clones
}
