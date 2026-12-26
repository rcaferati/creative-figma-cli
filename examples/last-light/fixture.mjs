// A synthetic document. Nothing here connects to an editor or registers a plugin.
import { crc32, deflateSync } from 'node:zlib'

// A blank, correctly sized image exercises the PNG transport and verifier only.
// It provides no evidence about actual typography, clipping or appearance.
function blankPng(width, height) {
  function chunk(type, data) {
    const block = Buffer.alloc(data.length + 12)
    block.writeUInt32BE(data.length)
    block.write(type, 4)
    data.copy(block, 8)
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4)
    return block
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((4 * width + 1) * height))), chunk('IEND', Buffer.alloc(0))
  ])
}

// Stable IDs follow layer order. Parent links stay out of JSON snapshots.
export function page(number, name, children, document = null) {
  let sequence = 0
  function link(node, parent) {
    node.id = number + ':' + ++sequence
    Object.defineProperty(node, 'parent', { value: parent })
    for (const child of node.children || []) link(child, node)
    if (node.type === 'INSTANCE') {
      node.overrides = [{ id: node.children[0].id, overriddenFields: ['characters'] }]
    }
    return node
  }
  return link({ type: 'PAGE', name, children, selection: [], async loadAsync() {}, getPluginData() { return '' } }, document)
}

export function markInstance(component, characters, x, y) {
  return {
    type: 'INSTANCE', name: 'Mark', x, y, width: component.width, height: component.height,
    async getMainComponentAsync() { return component },
    children: [{ ...structuredClone(component.children[0]), characters }]
  }
}

export function fixture() {
  const label = (name, characters, y, fontSize = 18) => ({
    type: 'TEXT', name, characters, x: 0, y, fontSize,
    fontName: { family: 'Inter', style: 'Regular' }
  })
  const component = {
    type: 'COMPONENT', name: 'Observatory mark', width: 260, height: 32,
    x: 820, y: 0, children: [label('Name', 'Observatory', 0)]
  }
  const reference = {
    type: 'FRAME', name: 'Reference poster', width: 720, height: 960, x: 0, y: 0,
    children: [
      label('Title', 'Last Light', 120, 72),
      markInstance(component, 'North Stair Observatory', 0, 28),
      label('Subtitle', 'An evening on the observatory roof', 220),
      label('Time', 'Saturday, 19 September · 19:30', 760),
      label('Admission', 'Free entry · 40 places', 810)
    ],
    async exportAsync() { return blankPng(this.width, this.height) }
  }
  const root = { type: 'DOCUMENT', name: 'Last Light', id: '0:0', children: [] }
  const currentPage = page(1, 'Reference', [reference, component], root)
  currentPage.selection.push(reference)
  const approved = page(2, 'Approved', [{
    type: 'FRAME', name: 'Previous event', width: 720, height: 960,
    children: [label('Title', 'First Frost', 120, 72)]
  }], root)
  root.children.push(currentPage, approved)
  function find(node, id) {
    if (node.id === id) return node
    for (const child of node.children || []) {
      const match = find(child, id)
      if (match) return match
    }
    return null
  }
  return {
    command: 'read', editorType: 'figma', fileKey: 'SampleKey', root, currentPage,
    viewport: { center: { x: 360, y: 480 }, zoom: 0.5 },
    async getNodeByIdAsync(id) { return find(root, id) },
    base64Encode(bytes) { return Buffer.from(bytes).toString('base64') },
    notify() { return { cancel() {} } },
    closePlugin() {}
  }
}
