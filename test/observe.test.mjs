import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { crc32, deflateSync } from 'node:zlib'
import { observe } from '../bridge/observe.mjs'
import { readers } from '../bridge/readers.mjs'
import { verify } from '../src/verify.mjs'

function chunk(type, data = Buffer.alloc(0)) {
  const bytes = Buffer.alloc(12 + data.length)
  bytes.writeUInt32BE(data.length)
  bytes.write(type, 4)
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), 8 + data.length)
  return bytes
}

// One opaque white pixel. Generate its PNG independently from the reader.
const signature = Buffer.from('89504e470d0a1a0a', 'hex')
const header = chunk('IHDR', Buffer.from('00000001000000010806000000', 'hex'))
const pixels = chunk('IDAT', deflateSync(Buffer.from([0, 255, 255, 255, 255])))
const end = chunk('IEND')
const png = Buffer.concat([signature, header, pixels, end])

function fixture() {
  const currentPage = { id: '0:1', name: 'Current', type: 'PAGE', selection: [{ id: '9:99' }] }
  currentPage.children = [{ id: '1:1', type: 'FRAME', name: 'Cover', children: [{ name: 'Hidden' }] }]
  const calls = []
  const page = { id: '0:2', name: 'Other', type: 'PAGE', async loadAsync() { calls.push('load') } }
  const text = {
    id: 'I2:2;3:4', name: 'Heading', type: 'TEXT', characters: 'Hello, 世界', fontSize: Symbol('mixed'),
    getStyledTextSegments() { return [{ start: 0, end: 7, fontSize: 10 }, { start: 7, end: 9, fontSize: 12 }] }
  }
  const frame = {
    id: '2:1', type: 'FRAME', name: 'Poster', width: 1, height: 1, parent: page,
    children: [
      { id: '2:2', type: 'INSTANCE', name: 'Title', overrides: [], children: [text] },
      { id: '2:3', type: 'TEXT', name: 'Caption', characters: '' }
    ],
    async exportAsync(options) {
      calls.push(JSON.parse(JSON.stringify(options)))
      return png
    }
  }
  const figma = {
    root: { id: '0:0', name: 'Test document', children: [currentPage, page] }, currentPage,
    viewport: { center: { x: 22, y: 33 }, zoom: 1 },
    async getNodeByIdAsync(nodeId) { return nodeId === frame.id ? frame : null },
    base64Encode: bytes => Buffer.from(bytes).toString('base64')
  }
  return { figma, frame, text, calls }
}

const run = runInNewContext('(' + observe.toString() + ')')
const read = async (api, request) => JSON.parse(JSON.stringify(await run(api, request)))
const textRead = { kind: 'text', target: '2:1' }
const layersRead = { kind: 'layers', target: '2:1' }
const renderRead = { kind: 'render', target: '2:1' }

test('index stays on the open page and excludes nested layers and selection', async () => {
  const { figma, calls } = fixture()
  const request = { kind: 'index' }
  const result = await read(figma, request)
  assert.deepEqual(verify(request, result), { data: {
    kind: 'index', pageId: '0:1', pages: [{ id: '0:1', name: 'Current' }, { id: '0:2', name: 'Other' }],
    children: [{ id: '1:1', name: 'Cover', type: 'FRAME' }]
  } })
  assert.deepEqual(calls, [])
  assert.throws(() => verify(request, { ...result, pageId: '2:9' }), /current page/)
  assert.throws(() => verify(request, { ...result, selection: [] }), /fields/)
})

test('a staged index loads only its pinned base and preserves the visible page and selection', async () => {
  const { figma } = fixture()
  const base = figma.currentPage
  const expected = await read(figma, { kind: 'index' })
  const visible = figma.root.children[1]
  visible.selection = [{ id: '2:1' }]
  Object.defineProperty(visible, 'children', { get() { assert.fail('unrelated page read') } })
  Object.defineProperty(figma, 'currentPage', { get: () => visible, set() { assert.fail('page switch') } })
  let loaded = false
  const entries = base.children
  Object.defineProperty(base, 'children', { get() { assert(loaded); return entries } })
  base.loadAsync = async () => { loaded = true }
  const request = { kind: 'index', basePageId: base.id }
  assert.deepEqual(await read(figma, request), expected)
  assert.deepEqual(visible.selection, [{ id: '2:1' }])
  for (const basePageId of ['1:3', null, 'I1:1;2:2', 1]) {
    await assert.rejects(read(figma, { ...request, basePageId }))
  }
  await assert.rejects(read(figma, { ...request, target: base.id }))
  figma.root.children.push(base)
  await assert.rejects(read(figma, request))
})

test('a pinned index rejects target, document and view drift during hidden page loading', async () => {
  for (const change of [
    (figma, page) => { page.removed = true }, (figma, page) => { page.name += '!' },
    figma => { figma.root.children.reverse() }, figma => { figma.fileKey = 'AnotherFile' },
    figma => { figma.currentPage.selection = [] }, figma => { figma.viewport.zoom++ },
    (figma, page) => { figma.currentPage = page }
  ]) {
    const { figma } = fixture()
    const page = figma.root.children[1]
    page.loadAsync = async () => change(figma, page)
    await assert.rejects(read(figma, { kind: 'index', basePageId: page.id }))
  }
})

test('the staged browser reader forwards guards for the reference and pinned index', async () => {
  const { figma, text } = fixture()
  const staged = runInNewContext(readers(true).observe, { transport: {} })
  const guards = []
  for (const request of [layersRead, { kind: 'index', basePageId: figma.currentPage.id }]) {
    await staged(figma, request, undefined, guard => guards.push(guard))
  }
  guards.forEach(guard => guard())
  text.characters += '!'
  figma.currentPage.children[0].name += '!'
  assert.throws(guards[0], /reference-changed/)
  assert.throws(guards[1], /index-changed/)
})

test('text reads avoid visual getters and preserve order, Unicode and empty strings', async () => {
  const { figma, frame, calls } = fixture()
  Object.defineProperty(frame, 'fills', { get() { throw new Error('Visual access') } })
  const before = JSON.stringify(figma)
  const result = await read(figma, textRead)
  assert.deepEqual(verify(textRead, result), { data: { ...textRead, texts: [
    { id: 'I2:2;3:4', characters: 'Hello, 世界' }, { id: '2:3', characters: '' }
  ] } })
  assert.equal(JSON.stringify(figma), before)
  assert.deepEqual(calls, ['load'])
  assert.throws(() => verify(textRead, { ...result, texts: [result.texts[0], result.texts[0]] }), /duplicate/)
  assert.throws(() => verify(textRead, { ...result, texts: [{ id: '1:1', characters: '', x: 3 }] }), /fields/)
})

test('render matches a separate layer observation and exports exactly once', async () => {
  const { figma, calls } = fixture()
  const before = JSON.stringify(figma)
  const { data } = verify(layersRead, await read(figma, layersRead))
  assert.deepEqual(data.layers.map(n => n.parentId), [null, '2:1', '2:2', '2:1'])
  assert.equal(data.layers[2].fontSize, 'MIXED')
  assert.equal(data.layers[2].segments[1].fontSize, 12)
  const result = verify(renderRead, await read(figma, renderRead))
  assert.deepEqual(result, { data: { ...renderRead, layers: data.layers }, png })
  assert.deepEqual(calls, ['load', 'load', { format: 'PNG', constraint: { type: 'SCALE', value: 1 }, useAbsoluteBounds: true }])
  assert.equal(JSON.stringify(figma), before)
})

test('rejects unknown requests, scripts, invalid targets and oversized subtrees', async () => {
  const { figma, frame, calls } = fixture()
  for (const request of [
    { kind: 'write' }, { ...textRead, script: 'ignored' }, { kind: 'index', target: '2:1' },
    { kind: 'layers' }, { ...renderRead, target: '../file' }, { ...layersRead, target: '8:8' }
  ]) await assert.rejects(read(figma, request), /read|target/)
  assert.deepEqual(calls, [])
  frame.children = Array(10000)
  await assert.rejects(read(figma, textRead), /limit/)
  frame.children = []
  frame.removed = true
  await assert.rejects(read(figma, layersRead), /target/)
})

test('fails on operator takeover or render drift without restoring the operator’s view', async () => {
  for (const change of [
    ({ figma }) => { figma.currentPage.selection = [] },
    ({ figma }) => { figma.viewport.center.x += 1 },
    ({ figma }) => { figma.currentPage = figma.root.children[1] },
    ({ figma }) => { figma.root.name = 'Switched' },
    ({ frame }) => { frame.children.reverse() },
    ({ text }) => { text.characters = 'Changed' },
    ({ frame }) => { frame.parent = { id: '8:1', type: 'PAGE' } }
  ]) {
    const doc = fixture()
    let after
    doc.frame.exportAsync = async () => { change(doc); after = JSON.stringify(doc.figma); return png }
    await assert.rejects(read(doc.figma, renderRead), /changed/)
    assert.equal(JSON.stringify(doc.figma), after)
  }
  const { figma, frame } = fixture()
  frame.parent.loadAsync = async () => { figma.viewport.zoom = 1.25 }
  await assert.rejects(read(figma, textRead), /changed/)
  assert.equal(figma.viewport.zoom, 1.25)
})

test('independent checker refuses invalid scope, broken preorder, corrupt layers and extra output', async () => {
  const { figma } = fixture()
  const result = await read(figma, layersRead)
  const [a, b, c, d] = result.layers
  for (const layers of [
    [], [b], [{ ...a, parentId: '0:1' }], [a, a], [a, c], [a, b, d, c],
    [a, { ...b, width: -1 }], [a, { ...b, x: Infinity }], [a, { ...d, characters: false }]
  ]) assert.throws(() => verify(layersRead, { ...result, layers }))
  assert.throws(() => verify(textRead, result), /kind/)
  assert.throws(() => verify(layersRead, { ...result, target: '2:4' }), /target/)
  assert.throws(() => verify(layersRead, { ...result, png: '' }), /fields/)
})

test('PNG checks reject bad CRCs, missing chunks, dimension mismatches and extra bytes', async () => {
  const { figma, frame } = fixture()
  const result = await read(figma, renderRead)
  const corrupt = Buffer.from(pixels)
  corrupt[8] ^= 1
  for (const bytes of [
    Buffer.concat([signature, header, corrupt, end]), Buffer.concat([signature, header, end]),
    Buffer.concat([signature, header, header, pixels, end]), Buffer.concat([png, end]), png.subarray(0, -3)
  ]) assert.throws(() => verify(renderRead, { ...result, png: bytes.toString('base64') }), /PNG/)
  assert.throws(() => verify(renderRead, { ...result, png: result.png + ' ' }), /PNG/)
  result.layers[0].height = 2
  assert.throws(() => verify(renderRead, result), /dimensions/)
  frame.exportAsync = async () => ({ length: 12 * 1024 * 1024 + 1 })
  await assert.rejects(read(figma, renderRead), /PNG size/)
})
