import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { authorBundle } from '../bridge/author.mjs'

// Exercise the actual serialized resident, including its task wire, capture,
// post-permit guard and acknowledgement. No desktop, network or rendering.
function fixture() {
  const config = { url: 'test:', ticket: 'a', proof: 'b', title: 'Test', page: 'Draft',
    basePageId: '0:1', pageId: '0:2', parentOperation: 'original', frameIds: ['1:1'], referenceId: null }
  const { pageId, frameIds, title, page, referenceId, parentOperation } = config
  const calls = [], fonts = [], writes = [], nodes = new Map()
  const active = { id: config.basePageId, type: 'PAGE', name: 'Original', selection: [], children: [], async loadAsync() {} }
  const draft = { id: pageId, name: page, type: 'PAGE', children: [], loadAsync: async () => {},
    getPluginData: key => key === 'creative-figma-operation' ? parentOperation : '' }
  const figma = {
    root: { id: '0:0', name: title, children: [active, draft] }, currentPage: active, viewport: { zoom: 1 },
    command: 'pair', editorType: 'figma', notify: () => ({ cancel() {} }), closePlugin() {},
    mixed: Symbol('mixed'), base64Encode: () => 'AA==', getNodeByIdAsync: async id => nodes.get(id),
    async loadFontAsync(font) { fonts.push(font.family) }
  }
  function layer(type, parent, x, width) {
    const id = '1:' + (nodes.size + 1)
    const node = { id, name: type + id, parent, type, x, y: 0, width, height: 10, visible: true, opacity: 1,
      layoutSizingHorizontal: 'FIXED', absoluteBoundingBox: { x, y: 0, width, height: 10 } }
    if (type === 'FRAME') Object.assign(node, { layoutMode: 'NONE', children: [] })
    if (type === 'TEXT') Object.assign(node, { characters: 'Old', fontName: { family: 'Inter', style: 'Regular' }, fontSize: 8 })
    node.resizeWithoutConstraints = (w, h) => { writes.push([w, h]); node.width = w }
    parent.children.push(node)
    nodes.set(id, node)
    return node
  }
  const root = layer('FRAME', draft, 0, 120)
  root.exportAsync = async () => new Uint8Array([0])
  const group = layer('FRAME', root, 0, 90)
  const rect = layer('RECTANGLE', group, 60, 30)
  const label = layer('TEXT', group, 65, 10)
  const empty = layer('FRAME', root, 90, 30)
  function edit(n, property, value) {
    const path = []
    for (let item = n; item !== draft; item = item.parent) path.push(item.id)
    return { frame: path.at(-1), node: n.id, name: n.name, type: n.type, property,
      before: n[property], value, path, dependencies: 'a'.repeat(64) }
  }
  const job = { url: 'test:/task', ticket: 'c', proof: 'd', title, page, referenceId, operation: 'adjust', parentOperation,
    basePageId: config.basePageId, request: { pageId, frameIds },
    edit: [edit(rect, 'width', 40), edit(rect, 'x', 50), edit(label, 'x', 55)] }
  const permit = { operation: job.operation, deadline: Date.now() + 5000 }
  async function run(onAuthorize = () => {}) {
    await runInNewContext(authorBundle(config), { figma, async fetch(url, options) {
      const route = url.slice(config.url.length)
      const body = JSON.parse(options.body)
      calls.push({ route, body })
      const reply = fields => ({ ok: true, json: () => ({ proof: route.startsWith('/task/') ? job.proof : config.proof, ...fields }) })
      if (route === '/claim') return reply({ code: '01234567' })
      if (route === '/bind') return reply({ accept: true, continuation: 'f'.repeat(64) })
      if (route === '/next') return reply(body.poll === 1 ? { job } : { stop: true })
      if (route === '/task/authorize') { onAuthorize(); return reply(permit) }
      return reply({})
    } })
    return { permits: calls.filter(c => c.route === '/task/authorize').length,
      result: calls.find(c => c.route === '/task/complete')?.body.result,
      blocked: calls.find(c => c.route.endsWith('/blocked'))?.body }
  }
  return { config, job, edit, run, figma, group, empty, rect, label, fonts, writes, permit, root, draft, layer }
}

// Anonymous geometry only. Reuse the resident fixture's first root and add
// additional draft frames to the same pairing and capture request.
function multiFrame() {
  const d = fixture()
  d.root.children = []
  d.job.edit = []
  let first = true
  function place(parent, x, y, width, height, type = 'FRAME') {
    const n = parent === d.draft && first ? d.root : d.layer(type, parent, x, width)
    if (parent === d.draft) {
      if (!first) d.job.request.frameIds.push(n.id)
      first = false
      n.exportAsync = d.root.exportAsync
    }
    const origin = parent.absoluteBoundingBox ?? { x: 0, y: 0 }
    Object.assign(n, { x, y, width, height, absoluteBoundingBox: { x: origin.x + x, y: origin.y + y, width, height } })
    return n
  }
  return { ...d, place }
}

test('a resident can reorder sections on two frames of the viewed draft without navigating', async () => {
  const d = multiFrame()
  d.config.resident = true
  const nodes = []
  for (const [x, width, first, second] of [[0, 1440, 640, 420], [1600, 390, 780, 900]]) {
    const root = d.place(d.draft, x, 0, width, 2000)
    const a = d.place(root, 0, 100, width, first)
    const b = d.place(root, 0, 100 + first, width, second)
    nodes.push(a, b)
    d.job.edit.push(d.edit(b, 'y', 100), d.edit(a, 'y', 100 + second))
  }
  d.figma.currentPage = d.draft
  d.draft.selection = [nodes[1]]
  d.figma.viewport = { center: { x: 730, y: 895 }, zoom: 0.75 }
  const viewport = structuredClone(d.figma.viewport)
  const { permits, result } = await d.run()
  assert.equal(permits, 1)
  assert.deepEqual(result.edits, d.job.edit.map(({ node, property, value }) => ({ node, property, value })))
  assert.deepEqual(nodes.map(n => n.y), [520, 100, 1000, 100])
  assert.equal(d.figma.currentPage, d.draft)
  assert.deepEqual(d.draft.selection, [nodes[1]])
  assert.deepEqual(d.figma.viewport, viewport)
})

test('five nested text offsets across three frames include a three-pixel correction and half pixels', async () => {
  const d = multiFrame()
  const nodes = []
  for (const [height, top, innerHeight, shifts] of [
    [844, 88, 536, [[106, 103, 95]]],
    [3056, 89, 557, [[53.5, 50.5, 91], [108.5, 112.5, 94]]],
    [3808, 89, 328, [[48.5, 47.5, 92], [107, 112, 83]]]
  ]) {
    const root = d.place(d.draft, nodes.length * 450, 0, 390, height)
    const parent = d.place(root, 20, top, 350, innerHeight)
    for (const [before, value, h] of shifts) {
      const text = d.place(parent, 0, before, 350, h, 'TEXT')
      nodes.push(text)
      d.job.edit.push(d.edit(text, 'y', value))
    }
  }
  const { permits, result } = await d.run()
  assert.equal(permits, 1)
  assert.equal(result.edits.length, 5)
  assert.deepEqual(nodes.map(n => n.y), [103, 50.5, 112.5, 47.5, 112])
  assert.deepEqual(d.fonts, [])
})

// The positive case preserves the numeric sequence on independent empty
// fixed frames. The populated auto-layout hierarchy is a refusal case.
function widthSequence(autoLayout) {
  const d = multiFrame()
  const writes = []
  function target(parent, x, y, width, height) {
    const n = d.place(parent, x, y, width, height)
    if (autoLayout) {
      n.layoutMode = 'HORIZONTAL'
      d.place(n, 0, 0, 5, 5, 'TEXT')
    }
    for (const property of ['width', 'x']) {
      let value = n[property]
      Object.defineProperty(n, property, {
        get: () => value,
        set(next) { writes.push({ node: n.id, property, value: next }); value = next }
      })
    }
    return n
  }
  const first = d.place(d.draft, 0, 0, 1512, 2630)
  const second = d.place(d.draft, 1600, 0, 1512, 1900)
  for (const [root, count] of [[first, 9], [second, 1]]) {
    const set = d.place(root, 68, 242, 1376, count === 9 ? 2260 : 418)
    if (autoLayout) set.type = 'COMPONENT_SET'
    for (let i = 0; i < count; i++) {
      if (count === 9) {
        const row = d.place(set, 0, 40 + 232 * i, 1376, 157)
        if (autoLayout) row.type = 'COMPONENT'
        const outer = target(row, 1079, 37, 297, 44)
        const inner = target(autoLayout ? outer : row, 176, 0, 145, 44)
        d.job.edit.push(d.edit(inner, 'width', 181), d.edit(outer, 'width', 357), d.edit(outer, 'x', 1019))
      } else {
        const row = d.place(set, 0, 195, 350, 220)
        if (autoLayout) row.type = 'COMPONENT'
        const single = target(row, 13, 65, 324, 132)
        d.job.edit.push(d.edit(single, 'width', 350), d.edit(single, 'x', 0))
      }
    }
  }
  return { ...d, assignments: writes }
}

test('one permit covers 19 fixed widths and 10 x assignments in order on two static draft frames', async () => {
  const d = widthSequence(false)
  const expected = d.job.edit.map(({ node, property, value }) => ({ node, property, value }))
  const { permits, result } = await d.run(() => assert.deepEqual(d.assignments, []))
  assert.equal(permits, 1)
  assert.equal(new Set(d.job.edit.map(e => e.frame)).size, 2)
  assert.equal(new Set(expected.map(e => e.node)).size, 19)
  assert.equal(expected.length, 29)
  assert.deepEqual(d.assignments, expected)
  assert.deepEqual(result, { edits: expected })
  assert.equal(d.writes.length, 19)
})

test('the same sequence on nested auto-layout components fails before authorization', async () => {
  for (const standalone of [false, true]) {
    const d = widthSequence(true)
    if (standalone) d.job.edit = d.job.edit.slice(-2)
    const { permits, result, blocked } = await d.run()
    assert.equal(permits, 0)
    assert.equal(result, undefined)
    assert.equal(blocked.stage, standalone ? 'validate-target' : 'observe')
    assert.deepEqual(d.assignments, [])
  }
})

test('one permit covers the ordered list, including a combined move and resize and preloaded text', async () => {
  const d = fixture()
  d.job.edit.push(d.edit(d.label, 'characters', 'New'), d.edit(d.label, 'opacity', 0.5))
  const resize = d.rect.resizeWithoutConstraints
  let atNextYield
  d.rect.resizeWithoutConstraints = (w, h) => {
    resize(w, h)
    queueMicrotask(() => { atNextYield = [d.rect.x, d.label.x, d.label.characters, d.label.opacity] })
  }
  const { permits, result } = await d.run(() => {
    assert.deepEqual(d.fonts, ['Inter'])
    assert.deepEqual(d.writes, [])
  })
  assert.equal(permits, 1)
  assert.deepEqual(result, { edits: d.job.edit.map(({ node, property, value }) => ({ node, property, value })) })
  assert.deepEqual(d.writes, [[40, 10]])
  assert.deepEqual(atNextYield, [50, 55, 'New', 0.5])
})

test('static frames can move intact and empty fixed frames can resize', async () => {
  const d = fixture()
  d.job.edit = [d.edit(d.group, 'x', 2), d.edit(d.empty, 'width', 20)]
  assert.equal((await d.run()).result.edits.length, 2)
  assert.deepEqual([d.group.x, d.rect.x, d.label.x, d.empty.width], [2, 60, 65, 20])
})

test('invalid wire shapes never reach a layer lookup', async () => {
  for (const invalid of [
    d => [], d => Array(65).fill(d.job.edit[0]), d => d.job.edit[0], d => [...d.job.edit, d.job.edit[0]],
    d => [...d.job.edit, d.edit(d.group, 'x', 1)], d => [{ ...d.job.edit[0], extra: 1 }],
    d => [{ ...d.job.edit[0], dependencies: 'invalid' }], d => [{ ...d.job.edit[0], path: ['1:3', '1:3', '1:1'] }],
    d => [d.edit(d.label, 'width', 20)], d => [d.edit(d.label, 'characters', 'line\nbreak')],
    d => [d.edit(d.label, 'opacity', 2)], d => [d.edit(d.rect, 'x', -1)], d => [d.edit(d.rect, 'x', 1.1)],
    d => [d.edit(d.rect, 'rotation', 20)], d => [d.edit(d.rect, 'width', 0)]
  ]) {
    const d = fixture()
    let lookups = 0
    d.figma.getNodeByIdAsync = () => { lookups++ }
    d.job.edit = invalid(d)
    const { permits, blocked } = await d.run()
    assert.equal(blocked.stage, 'observe', String(invalid))
    assert.equal(lookups + permits, 0)
  }
})

test('every layer and the combined geometry are checked before requesting a permit', async () => {
  for (const fault of [
    d => { d.label.fontSize = d.figma.mixed }, d => { d.label.boundVariables = { x: {} } },
    d => { d.group.layoutMode = 'HORIZONTAL' }, d => { d.group.locked = true },
    d => { d.rect.layoutSizingHorizontal = 'FILL' }, d => { d.job.edit = [d.edit(d.group, 'width', 80)] },
    d => { d.job.edit[1].value = 51 }, d => { d.label.parent = d.empty }, d => { d.label.x++ },
    d => { d.label.relativeTransform = [[1, 1, 0], [0, 1, 0]] }
  ]) {
    const d = fixture()
    fault(d)
    const { permits, blocked } = await d.run()
    assert.equal(blocked.stage, 'validate-target', String(fault))
    assert.equal(permits, 0)
    assert.deepEqual(d.writes, [])
  }
})

test('a stale permit, last target or sibling after authorization prevents even the first setter', async () => {
  for (const change of [
    d => { d.permit.deadline = 0 }, d => { d.permit.operation = 'other' },
    d => { d.label.x++ }, d => { d.label.locked = true }, d => { d.empty.name = 'changed' }
  ]) {
    const d = fixture()
    const { permits, result, blocked } = await d.run(() => change(d))
    assert.equal(permits, 1)
    assert.ok(blocked)
    assert.equal(result, undefined)
    assert.deepEqual(d.writes, [])
    assert.equal(d.rect.x, 60)
  }
})

test('a rejected native setter never triggers rollback, replay, further edits or a success receipt', async () => {
  for (const throwing of [true, false]) {
    const d = fixture()
    let calls = 0
    Object.defineProperty(d.rect, 'x', {
      get: () => 60,
      set() { calls++; if (throwing) throw Error('refused') }
    })
    const { permits, result, blocked } = await d.run()
    assert.equal(permits, 1)
    assert.equal(result, undefined)
    assert.equal(blocked.stage, 'assign-property')
    assert.deepEqual(d.writes, [[40, 10]])
    assert.deepEqual([d.rect.width, calls, d.label.x], [40, 1, 65])
  }
})
