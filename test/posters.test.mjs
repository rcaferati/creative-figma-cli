import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { posters } from '../examples/last-light/posters.mjs'

// Exercise the exact staged source with a small model of the native API.
// Text metrics here are placeholders. Only a live export can check the art.
const stage = () => runInNewContext('(' + posters.toString() + ')')
function model() {
  const created = []
  function node(type) {
    const n = {
      type, children: [],
      appendChild(child) { this.children.push(child) },
      resize(w, h) { this.width = w; this.height = h }
    }
    if (type === 'TEXT') {
      Object.defineProperties(n, {
        width: { get() { return this.characters.length * this.fontSize * 0.52 } },
        height: { get() { return this.fontSize * 1.2 } }
      })
      n.setRangeFontName = (start, end, font) => {
        assert.equal(n.characters.slice(start, end), 'Light')
        n.italic = font
      }
    }
    if (type === 'COMPONENT') {
      n.createInstance = () => {
        const instance = node('INSTANCE')
        instance.main = n
        instance.height = n.height
        instance.children = n.children.map(child => ({ ...child }))
        return instance
      }
    }
    created.push(n)
    return n
  }
  const figma = {
    async loadFontAsync() {},
    createComponent: () => node('COMPONENT'),
    createFrame: () => node('FRAME'),
    createText: () => node('TEXT'),
    createStar: () => node('STAR'),
    createRectangle: () => node('RECTANGLE'),
    createEllipse: () => node('ELLIPSE')
  }
  return { figma, page: node('PAGE'), created }
}

for (const reverse of [false, true]) {
  test('serialized native recipe resolves fonts before creating editable posters, reverse=' + reverse, async () => {
    const { figma, page, created } = model()
    const gates = []
    figma.loadFontAsync = () => new Promise(resolve => gates.push(resolve))
    const task = stage()(figma, page, { reverse })
    assert.equal(gates.length, 5)
    const last = gates.pop()
    gates.reverse().forEach(release => release())
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(created, [page])
    last()
    const [cover, chart] = await task
    const [source, ...ordered] = page.children
    assert.equal(source.type, 'COMPONENT')
    assert.deepEqual(ordered, reverse ? [chart, cover] : [cover, chart])
    assert.equal(source.children[0].characters, 'North Stair')
    assert.equal(cover.name, 'A · The cover')
    assert.equal(chart.name, 'B · The chart')
    for (const [i, frame] of [cover, chart].entries()) {
      assert.deepEqual([frame.x, frame.y, frame.width, frame.height], [800 * i, 0, 720, 960])
      assert.equal(frame.clipsContent, true)
      const copy = frame.children.filter(n => n.type === 'TEXT').map(n => n.characters)
      for (const value of [i ? 'Last Light' : 'Last\nLight', 'An evening on the observatory roof',
        'Saturday, 19 September · 19:30', 'Free entry · 40 places']) assert(copy.includes(value))
      const instance = frame.children.find(n => n.type === 'INSTANCE')
      assert.equal(instance.main, source)
      assert.equal(instance.children[0].characters, 'North Stair Observatory')
    }
    assert(created.length < 244)
  })
}

test('reuse an editable mark without altering the component and handle absent optional fonts', async () => {
  const { figma, page } = model()
  const component = figma.createComponent()
  component.resize(260, 32)
  const label = figma.createText()
  label.characters = 'Original mark'
  label.fontName = { family: 'Inter', style: 'Regular' }
  component.appendChild(label)
  figma.getNodeByIdAsync = async id => id === '1:9' ? component : null
  figma.loadFontAsync = async font => {
    if (font.family !== 'Inter' || font.style !== 'Regular') throw Error('unavailable')
  }
  const frames = await stage()(figma, page, { componentId: '1:9' })
  assert.equal(page.children.length, 2)
  for (const frame of frames) {
    assert.equal(frame.children.find(n => n.type === 'INSTANCE').main, component)
  }
  assert.equal(label.characters, 'Original mark')
})

test('a changed target or a complete font failure stops before the first factory call', async () => {
  const { figma, page, created } = model()
  await assert.rejects(stage()(figma, page, {}, () => { throw Error('takeover') }), /takeover/)
  figma.loadFontAsync = async () => { throw Error('offline') }
  await assert.rejects(stage()(figma, page), /missing-poster-font/)
  assert.deepEqual(created, [page])
  page.children.push({ type: 'FRAME' })
  await assert.rejects(stage()(figma, page), /expected-empty-review-page/)
  assert.deepEqual(created, [page])
})
