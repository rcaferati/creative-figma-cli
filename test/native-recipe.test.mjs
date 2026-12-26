import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture } from '../examples/last-light/fixture.mjs'
import { posters } from '../examples/last-light/posters.mjs'
import { stack } from '../examples/derive/stack.mjs'
import { editor } from './support/drawing.mjs'
import { draw } from '../bridge/once.mjs'
import { observe } from '../bridge/observe.mjs'
import { nativeRecipe } from '../bridge/native-recipe.mjs'
import { derivationTools } from '../bridge/derive.mjs'
import { createRuntime } from '../src/recipe-runtime.mjs'

// Extend the existing fixture just enough to exercise the real recipes. The
// sentinel text width is an API response, not a rendering approximation.
function document() {
  const figma = fixture()
  editor(figma)
  const { createFrame, createText } = figma
  const size = function (w, h) { this.width = w; this.height = h }
  const shape = type => Object.assign(createFrame(), {type, resize:size})
  figma.createFrame = () => shape('FRAME')
  figma.createRectangle = () => shape('RECTANGLE')
  figma.createStar = () => shape('STAR')
  figma.createEllipse = () => shape('ELLIPSE')
  figma.createText = () => Object.assign(createText(), {
    setRangeFontName(start, end, font) {
      assert.equal(this.characters.slice(start, end), 'Light')
      this.italic = font
      this.width = 931.75
    }
  })
  function component(node) {
    node.createInstance = () => {
      const instance = shape('INSTANCE')
      instance.resize(node.width, node.height)
      instance.getMainComponentAsync = async () => node
      for (const child of node.children) {
        const copy = child.type === 'TEXT' ? figma.createText() : shape(child.type)
        if (child.type === 'TEXT') copy.characters = child.characters
        instance.appendChild(copy)
      }
      return instance
    }
    return node
  }
  figma.createComponent = () => component(shape('COMPONENT'))
  component(figma.currentPage.children[1])
  figma.loadFontAsync = async font => {
    if (font.family !== 'Inter') throw Error('fixture-font-unavailable')
  }
  return figma
}

// Go through the worker, typed native dispatcher, normal draft ownership
// checks and the genuine source/derivation guards. No live file or host port.
async function execute(figma, recipe, {options = {}, sources = [], derive, onTurn} = {}) {
  const basePageId = figma.currentPage.id
  const operation = 'operation-' + figma.root.children.length
  const job = { basePageId, operation, page:operation, options, sourceIds:sources, derive }
  const snapshot = async () => ({
    index:await observe(figma, {kind:'index', basePageId}),
    reference:sources.length ? await observe(figma, {kind:'sources', targets:sources, native:true}) : null
  })
  const guest = await createRuntime(recipe.toString(), options, sources, derive)
  const permit = async () => ({operation, deadline:Date.now() + 10000, checkpoint:operation})
  const check = Object.assign(() => {}, {documentResident:true})
  const batches = []
  async function exchange({seq, response}) {
    const next = await guest.turn(response)
    if (next.ops) batches.push(next.ops)
    onTurn?.(seq, next)
    return {seq, ...next}
  }
  try {
    const result = await draw(figma, job, snapshot, permit, check, () => {},
      (...args) => nativeRecipe(...args, exchange), derivationTools)
    const page = figma.root.children.find(p => p.id === result.pageId)
    const frames = result.frameIds.map(id => page.children.find(node => node.id === id))
    return { page, frames, result, batches }
  } finally {
    guest.close()
  }
}

for (const existing of [false, true]) {
  test('unmodified Last Light recipe uses native text measurements, editable marks and ordered frames, existing=' + existing, async () => {
    const figma = document()
    const base = figma.currentPage
    const saved = JSON.stringify(base)
    const mark = base.children[1]
    const options = existing ? {componentId:mark.id} : {reverse:true}
    const { page, frames, result, batches } = await execute(figma, posters, {
      options, sources:existing ? [mark.id] : [],
      onTurn() {
        // Factories may briefly attach to this page but must reparent before
        // the next native measurement or batch.
        assert.equal(figma.currentPage, base)
        assert.equal(JSON.stringify(base), saved)
      }
    })
    const [cover, chart] = frames
    assert.deepEqual(result.order, existing ? [cover.id, chart.id] : [chart.id, cover.id])
    assert.deepEqual(frames.map(frame => frame.name), ['A · The cover', 'B · The chart'])
    const source = existing ? mark : page.children[0]
    assert.equal(source.type, 'COMPONENT')
    assert.equal(source.children[0].characters, existing ? 'Observatory' : 'North Stair')
    for (const frame of frames) {
      assert.deepEqual([frame.width, frame.height, frame.clipsContent], [720, 960, true])
      const instance = frame.children.find(node => node.type === 'INSTANCE')
      assert.equal(await instance.getMainComponentAsync(), source)
      assert.equal(instance.children[0].characters, 'North Stair Observatory')
    }
    const title = cover.children.find(node => node.name === 'Title')
    assert.equal(title.fontSize, 278 * 580 / 931.75)
    assert.deepEqual(title.italic, {family:'Inter', style:'Italic'})
    assert.deepEqual(title.lineHeight, {unit:'PIXELS', value:214})
    assert.equal(chart.children.filter(n => n.name.startsWith('Field star ')).length, 41)
    assert.ok(batches.some(ops => ops.length === 256))
    assert.ok(batches.every(ops => ops.length > 0 && ops.length <= 256))
  })
}

test('unmodified stack derives native copies from two earlier recipes using their actual sizes', async () => {
  const figma = document()
  async function section(api, page, options) {
    const frame = api.createFrame()
    frame.name = options.name
    frame.resize(options.width, options.height)
    return [frame]
  }
  const roots = []
  for (const options of [{name:'Wide', width:205, height:71}, {name:'Tall', width:42, height:137}]) {
    const {frames:[frame]} = await execute(figma, section, {options})
    frame.clone = () => {
      const copy = figma.createFrame()
      copy.name = frame.name
      copy.resize(frame.width, frame.height)
      frame.parent.appendChild(copy)
      return copy
    }
    roots.push(frame)
  }
  const saved = JSON.stringify(figma.root)
  const sources = roots.map(n => n.id)
  const {frames:[composition], result} = await execute(figma, stack, {sources, derive:true})
  assert.deepEqual([composition.width, composition.height], [269, 296])
  assert.deepEqual(composition.children.map(n => [n.name, n.x, n.y]), [['Wide',32,32], ['Tall',32,127]])
  assert.deepEqual(result.derivations, composition.children.map((copy, i) => ({
    source:sources[i], copy:copy.id, parent:composition.id, frame:composition.id
  })))
  assert.ok(composition.children.every(copy => !sources.includes(copy.id)))
  assert.deepEqual(JSON.parse(JSON.stringify(figma.root.children.slice(0, -1))), JSON.parse(saved).children)
})

test('a new recipe cannot read an unpinned node, mutate a pinned source or reuse an earlier handle', async () => {
  const figma = document()
  const {frames:[original]} = await execute(figma, async function first(api) {
    const frame = api.createFrame()
    frame.name = 'Original'
    return [frame]
  })
  await assert.rejects(execute(figma, async function unpinned(api, page, options) {
    await api.getNodeByIdAsync(options.id)
    return [api.createFrame()]
  }, {options:{id:original.id}}), /protected-reference/)
  await assert.rejects(execute(figma, async function overwrite(api) {
    const source = await api.getNodeByIdAsync(api.sourceIds[0])
    source.name = 'Replacement'
    return [api.createFrame()]
  }, {sources:[original.id]}), /protected-reference/)
  const page = figma.createPage()
  await assert.rejects(nativeRecipe({}, page, {}, () => {}, async ({seq}) =>
    ({seq, ops:[['set', 1, 'name', 'Replacement']]})), /protected-reference/)
  assert.equal(original.name, 'Original')
})

test('a draft handle moved to another page between native batches loses write access', async () => {
  const figma = document()
  const other = figma.createPage()
  await assert.rejects(execute(figma, async function relocated(api) {
    const frame = api.createFrame()
    frame.name = 'Before'
    frame.name = String(frame.width)
    return [frame]
  }, {onTurn(seq) {
    if (seq === 1) other.appendChild(figma.root.children.at(-1).children[0])
  }}), /wrong-draft/)
  assert.equal(other.children[0].name, 'Before')
})

test('source ancestry preserves verified path indices without making ancestors or siblings writable', async () => {
  const figma = document()
  const parent = figma.currentPage.children[0]
  const title = parent.children[2]
  const id = title.id
  const {frames:[frame]} = await execute(figma, async function checkPins(api) {
    const source = await api.getNodeByIdAsync(api.sourceIds[0])
    if (source.clone !== undefined || source.remove !== undefined || source.parent.createInstance !== undefined ||
        source.parent.width !== 720 || source.parent.height !== 960 || source.parent.type !== 'FRAME' ||
        source.parent.parent.type !== 'PAGE' || source.parent.children[0] !== null ||
        source.parent.parent.children[1] !== null) throw Error()
    let current = source
    for (const offset of [2, 0, 0]) {
      if (current.parent.children[offset] !== current) throw Error()
      current = current.parent
    }
    const frame = api.createFrame()
    frame.name = source.parent.name + ' / ' + source.name
    return [frame]
  }, {sources:[id]})
  assert.equal(frame.name, parent.name + ' / ' + title.name)
  await assert.rejects(execute(figma, async function overwrite(api) {
    const source = await api.getNodeByIdAsync(api.sourceIds[0])
    source.parent.name = 'Moved'
    return [api.createFrame()]
  }, {sources:[id]}), /protected-reference/)
  assert.equal(parent.name, 'Reference poster')
})

test('nested collaborator insertions are never adopted through child reads, cloning, movement or removal', async () => {
  for (const action of ['read', 'clone', 'move', 'remove', 'return']) {
    const figma = document()
    let inserted
    await assert.rejects(execute(figma, async function attempt(api, page, options, check) {
      const frame = api.createFrame()
      check()
      if (options.action === 'read') frame.children[0].name = 'Moved'
      if (options.action === 'clone') frame.clone()
      if (options.action === 'move') frame.x = 50
      if (options.action === 'remove') frame.remove()
      return [frame]
    }, { options:{action}, onTurn(seq) {
      if (seq !== 1) return
      inserted = figma.createText()
      inserted.name = 'Collaborator'
      figma.root.children.at(-1).children[0].appendChild(inserted)
    } }), /draft-changed/)
    assert.equal(inserted.name, 'Collaborator')
    assert.equal(inserted.parent.x, 0)
  }
})
