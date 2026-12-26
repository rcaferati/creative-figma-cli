import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from '../examples/last-light/fixture.mjs'
import { compose } from '../examples/last-light/recipes.mjs'
import { observe } from '../bridge/observe.mjs'
import { verify } from '../src/verify.mjs'

test('Last Light supplies a reference for each read scope and a separate approved page', async () => {
  const figma = fixture()
  const snapshot = JSON.stringify(figma)
  for (const kind of ['index', 'text', 'layers', 'render']) {
    const request = kind === 'index' ? { kind } : { kind, target: '1:2' }
    const { data, png } = verify(request, await observe(figma, request))
    if (kind === 'index') {
      assert.deepEqual(data.pages.map(p => p.name), ['Reference', 'Approved'])
      assert.equal(data.children[0].id, '1:2')
    } else if (kind === 'text') {
      assert.deepEqual(data.texts[0], { id: '1:3', characters: 'Last Light' })
    } else {
      const mark = data.layers.find(layer => layer.type === 'INSTANCE')
      assert.equal(mark.overrides[0].id, '1:5')
      if (kind === 'render') assert.ok(png.length > 0)
    }
  }
  assert.equal(JSON.stringify(figma), snapshot)
})

const expected = {
  cover: ['Cropped moon', 'Title', 'Subtitle', 'Rule', 'Time', 'Admission', 'Mark'],
  chart: ['Orbit 250', 'Orbit 190', 'Orbit 130', 'Orbit 70', 'Star 202', 'Star 276', 'Star 375',
    'Star 407', 'Star 479', 'Star 486', 'Star 529', 'Title', 'Subtitle', 'Horizon', 'Time', 'Admission', 'Mark']
}

for (const reverseLayers of [false, true]) {
  test('detached drafts preserve requested order with reversed resources, reverseLayers=' + reverseLayers, async () => {
    const figma = fixture()
    const before = JSON.stringify(figma)
    const [reference, component] = figma.currentPage.children
    const order = reverseLayers ? ['chart', 'cover'] : ['cover', 'chart']
    const gates = []
    const draft = compose(reference, {
      order, reverseLayers,
      prepare: () => new Promise(resolve => gates.push(resolve))
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(gates.length, expected.cover.length + expected.chart.length)
    for (const release of gates.reverse()) release()
    const review = await draft
    assert.deepEqual(review.children.map(frame => frame.name), order)
    for (const frame of review.children) {
      assert.deepEqual([frame.type, frame.width, frame.height], ['FRAME', 720, 960])
      const names = expected[frame.name]
      assert.deepEqual(frame.children.map(layer => layer.name), reverseLayers ? names.toReversed() : names)
      const title = frame.children.find(node => node.name === 'Title')
      assert.equal(title.type, 'TEXT')
      assert.equal(title.characters.replace('\n', ' '), 'Last Light')
      const mark = frame.children.find(node => node.type === 'INSTANCE')
      assert.equal(await mark.getMainComponentAsync(), component)
      assert.equal(mark.children[0].characters, 'North Stair Observatory')
      assert.deepEqual(mark.overrides, [{ id: mark.children[0].id, overriddenFields: ['characters'] }])
      title.characters = 'Revised'
      mark.children[0].characters = 'Alternate'
      mark.children[0].fontName.style = 'Bold'
    }
    assert.equal(JSON.stringify(figma), before)
    assert.equal(figma.currentPage.selection[0], reference)
  })
}

test('a failed asset or invalid recipe order leaves the fixture intact', async () => {
  const figma = fixture()
  const before = JSON.stringify(figma)
  const reference = await figma.getNodeByIdAsync('1:2')
  await assert.rejects(compose(reference, { order: ['cover', 'cover'] }), /Choose each poster/)
  await assert.rejects(compose(reference, {
    prepare: async (_, layer) => { if (layer === 'Title') throw new Error('missing font') }
  }), /missing font/)
  assert.equal(JSON.stringify(figma), before)
})
