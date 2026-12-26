import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { observe } from '../bridge/observe.mjs'
import { fixture, page } from '../examples/last-light/fixture.mjs'
import { verify } from '../src/verify.mjs'

// Use the serialized plugin function and the same JSON boundary as a live read.
const run = runInNewContext('(' + observe.toString() + ')')
const read = async (figma, request) => JSON.parse(JSON.stringify(await run(figma, request)))
const pins = (...targets) => ({ kind: 'sources', targets })
const children = { kind: 'children', target: '2:1' }

test('page discovery lists immediate children only and leaves the active page alone', async () => {
  const figma = fixture()
  const other = figma.root.children[1]
  let loads = 0
  other.loadAsync = async () => { loads++ }
  Object.defineProperty(other.children[0], 'children', {
    get() { throw Error('unnecessary descendant read') }
  })
  assert.deepEqual(verify(children, await read(figma, children)).data, {
    ...children, children: [{ id: '2:2', type: 'FRAME', name: 'Previous event' }]
  })
  const active = { ...children, target: '1:1' }
  const index = await read(figma, { kind: 'index' })
  assert.deepEqual(verify(active, await read(figma, active)).data.children, index.children)
  assert.equal(loads, 1)
  assert.equal(figma.currentPage.id, '1:1')
  await assert.rejects(read(figma, { ...children, target: '1:2' }), /page target/)
  await assert.rejects(read(figma, { ...children, script: '' }), /read scope/)
  other.loadAsync = async () => { other.name = 'Moved' }
  await assert.rejects(read(figma, children), /Page changed/)
  for (const bad of [
    { ...children, target: '1:1', children: [] },
    { ...children, children: [{ id: '2:1', type: 'FRAME', name: 'Duplicate' }] },
    { ...children, children: [{ id: '2:2', type: 'PAGE', name: 'Wrong type' }] },
    { ...children, children: [], extra: true }
  ]) assert.throws(() => verify(children, bad))
})

test('sources preserve request order, both overlapping pins, exact paths and values across pages', async () => {
  const figma = fixture()
  const before = JSON.stringify(figma)
  let loads = 0
  figma.root.children[1].loadAsync = async () => { loads++ }
  figma.currentPage.children[0].exportAsync = async () => assert.fail('sources do not render')
  const request = pins('2:3', '1:5', '2:2', '1:2')
  const { data } = verify(request, await read(figma, request))
  assert.equal(loads, 1)
  assert.deepEqual(data.sources.map(s => s.target), request.targets)
  assert.deepEqual(data.sources[1].path, [
    { id: '1:1', type: 'PAGE', name: 'Reference', index: 0 },
    { id: '1:2', type: 'FRAME', name: 'Reference poster', index: 0 },
    { id: '1:4', type: 'INSTANCE', name: 'Mark', index: 1 },
    { id: '1:5', type: 'TEXT', name: 'Name', index: 0 }
  ])
  assert.equal(data.sources[0].path[0].index, 1)
  assert.equal(data.sources[1].layers[0].characters, 'North Stair Observatory')
  for (const source of data.sources) {
    const expected = await read(figma, { kind: 'layers', target: source.target })
    assert.deepEqual(source.layers, expected.layers)
  }
  assert.equal(JSON.stringify(figma), before)
})

test('reading later pins rechecks earlier paths, snapshots and the operator view', async () => {
  for (const change of [
    (figma, poster) => { poster.children[0].characters += '!' },
    (figma, poster) => { poster.removed = true },
    (figma, poster) => { poster.name += '!' },
    (figma, poster) => { poster.children.reverse() },
    figma => { figma.currentPage.children.reverse() },
    figma => { figma.viewport.zoom = 0.75 },
    figma => { figma.currentPage.selection = [] },
    figma => { figma.currentPage = figma.root.children[1] }
  ]) {
    const figma = fixture()
    let changed
    figma.root.children[1].loadAsync = async () => {
      change(figma, figma.currentPage.children[0])
      changed = JSON.stringify(figma)
    }
    await assert.rejects(read(figma, pins('1:3', '2:2')), /changed|moved/)
    assert.equal(JSON.stringify(figma), changed)
  }
  const figma = fixture()
  figma.root.children[1].loadAsync = async () => { figma.root.children.reverse() }
  await assert.rejects(read(figma, pins('2:3')), /moved/)
})

test('malformed and duplicate pin requests fail before lookup and missing targets return no partial set', async () => {
  const figma = fixture()
  let calls = 0
  const lookup = figma.getNodeByIdAsync
  figma.getNodeByIdAsync = id => { calls++; return lookup(id) }
  for (const request of [
    pins(), pins('1:2', '1:2'), pins('foo'), pins(null), pins(...Array.from({ length: 17 }, (_, i) => '1:' + i)),
    { kind: 'sources', targets: '1:2' }, { ...pins('1:2'), target: '1:2' }, { ...pins('1:2'), code: '' }
  ]) {
    await assert.rejects(read(figma, request), /read scope/)
    assert.throws(() => verify(request, { kind: 'sources', sources: [] }))
  }
  assert.equal(calls, 0)
  for (const id of ['1:1', '0:0', '6:9']) {
    await assert.rejects(read(figma, pins('1:2', id)), /target/)
  }
})

test('independent verifier rejects altered paths, membership, order and conflicting overlapping evidence', async () => {
  const request = pins('1:2', '1:4', '1:3', '1:5', '2:3')
  const data = await read(fixture(), request)
  verify(request, data)
  for (const change of [
    list => list.pop(), list => list.reverse(), list => list.push(list[0]),
    ([a]) => { a.path[1].index = -1 },
    ([a]) => { a.path[1].type = 'TEXT' },
    ([a]) => { a.path[1].name = 'Changed' },
    ([a]) => { a.path[0].type = 'FRAME' },
    ([a]) => { a.path.pop() },
    ([a]) => { a.layers[1].parentId = null },
    ([a]) => { a.layers[1].characters += '!' },
    ([a]) => { a.layers.splice(2, 2) },
    ([a, b]) => { b.layers.pop() },
    ([a, b]) => { b.layers[0].overrides = [] },
    ([a, b]) => { b.path[1].id = '1:44' },
    ([a, b]) => { b.path[2].index = 0 },
    ([a, b]) => { b.path.unshift(a.path[0]) },
    list => { list.at(-1).path[0].index = 0 },
    list => { list.at(-1).layers[0].script = 'ignored' }
  ]) {
    const bad = structuredClone(data)
    change(bad.sources)
    assert.throws(() => verify(request, bad))
  }
})

test('source paths and total layer occurrences are bounded across the set', async () => {
  const figma = fixture()
  const many = { type: 'FRAME', name: 'Large', children: Array.from({ length: 9998 }, () =>
    ({ type: 'RECTANGLE', name: 'Tile' })) }
  figma.root.children.push(page(3, 'Scale', [many], figma.root))
  many.children[0].id = 'I3:3;1:4'
  const full = pins(...many.children.slice(0, 16).map(n => n.id))
  assert.equal(verify(full, await read(figma, full)).data.sources.length, 16)
  const request = pins('3:2', '1:3')
  const data = await read(figma, request)
  verify(request, data)
  await assert.rejects(read(figma, pins('3:2', '2:2')), /limit/)
  data.sources[0].layers.push({ ...data.sources[0].layers[1], id: '3:10005' })
  assert.throws(() => verify(request, data), /limit/)
  let deep = { type: 'RECTANGLE', name: 'Leaf' }
  for (let i = 0; i < 127; i++) deep = { type: 'FRAME', name: 'Level', children: [deep] }
  figma.root.children.push(page(4, 'Depth', [deep], figma.root))
  await assert.rejects(read(figma, pins('4:129')), /depth limit/)
  const maxPath = await read(figma, pins('4:128'))
  verify(pins('4:128'), maxPath)
  maxPath.sources[0].path.unshift(maxPath.sources[0].path[0])
  assert.throws(() => verify(pins('4:128'), maxPath), /path/)
})
