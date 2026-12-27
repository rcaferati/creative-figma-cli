import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { compare } from '../src/revision-evidence.mjs'
import { checkCapacity, checkSelection } from '../src/promotion-evidence.mjs'
import { protectedInk, roundedSourceInk } from '../src/verify-copy.mjs'
import { sameRaster } from '../src/pixel-diff.mjs'
import { digest } from '../src/local.mjs'
import { transfer } from '../bridge/transfer.mjs'
import { evidenceTransfer } from '../src/evidence-transfer.mjs'
import { checkedIndex } from '../src/one-shot.mjs'

function pngAt(point, level = 6) {
  function chunk(name, data) {
    const bytes = Buffer.alloc(12 + data.length)
    bytes.writeUInt32BE(data.length)
    bytes.write(name, 4)
    data.copy(bytes, 8)
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
    return bytes
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(100)
  header.writeUInt32BE(50, 4)
  header[8] = 8
  header[9] = 2
  const raw = Buffer.alloc(301 * 50)
  if (point) raw[301 * point[1] + 3 * point[0] + 1] = 255
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))])
}

const f = Math.fround
function shot(x, opacity = 1, point, shadow = 0, origin = 16384, inkWidth = 10 + 1 / 512, level = 6) {
  const box = { x: origin, y: 0, width: 100, height: 50 }
  const frame = { id: '1:1', parentId: null, layoutMode: 'NONE', type: 'FRAME', ...box,
    absoluteBoundingBox: box, absoluteRenderBounds: box, relativeTransform: [[1, 0, origin], [0, 1, 0]] }
  const geometry = { x: f(origin + x), y: 10, width: 12, height: 12 }
  const glyph = { id: '1:2', parentId: frame.id, name: 'Glyph', type: 'VECTOR', x, y: 10,
    width: 12, height: 12, opacity, absoluteBoundingBox: geometry,
    absoluteRenderBounds: { ...geometry, width: f(origin + x + inkWidth + shadow) - geometry.x },
    relativeTransform: [[1, 0, x], [0, 1, 10]] }
  return { data: { frames: [{ id: frame.id, width: 100, height: 50, layers: [frame, glyph] }] },
    scope: { view: {}, additional: [], reference: null }, reference: null, pngs: [pngAt(point, level)] }
}

const req = { frame: '1:1', node: '1:2' }
const opacity = { ...req, property: 'opacity', before: 1, value: f(0.5) }

test('identical decoded colors survive re-encoding while pinned file hashes remain exact', () => {
  const before = shot(2)
  const live = shot(2, 1, null, 0, 16384, 10, 0)
  live.data = structuredClone(before.data)
  const source = req.frame
  const pick = { source, pngHash: digest(before.pngs[0]) }
  const ctx = { request: { frameIds: [source] }, approved: before, plan: { picks: [pick] } }
  assert.notEqual(pick.pngHash, digest(live.pngs[0]))
  assert(sameRaster(before.pngs, live.pngs))
  checkSelection(ctx, live)
  assert(!sameRaster(before.pngs[0], pngAt([1, 1])))
  pick.pngHash = digest('wrong')
  assert.throws(() => checkSelection(ctx, live), /stale-source/)
})

test('single edits and lists use the same shadow region, controls and visibility rules', () => {
  const before = shot(2, 1, null, 20)
  const after = shot(2, 0.5, [27, 15], 20)
  assert.deepEqual(compare(opacity, before, after).pixels, compare([opacity], before, after).comparisons[0].pixels)
  assert.throws(() => compare(opacity, before, shot(2, 0.5, [50, 15], 20)), /unexpected-pixel-change/)
  assert.throws(() => compare(opacity, before, shot(2, 0.5, null, 20)), /no-visible-change/)
  const tiny = { ...opacity, value: f(0.9999) }
  assert.equal(compare(tiny, before, shot(2, tiny.value, null, 20)).pixels.changedPixels, 0)
  assert.throws(() => compare(tiny, before, before), /edit-mismatch/)
})

test('a moved layout at a float32 tie uses the same two-edge proof as a copy', () => {
  const step = 1 / 256
  const before = shot(0, 1, null, 0, 33500, 12)
  const after = shot(step, 1, [2, 15], 0, 33500, 12)
  const edit = { ...req, property: 'x', before: 0, value: step }
  after.data.frames[0].layers[1].absoluteRenderBounds.x = 33500
  assert.equal(compare([edit], before, after).comparisons[0].pixels.changedPixels, 1)
  after.data.frames[0].layers[1].absoluteRenderBounds.x -= step
  assert.throws(() => compare([edit], before, after), /unexpected-layer-change/)
})

test('only unrelated page titles may drift on a bound file', () => {
  const index = { pageId: '0:1', pages: ['Base', 'Reference', 'Unrelated'].map((name, i) => ({ id: '0:' + (i + 1), name })) }
  const ctx = { index, documentHash: digest('file'), plan: { page: 'New', sources: [{ path: [{ id: '0:2' }] }] } }
  const live = structuredClone(index)
  live.pages[2].name = 'Renamed'
  assert.deepEqual(checkedIndex(ctx, live), index)
  assert.notDeepEqual(checkedIndex({ ...ctx, documentHash: undefined }, live), index)
  live.pages[2].name = 'New'
  assert.notDeepEqual(checkedIndex(ctx, live), index)
  live.pages[1].name = 'Another reference'
  live.pages[2].name = 'Unrelated'
  assert.notDeepEqual(checkedIndex(ctx, live), index)
  live.pages.reverse()
  assert.notDeepEqual(checkedIndex(ctx, live), index)
})

test('a large evidence stream cannot issue earlier than its last part', async () => {
  const input = { value: 'a'.repeat(4 * 1024 * 1024 - 11) + '🐚'.repeat(9) }
  const receiver = evidenceTransfer(), calls = []
  const result = await transfer('authorize', input, async (route, data) => {
    const value = receiver('/' + route, JSON.parse(data), 'bound')
    calls.push([route, !!value.body])
    return value
  })
  assert.deepEqual(calls, [['part',false],['part',false],['authorize',true]])
  assert.deepEqual(result.body, input)
  const part = { route: 'complete', text: ' '.repeat(4 * 1024 * 1024), index: 0 }
  for (const [route, value, phase] of [
    ['/part', part, 'bound'], ['/part', { ...part, index: 2 }, 'bound'],
    ['/part', { ...part, index: 1 }, 'issued'], ['/part', { ...part, index: 1, route: 'authorize' }, 'bound'],
    ['/complete', { parts: 2, units: 5 }, 'bound'], ['/authorize', {}, 'bound']
  ]) {
    const receive = evidenceTransfer()
    receive('/part', part, 'bound')
    assert.throws(() => receive(route, value, phase), /unexpected-bridge-message/)
  }
})

test('preflight projects the next copy before allowing any destination to overflow', () => {
  const ctx = { plan: { picks: [{ source: '1:1' }] }, index: {}, reference: null }
  const frame = { id: '1:1', layers: Array(10000).fill({}) }
  const source = { draft: { frames: [frame] }, additional: [] }
  const captured = count => ({ source, destination: { draft: { frames: Array(count).fill(frame) } } })
  checkCapacity(ctx, captured(7))
  assert.throws(() => checkCapacity(ctx, captured(8)), /destination-full/)
  assert.throws(() => checkCapacity(ctx, captured(64)), /destination-full/)
})

test('stationary clipped frames require identical pixels, exact layout and compatible endpoint intervals', () => {
  const box = { x:27665, y:5031.2431640625, width:262, height:193.51319885253906 }
  const node = { id:'1:2', type:'FRAME', visible:true, opacity:1, isMask:false, clipsContent:true,
    cornerRadius:0, rotation:0, effects:[], strokes:[], fills:[{ type:'SOLID', visible:true, opacity:1 }],
    width:box.width, height:box.height, relativeTransform:[[1,0,0],[0,1,0]],
    absoluteBoundingBox:box, absoluteRenderBounds:{...box, height:193.513671875} }
  const scope = n => ({frames:[{id:'1:1',layers:[n]}]})
  const initial = scope(node), fresh = scope({...node, absoluteRenderBounds:box})
  const compare = (a,b,png=pngAt()) => protectedInk(a,b,[pngAt()],[png],'changed')
  assert.deepEqual(compare(initial,fresh),[node.id])
  assert.deepEqual(compare(fresh,initial),[node.id])
  assert.throws(() => roundedSourceInk(initial,fresh,[{source:'1:1'}]),/protected-state-changed/)
  assert.throws(() => compare(initial,fresh,pngAt([1,1])),/changed/)
  assert.throws(() => protectedInk(initial,fresh,[null],[null],'changed'),/changed/)
  for (const change of [{ clipsContent:false },{ rotation:1 },{ effects:[{}] },{ isMask:true }]) {
    assert.throws(() => compare(scope({...node,...change}),scope({...node,...change,absoluteRenderBounds:box})),/changed/)
  }
  for (const change of [{height:box.height+1}, {absoluteRenderBounds:{...box,height:193.51416015625}},
    {absoluteRenderBounds:{...box,y:box.y+1/2048}}]) {
    assert.throws(() => compare(fresh,scope({...node,...change})),/changed/)
  }
})

test('a centered stroke can round its opposing edges only with its native paint anchor and full pixels', () => {
  const node = { id:'1:2', type:'VECTOR', rotation:0, isMask:false, effects:[], visible:true,
    vectorPaths:[{data:'M 0 0 L 12 0'}], strokeAlign:'CENTER', strokeCap:'ROUND', strokes:[{}],
    strokeWeight:Math.fround(1.44), absoluteBoundingBox:{x:100,y:5254.5,width:12,height:0},
    absoluteRenderBounds:{x:100,y:5253.7802734375,width:12,height:1.439453125} }
  const next = {...node,absoluteRenderBounds:{...node.absoluteRenderBounds,y:5253.77978515625,height:1.4404296875}}
  const source = '1:1'
  const sample = n => ({data:{frames:[{id:source,layers:[n]}]},pngs:[pngAt()]})
  const approved = sample(node)
  const pick = { source, layerHash:digest(JSON.stringify(approved.data.frames[0])), pngHash:digest(approved.pngs[0]) }
  const ctx = { plan:{picks:[pick]}, approved, request:{frameIds:[source]} }
  assert.deepEqual(checkSelection(ctx,sample(next)),[node.id])
  assert.throws(() => roundedSourceInk(approved.data,sample(next).data,[pick]),/protected-state-changed/)
  assert.throws(() => checkSelection(ctx,{...sample(next),pngs:[pngAt([2,2])]}),/stale-source/)
  for (const change of [{strokeWeight:2},{vectorPaths:[]},{effects:[{}]},
    {absoluteRenderBounds:{...next.absoluteRenderBounds,height:1.44140625}}]) {
    assert.throws(() => checkSelection(ctx,sample({...next,...change})),/stale-source/)
  }
})

test('plain rectangle drift needs exact layout edges in an independent matching render', () => {
  const node = {id:'1:2', type:'RECTANGLE', rotation:0, isMask:false, visible:true,
    fills:[{visible:true}], strokes:[], effects:[],
    absoluteBoundingBox:{x:238.71499633789062,y:5125.95556640625,width:1.4500000476837158,height:11.600000381469727},
    absoluteRenderBounds:{x:238.71502685546875,y:5125.95556640625,width:1.45001220703125,height:11.60009765625}}
  const frame = n => ({frames:[{id:'1:1',layers:[n]}]})
  const next = {...node,absoluteRenderBounds:{...node.absoluteRenderBounds,x:238.71499633789062,width:1.4499969482421875}}
  const check = (a,b) => protectedInk(frame(a),frame(b),[pngAt()],[pngAt()],'changed')
  assert.deepEqual(check(node,next),[node.id])
  assert.deepEqual(check(next,node),[node.id])
  assert.throws(()=>check(node,{...next,absoluteRenderBounds:{...next.absoluteRenderBounds,x:238.71498107910156}}),/changed/)
  assert.throws(()=>check(node,{...next,opacity:0.5}),/changed/)
})

import { compareScope } from '../src/verify-copy.mjs'
import { rasterDigest } from '../src/pixel-diff.mjs'
import { stagedTransfer, limits } from '../bridge/transfer.mjs'

test('protected sibling measurements use independent scale-one pixels on every observation', async () => {
  const measure = async (width, image, change = {}) => {
    const frame = shot(2, 1, null, 0, 16384, width).data.frames[0]
    const [root, path] = frame.layers
    root.name = 'Sibling'
    Object.assign(path, { vectorPaths:[{data:'M 0 0 L 12 0'}] }, change)
    const result = { additional:[{kind:'layers',target:frame.id,layers:frame.layers}],
      additionalImages:[image.toString('base64')] }
    const receive = evidenceTransfer({ captures:'read' })
    const { body } = await transfer('complete',{result},async (route,text) =>
      receive('/'+route,JSON.parse(text),'bound'))
    return body.result
  }
  const saved = await measure(10, pngAt())
  const later = await measure(10 + 1/512, pngAt(null,0))
  assert.deepEqual(saved.additionalInk,[rasterDigest(pngAt())])
  assert.deepEqual(compareScope(saved,later),[req.node])
  assert.deepEqual(compareScope({additional:saved.additional},saved),[])
  assert.throws(()=>compareScope(saved,{additional:later.additional}),/protected-state-changed/)
  for (const altered of [
    await measure(10,pngAt([1,2])), await measure(10+1/512,pngAt(),{opacity:0.1}),
    await measure(11,pngAt()), { ...later, additional:[] }
  ]) assert.throws(()=>compareScope(saved,altered),/protected-state-changed/)
  const before = shot(2), after = shot(2,0.5,[7,15])
  Object.assign(before.scope,saved)
  Object.assign(after.scope,later)
  assert.deepEqual(compare(opacity,before,after).roundedSiblingInk,[req.node])
  after.scope.additional[0].layers[1].opacity = 0.4
  assert.throws(()=>compare(opacity,before,after),/scope-changed/)
})

test('the observer binds a separate draft to the same complete snapshot, including discovery', async () => {
  const send = (wire, calls) => async (route, text) => {
    calls.push(route)
    return wire('/'+route, JSON.parse(text),'bound')
  }
  for (const transport of [transfer, (await import('node:vm')).runInNewContext(stagedTransfer)]) {
    for (const nested of [true,false]) {
      const draft = {pageId:'1:2',frames:[{data:'a'.repeat(limits.part)}]}
      const input = {result:nested ? {draft,checkpoint:'id'} : draft,state:{append:{trees:[]}}}
      const calls = []
      const output = await transport('complete',input,send(evidenceTransfer({batch:true}),calls))
      assert.deepEqual(output.body,input)
      assert.deepEqual(calls,['part','part','batch','complete'])
    }
  }
})

test('missing, crossed, oversized and untrusted side transfers fail closed', async () => {
  const draft = {pageId:'1:2',frames:[]}
  const message = {state:{append:{trees:[]}},result:{batch:'1:2'}}
  const fail = /unexpected-bridge-message|invalid-draft-frames/
  assert.throws(()=>evidenceTransfer()('/batch',draft,'bound'),fail)
  assert.throws(()=>evidenceTransfer({batch:true})('/complete',message,'bound'),fail)
  assert.throws(()=>evidenceTransfer()('/complete',{result:{additionalInk:[]}},'bound'),fail)
  assert.throws(()=>evidenceTransfer({captures:'read'})('/complete',{result:{witnesses:1}},'bound'),fail)
  for (const next of [['/batch',draft,'bound'],['/complete',message,'issued'],
    ['/complete',{...message,result:{batch:'2:2'}},'bound'],['/authorize',{},'bound']]) {
    const receiver=evidenceTransfer({batch:true})
    receiver('/batch',draft,'bound')
    assert.throws(()=>receiver(...next),fail)
  }
  const huge = { ...draft,frames:[{s:'x'.repeat(limits.frame)}] }
  await assert.rejects(transfer('complete',{...message,result:huge},()=>assert.fail('sent')),/payload-too-large/)
})
