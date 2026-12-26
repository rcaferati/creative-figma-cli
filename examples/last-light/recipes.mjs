// Two trusted recipes for the offline fixture. The result is a detached model
// of a review page. No document writing capability is needed or exposed.
import { markInstance, page } from './fixture.mjs'

function paint(hex) {
  const [r, g, b] = hex.match(/../g).map(value => parseInt(value, 16) / 255)
  return [{ type: 'SOLID', color: { r, g, b } }]
}
const ink = '182347'
const paper = 'F8EFDE'
const copper = 'B64B28'

function text(label, name, x, y, size, color = ink, family = 'Inter') {
  return {
    type: 'TEXT', name, characters: label, x, y, fontSize: size, fills: paint(color),
    fontName: { family, style: 'Regular' }
  }
}

function cover(copy) {
  return [
    { type: 'ELLIPSE', name: 'Cropped moon', x: 193, y: -232, width: 872, height: 872,
      fills: paint('FFE3B4') },
    text(copy.Title.replace(' ', '\n'), 'Title', 54, 105, 188, ink, 'Georgia'),
    text(copy.Subtitle, 'Subtitle', 64, 598, 28),
    { type: 'RECTANGLE', name: 'Rule', x: 64, y: 738, width: 592, height: 3, fills: paint(copper) },
    text(copy.Time, 'Time', 64, 765, 23),
    text(copy.Admission, 'Admission', 64, 803, 20, copper)
  ]
}

function chart(copy) {
  const layers = []
  for (const radius of [250, 190, 130, 70]) {
    layers.push({ type: 'ELLIPSE', name: 'Orbit ' + radius, x: 360 - radius, y: 344 - radius,
      width: radius * 2, height: radius * 2, strokes: paint(ink), strokeWeight: 1, fills: [] })
  }
  for (const [x, y, size] of [[202, 279, 9], [276, 313, 14], [375, 294, 8],
    [407, 370, 6], [479, 358, 13], [486, 465, 6], [529, 468, 9]]) {
    layers.push({ type: 'ELLIPSE', name: 'Star ' + x, x, y, width: size, height: size,
      fills: paint(copper) })
  }
  return [
    ...layers,
    text(copy.Title, 'Title', 60, 632, 68),
    text(copy.Subtitle, 'Subtitle', 64, 722, 21),
    { type: 'RECTANGLE', name: 'Horizon', x: 64, y: 775, width: 592, height: 1, fills: paint(ink) },
    text(copy.Time, 'Time', 64, 800, 17),
    text(copy.Admission, 'Admission', 450, 800, 17, copper)
  ]
}

export async function compose(reference, { order = ['cover', 'chart'], reverseLayers = false,
  prepare = async () => {} } = {}) {
  if (!Array.isArray(order) || order.length !== 2 || !order.includes('cover') || !order.includes('chart')) {
    throw new Error('Choose each poster once')
  }
  const copy = Object.fromEntries(reference.children.filter(layer => layer.type === 'TEXT')
    .map(layer => [layer.name, layer.characters]))
  const mark = reference.children.find(layer => layer.type === 'INSTANCE')
  const component = await mark.getMainComponentAsync()
  const drafts = await Promise.all(order.map(async (name, index) => {
    const layers = name === 'cover' ? cover(copy) : chart(copy)
    layers.push(markInstance(component, mark.children[0].characters, 64, 881))
    if (reverseLayers) layers.reverse()
    // Resolve resources independently. Their completion order must never
    // determine the order in which layers appear in the result.
    const children = await Promise.all(layers.map(async layer => {
      await prepare(name, layer.name)
      return layer
    }))
    return { type: 'FRAME', name, x: index * 800, y: 0, width: 720, height: 960,
      clipsContent: true, fills: paint(paper), children }
  }))
  return page(3, 'Review', drafts)
}
