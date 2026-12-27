import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { inspectDrafts } from '../bridge/inspect-drafts.mjs'
import { fixture, page, markInstance } from '../examples/last-light/fixture.mjs'
import { verifyDrafts } from '../src/verify-drafts.mjs'

// A new plugin sandbox has no access to the writer's functions or state.
const inspect = runInNewContext('(' + inspectDrafts.toString() + ')')
const read = async (figma, request) => JSON.parse(JSON.stringify(await inspect(figma, request)))

function setup() {
  const figma = fixture()
  const [reference, component] = figma.currentPage.children
  const calls = []
  const title = Object.assign(Object.create({
    get fontSize() { return Symbol('mixed') },
    get autoRename() { return true },
    get hasMissingFont() { return false }
  }), {
    type: 'TEXT', name: 'Title', characters: 'One', x: 0, y: 0, width: 2, height: 3,
    getStyledTextSegments() { return [{ characters: this.characters, fontSize: 12 }] }
  })
  const mark = markInstance(component, 'Override', 3, 2)
  Object.assign(mark.children[0], { width: 3, height: 1, hasMissingFont: false })
  mark.componentProperties = {}
  function frame(name, children) {
    return {
      name, type: 'FRAME', x: 0, y: 0, width: 8, height: 5, children,
      async exportAsync(options) {
        calls.push([name, JSON.parse(JSON.stringify(options))])
        return reference.exportAsync.call(this)
      }
    }
  }
  const a = frame('First', [title, mark])
  const b = frame('Second', [])
  const draft = page(3, 'Alternatives', [b, { type: 'FRAME', name: 'Another' }, a], figma.root)
  draft.loadAsync = async () => { calls.push('load') }
  figma.root.children.push(draft)
  const request = { pageId: draft.id, frameIds: [a.id, b.id] }
  return { figma, draft, a, b, title, mark, component, calls, request }
}

test('a fresh plugin reads editable cross-page evidence without switching pages or flattening overrides', async () => {
  const { figma, calls, request, a, b, title, component } = setup()
  const before = JSON.stringify(figma)
  const wire = await read(figma, request)
  const { data, pngs } = verifyDrafts(request, wire)
  const options = { format: 'PNG', constraint: { type: 'SCALE', value: 1 }, useAbsoluteBounds: true }
  assert.deepEqual(calls, ['load', ['First', options], ['Second', options]])
  assert.equal(JSON.stringify(figma), before)
  assert.deepEqual(data.order, [b.id, a.id])
  assert.equal(data.pageName, 'Alternatives')
  assert.deepEqual(data.frames.map(frame => frame.id), [a.id, b.id])
  assert.deepEqual(pngs, wire.frames.map(frame => Buffer.from(frame.png, 'base64')))
  assert(data.frames.every(frame => !Object.hasOwn(frame, 'png')))
  const [root, heading, instance, text] = data.frames[0].layers
  assert.equal(root.parentId, null)
  assert.equal(heading.id, title.id)
  assert.equal(heading.fontSize, 'MIXED')
  assert.equal(heading.autoRename, true)
  assert.equal(heading.hasMissingFont, false)
  assert.equal(heading.segments[0].characters, title.characters)
  assert.equal(instance.mainComponentId, component.id)
  assert.equal(instance.overrides[0].id, text.id)
  assert.equal(text.parentId, instance.id)
  assert.equal(text.characters, 'Override')
})

test('manually named text keeps the shape of archived draft receipts', async () => {
  const { figma, title, request } = setup()
  Object.defineProperty(title, 'autoRename', { value: false })
  const wire = await read(figma, request)
  assert.equal(Object.hasOwn(wire.frames[0].layers[1], 'autoRename'), false)
  assert.doesNotThrow(() => verifyDrafts(request, wire))
})

test('a visible draft requires a separate original page and an unchanged live view', async () => {
  const { figma, draft, request, calls, a, b } = setup()
  const basePageId = figma.currentPage.id
  figma.currentPage = draft
  draft.selection = [a]
  for (const bad of [request, { ...request, basePageId: '9:3' }, { ...request, basePageId: draft.id }]) {
    await assert.rejects(read(figma, bad))
  }
  assert.deepEqual(calls, [])
  const result = await read(figma, { ...request, basePageId })
  assert.equal(verifyDrafts(request, result).data.pageId, draft.id)
  assert.equal(calls.includes('load'), false)
  const render = b.exportAsync
  b.exportAsync = async options => { draft.selection = [b]; return render.call(b, options) }
  await assert.rejects(read(figma, { ...request, basePageId }), /view changed/)
  assert.equal(figma.currentPage, draft)
  assert.deepEqual(draft.selection, [b])
})

test('rejects invalid scope, nonmembers and oversized drafts before exporting', async () => {
  const { request, figma, a, calls, title } = setup()
  for (const bad of [
    { ...request, code: 'forbidden' }, { ...request, frameIds: [] },
    { ...request, frameIds: [a.id, a.id] }, { ...request, pageId: figma.currentPage.id },
    { ...request, frameIds: [title.id] }, { ...request, frameIds: ['I11:1;0:3'] },
    { ...request, frameIds: Array.from({ length: 9 }, (_, i) => '1:' + i) }
  ]) await assert.rejects(read(figma, bad))
  a.children = Array(10000)
  await assert.rejects(read(figma, request), /limit/)
  assert.ok(calls.every(entry => entry === 'load'))
})

test('rejects drift in earlier frames, instance link, order or operator context during export', async () => {
  for (const change of [
    ({ title }) => { title.characters = 'Late edit' },
    ({ draft }) => { draft.children.reverse() },
    ({ draft }) => { draft.name = 'Changed' },
    ({ a }) => { a.removed = true },
    ({ mark }) => { mark.overrides = [] },
    ({ mark }) => { mark.getMainComponentAsync = async () => null },
    ({ figma }) => { figma.currentPage.selection = [] },
    ({ figma }) => { figma.viewport.zoom++ },
    ({ figma, draft }) => { figma.currentPage = draft }
  ]) {
    const doc = setup()
    let after
    const render = doc.b.exportAsync
    doc.b.exportAsync = async function (options) {
      change(doc)
      after = JSON.stringify(doc.figma)
      return render.call(this, options)
    }
    await assert.rejects(read(doc.figma, doc.request), /changed/)
    assert.equal(JSON.stringify(doc.figma), after)
  }
  const { figma, draft, calls, request } = setup()
  draft.loadAsync = async () => { figma.viewport.center.y++ }
  await assert.rejects(read(figma, request), /view changed/)
  assert.deepEqual(calls, [])
})

test('independent verifier rejects wrong scope, cross-frame node reuse, malformed evidence and corrupt PNGs', async () => {
  const { figma, request } = setup()
  const wire = await read(figma, request)
  for (const change of [
    r => { r.unexpected = true },
    r => { r.pageId = '8:9' },
    r => { r.order[0] = r.order[1] },
    r => { r.order[0] = '9:9' },
    r => { r.frames.reverse() },
    r => { r.frames[1].name = 'Forged' },
    r => { r.frames[0].layers[1].id = r.frames[1].id },
    r => { r.frames[0].layers[3].parentId = r.frames[1].id },
    r => { r.frames[0].layers[2].parentId = r.frames[0].layers[1].id },
    r => { delete r.frames[0].layers[1].hasMissingFont },
    r => { r.frames[0].layers[1].autoRename = 'false' },
    r => { r.frames[0].layers[0].autoRename = true },
    r => { r.frames[0].layers[1].x = null },
    r => { delete r.frames[0].layers[2].mainComponentId },
    r => { r.frames[0].layers[2].mainComponentId = r.frames[0].layers[1].id },
    r => { r.frames[0].layers[2].overrides[0].overriddenFields = 'text' },
    r => { r.frames[1].width = r.frames[1].layers[0].width = 42 },
    r => { r.frames[0].png = r.frames[0].png.slice(0, -4) }
  ]) {
    const changed = structuredClone(wire)
    change(changed)
    assert.throws(() => verifyDrafts(request, changed), undefined, String(change))
  }
  assert.throws(() => verifyDrafts({ ...request, frameIds: ['3:4', '3:4'] }, wire))
  assert.throws(() => verifyDrafts({ ...request, script: 'x' }, wire))
  figma.root.children[2].children[0].exportAsync = async () => ({ length: 12 * 1024 * 1024 + 1 })
  await assert.rejects(read(figma, request), /PNG size/)
})

test('destination assembly refuses missing entries, crossed pages, duplicates and reordered tags', async () => {
  const { destinationStream } = await import('../src/evidence-transfer.mjs')
  const { figma, request } = setup()
  const { frames } = await read(figma, request)
  const pageId = request.pageId
  const spec = {id:pageId, name:'Alternatives'}
  const part = index => ({ pageId, index, total:2, frame:frames[index] })
  const ids = frames.map(f=>f.id)
  const dest = () => ({id:pageId, tags:ids.map(id=>({id})),draft:{pageId,order:ids,frames:ids}})
  for (const invalid of [{...part(1),pageId:'9:9'},part(0),{...part(1),total:3},{...part(1),frame:frames[0]}]) {
    const stream = destinationStream(spec)
    stream.add(part(0))
    assert.throws(()=>stream.add(invalid),/destination-changed/)
  }
  const stream = destinationStream(spec)
  stream.add(part(0))
  assert.throws(()=>stream.finish(dest(),{}),/destination-changed/)
  stream.reset()
  stream.add(part(0))
  stream.add(part(1))
  const d = dest()
  assert.throws(()=>stream.finish({...d,tags:d.tags.toReversed()},{}),/destination-changed/)
  stream.finish(d,d)
  assert.deepEqual(d.draft.frames,frames)
})
