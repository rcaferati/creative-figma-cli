import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { digest } from '../src/local.mjs'
import { once } from '../src/plan.mjs'
import { pixelDiff } from '../src/pixel-diff.mjs'
import { checkSelection, comparePromotion, hash, renderProof, roundedSourceInk } from '../src/promotion-evidence.mjs'
import { compareObservation, recordWriterView, save } from '../src/revision-evidence.mjs'
import { verifyCopy, verifyRenderedCopy } from '../src/verify-copy.mjs'
import { temporaryHome } from './support/home.mjs'

function chunk(name, payload) {
  const data = Buffer.alloc(payload.length + 12)
  data.writeUInt32BE(payload.length)
  data.write(name, 4)
  payload.copy(data, 8)
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4)
  return data
}

// A vertical boundary at x=500. The blue channel is flat across it.
function png(changes, height, alpha = 255, left = [176,96,24,alpha]) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1000)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const line = Buffer.alloc(4001)
  line.fill(Buffer.from(left), 1, 2001)
  line.fill(Buffer.from([24, 32, 24, alpha]), 2001)
  const scanlines = Buffer.alloc(line.length * height, line)
  for (const [y, value = [40, 40, 24, alpha], x = 500] of changes) {
    scanlines.set(value, y * line.length + 1 + x * 4)
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0))])
}

function inputs(changes, { height = 400, alpha, x = 1024 } = {}) {
  function frame(id, x) {
    return { id, width: 1000, height, layers: [{ id, type: 'FRAME', x, y: 0, parentId: null }] }
  }
  return [frame('1:1', 0), frame('2:1', x), { x, y: 0 }, png([], height, alpha), png(changes, height, alpha)]
}

test('translated copies retain exact counts and disclose sparse opaque edge variation', () => {
  const args = inputs([[1], [2], [201], [399]])
  const { pixels } = verifyRenderedCopy(...args)
  assert.deepEqual(pixels.renderEvidence, { classification: 'bounded-edge', changedPixels: 4,
    totalPixels: 400000, maxChannelDelta: 16, pixelLimit: 4 })
  assert.equal(pixels.changedPixels, 4)
  assert.deepEqual(pixelDiff(args[3], args[4], { x: 0, y: 0, width: 1, height: 1 }), {
    changedPixels: 4, outsidePixels: 4, bounds: { x: 500, y: 1, width: 1, height: 399 }
  })
  args[1].layers[0].opacity = 0.9
  assert.throws(() => verifyRenderedCopy(...args, { reportMismatch: true }), /copy-layer-mismatch/)
})

test('same-origin, flat, transparent, clustered and over-limit changes fail the render proof', () => {
  for (const args of [
    inputs([[3]], { x: 0 }),
    inputs([[3, [25, 32, 24, 255], 501]]),
    inputs([[3, [24, 32, 25, 255]]]),
    inputs([[3, [24, 32, 24, 254]]]),
    inputs([[3]], { alpha: 0 }),
    inputs([[3, [41, 32, 24, 255]]]),
    inputs([[1], [2], [3]]),
    inputs([[1], [5], [9], [13], [17]]),
    inputs([[1]], { height: 99 })
  ]) {
    assert.throws(() => verifyRenderedCopy(...args), /copy-pixels-mismatch/)
    const { renderEvidence } = verifyRenderedCopy(...args, { reportMismatch: true }).pixels
    assert.equal(renderEvidence.classification, 'mismatch')
  }
})

test('the absolute limit still applies when the frame could allow more than 64 changes', () => {
  const args = inputs(Array.from({ length: 65 }, (_, i) => [i * 4]), { height: 6500 })
  const { renderEvidence } = verifyRenderedCopy(...args, { reportMismatch: true }).pixels
  assert.deepEqual(renderEvidence, { classification: 'mismatch', changedPixels: 65,
    totalPixels: 6500000, maxChannelDelta: 16, pixelLimit: 64 })
})


// A small rounded offset under a large parent translation. No difference in
// local coordinates or editable fields is permitted by the layer check.
function inkPair(changes, { x = 16384, left = 500.1, height = 400, alpha = 255 } = {}) {
  const args = inputs(changes, { x, height, alpha })
  for (const frame of args.slice(0, 2)) {
    const root = frame.layers[0], local = Math.fround(left)
    const bounds = { x:Math.fround(root.x + local), y:10, width:20, height:height-20 }
    frame.layers.push({ id:frame.id.split(':')[0]+':2', type:'RECTANGLE', parentId:frame.id,
      x:local, y:10, width:20, height:height-20, rotation:0, visible:true, opacity:1, isMask:false,
      relativeTransform:[[1,0,local],[0,1,10]], effects:[], strokes:[],
      fills:[{type:'SOLID', opacity:1, visible:true}], absoluteBoundingBox:bounds, absoluteRenderBounds:bounds })
  }
  return args
}

const trace = Array.from({length:24}, (_, i) => [i+20, [46,41,24,255]])
test('a thin edge requires a matching translated child and retains the full pixel count', () => {
  const args = inkPair(trace)
  const proof = verifyRenderedCopy(...args).pixels.renderEvidence
  assert.deepEqual(proof, {classification:'bounded-edge', method:'translated-ink',
    changedPixels:24, totalPixels:400000, maxChannelDelta:22, pixelLimit:97, coverage:528})
  assert.throws(() => verifyRenderedCopy(...args, { translatedInk:false }), /copy-pixels-mismatch/)
  args[1].layers[1].x += 1/1024
  assert.throws(() => verifyRenderedCopy(...args), /copy-layer-mismatch/)
})

test('rounded geometry cannot excuse off-layer, flat, dense, oversized, transparent or recoloured pixels', () => {
  for (const args of [
    inkPair(trace, { x:0 }), inkPair(trace, { x:1024 }), inkPair(trace, { left:500 }),
    inkPair(trace, { left:520.1 }), inkPair(trace, { alpha:254 }),
    inkPair([...trace, [50, [46,41,24,255], 510]]),
    inkPair([...trace, [25, [46,41,24,255], 501]]),
    inkPair([...trace, [80, [60,41,24,255]]]),
    inkPair([...trace, [80, [46,41,24,250]]]),
    inkPair([...trace, [80, [46,41,29,255]]]),
    inkPair(Array.from({length:99}, (_, i) => [i+20])),
    inkPair(Array.from({length:80}, (_, i) => [i+20, [50,41,24,255]]))
  ]) assert.throws(() => verifyRenderedCopy(...args), /copy-pixels-mismatch/)
  for (const props of [{visible:false}, {opacity:0}, {effects:[{type:'BLUR'}]}]) {
    const args = inkPair(trace)
    for (const frame of args.slice(0,2)) Object.assign(frame.layers[1],props)
    assert.throws(() => verifyRenderedCopy(...args), /copy-pixels-mismatch/)
  }
})

test('the streaming reader applies the same translated ink proof across scanlines', () => {
  const result = verifyRenderedCopy(...inkPair(trace, {height:2200}))
  assert.equal(result.pixels.renderEvidence.method, 'translated-ink')
  assert.equal(result.pixels.changedPixels, trace.length)
})

function strokedPair(changes, data = 'M 0 0 L 0 380 L 20 380', props = {}) {
  const args = inkPair(changes)
  for (const frame of args.slice(0,2)) Object.assign(frame.layers[1], {
    type:'VECTOR', vectorPaths:[{data}], fills:[], strokes:[{type:'SOLID',visible:true,opacity:1}],
    strokeAlign:'CENTER', strokeWeight:1, ...props
  })
  return args
}

test('a long antialiased stroke needs the same real segment under the pixels in both renders', () => {
  const run = Array.from({length:150}, (_, i) => [20+i, [46,41,24,255]])
  const args = strokedPair(run)
  const proof = verifyRenderedCopy(...args).pixels.renderEvidence
  assert.equal(proof.method,'translated-stroke')
  assert.equal(proof.pathPixels,run.length)
  assert.equal(proof.pathCoverage,run.length*22)
  for (const invalid of [
    strokedPair(run, 'M 0 0 L 20 0 L 20 380'),
    strokedPair(run, 'M 0 0 L 0 12 L 20 380'),
    strokedPair(run, 'M 0 0 C 10 40 10 100 0 380'),
    strokedPair(run, undefined, {dashPattern:[4,6]}),
    strokedPair(run, undefined, {strokeWeight:20}),
    strokedPair([...run, [24, [46,41,24,255],501], [25, [46,41,24,255],501]])
  ]) assert.throws(() => verifyRenderedCopy(...invalid), /copy-pixels-mismatch/)
})

test('a dim edge needs the same translucent rectangle above the rounded artwork', () => {
  const changes = Array.from({length:15}, (_, i) => [i+20, [27,35,24,255]])
  const args = strokedPair(changes)
  args[3] = png([],400,255,[42,50,24,255])
  args[4] = png(changes,400,255,[42,50,24,255])
  assert.throws(() => verifyRenderedCopy(...args), /copy-pixels-mismatch/)
  const cover = inkPair([], {left:490.1})
  for (let i = 0; i < 2; i++) {
    const overlay = cover[i].layers[1]
    overlay.id = (i+1) + ':3'
    Object.assign(overlay, {opacity:.7, cornerRadius:0, blendMode:'NORMAL'})
    overlay.fills[0].blendMode = 'NORMAL'
    args[i].layers.push(overlay)
  }
  assert.equal(verifyRenderedCopy(...args).pixels.renderEvidence.method,'translated-ink')
  for (const frame of args.slice(0,2)) frame.layers[2].opacity = 1
  assert.throws(() => verifyRenderedCopy(...args), /copy-pixels-mismatch/)
})

test('a 2x2 group needs two independent crossing strokes in the same neighbourhood', () => {
  const changes = [20,21].flatMap(y => [[y, [160,88,24,255],499],[y]])
  const args = inkPair(changes,{left:490.1})
  for (let i = 0; i < 2; i++) {
    const node = args[i].layers[1]
    Object.assign(node,{type:'VECTOR', strokeWeight:1, strokeAlign:'CENTER', strokes:node.fills,
      fills:[], vectorPaths:[{data:'M 9.9 0 L 9.9 380'}]})
    const sibling = structuredClone(node)
    sibling.id = (i+1) + ':3'
    args[i].layers.push(sibling)
  }
  assert.throws(() => verifyRenderedCopy(...args), /copy-pixels-mismatch/)
  for (const f of args.slice(0,2)) f.layers[2].vectorPaths[0].data = 'M 0 11 L 20 11'
  assert.equal(verifyRenderedCopy(...args).pixels.renderEvidence.method,'translated-stroke')
  for (const f of args.slice(0,2)) f.layers[2].vectorPaths[0].data = 'M 0 90 L 20 90'
  assert.throws(() => verifyRenderedCopy(...args), /copy-pixels-mismatch/)
})

const picks = [{ source: '1:1' }]
const step = 2 ** -13 // One float32 step at x=1024

for (const resident of [false, true]) for (const drift of [false,true]) {
  test(`promotion rechecks source ink across views, resident=${resident}, preflight drift=${drift}`, t => {
    const { root: dir, cleanup } = temporaryHome('cf-ink-')
    t.after(cleanup)
    const operation = randomUUID(), parentOperation = randomUUID()
    const image = png([], 400)
    const index = { pages: [], children: [] }
    const view = { page: '0:1', center: { x: 0, y: 0 }, selection: [], zoom: 1 }
    const scope = { index, parentOperation, view, additional: [], reference: null, destination: null }
    const plan = { operation, action: 'promote', parentOperation, referenceId: null, pageId: '1:0',
      destination: { name: 'Canon', hash: hash(null) },
      picks: [{ source: '1:1', x: 1024, y: 0, pngHash: digest(image) }] }
    function frame(prefix) {
      const id = prefix + ':1', name = 'Cover'
      return { id, name, width: 1000, height: 400, layers: [
        { id, name, type: 'FRAME', parentId: null, x: 1024, y: 0, width: 1000, height: 400 },
        { id: prefix + ':2', name: 'Ink', type: 'RECTANGLE', parentId: id, x: 0, y: 0, width: 32, height: 16,
          absoluteRenderBounds: { x: 1024, y: 0, width: 32, height: 16 } }
      ] }
    }
    const before = { scope, data: { pageId:plan.pageId, order:['1:1'], frames: [frame(1)] }, pngs: [image], reference: null }
    plan.order = before.data.order
    plan.registered = []
    const ctx = { dir, plan, index, registered: [], request: { frameIds: ['1:1'] }, approved: before }
    const approved = structuredClone(before.data)
    const original = approved.frames[0]
    if (drift) original.layers[1].absoluteRenderBounds.x -= step
    plan.picks[0].layerHash = hash(original)
    ctx.approved = { ...before, data: approved }
    once(dir, 'issued.json', { operation, documentResident: resident, before: save(join(dir, 'before'), before) })
    const destination = { id: '2:0', name: 'Canon', stamp: operation, tags: [{ id: '2:1', operation, source: '1:1' }],
      draft: { pageId: '2:0', pageName: 'Canon', order: ['2:1'], frames: [{ ...frame(2), png: image.toString('base64') }] } }
    const ack = { destination: { id: '2:0', name: 'Canon' }, copies: [{ source: '1:1', copy: '2:1' }] }
    once(dir, 'promoted.json', ack)
    recordWriterView(ctx, ack, view)
    const sample = { ...before, data: structuredClone(before.data), scope: { ...scope, destination } }
    const baseline = 'after-' + randomUUID(), directory = join(dir, baseline)
    const afterHash = save(directory, sample)
    const observe = prior => compareObservation(ctx, before, sample, prior,
      (a, b) => comparePromotion(ctx, a, b))
    once(directory, 'verified.json', { operation, parentOperation, directory, afterHash, status: 'verified', ...observe() })
    const ink = sample.data.frames[0].layers[1].absoluteRenderBounds
    if (!drift) for (const zoom of [1, 2]) {
      sample.scope.view = { ...view, zoom }
      ink.x = 1024 + step
      assert.deepEqual(observe(baseline).roundedSourceInk, ['1:2'])
      ink.x += step
      assert.throws(() => observe(baseline), /protected-state-changed/)
      ink.x = 1024
      const layer = destination.draft.frames[0].layers[1]
      layer.id = '2:3'
      assert.throws(() => observe(baseline), /protected-state-changed/)
      layer.id = '2:2'
      assert.equal(observe(baseline).roundedSourceInk, undefined)
    }
    if (!drift) return
    // The approved tree can also predate the first live observation.
    // Preserve its original hash and independently reconstruct both reads.
    sample.scope.view = view
    assert.deepEqual(checkSelection(ctx, before), ['1:2'])
    assert.deepEqual(observe().roundedSourceInk, ['1:2'])
    const second = 'after-' + randomUUID()
    const pair = [{ receipt:baseline, afterHash }, {receipt:second, afterHash:save(join(dir,second),sample)}]
    const audit = () => renderProof(dir, plan, ack, scope, pair)
    assert.throws(audit)
    once(dir, 'approved-1.json', original)
    assert.deepEqual(audit().roundedSourceInk, ['1:2'])
    ink.x += step
    assert.throws(() => observe(), /stale-source/)
    ink.x -= step
    assert.throws(() => checkSelection(ctx, {...before, pngs:[png([[5]],400)]}), /stale-source/)
    original.layers[1].opacity = .8
    assert.throws(() => checkSelection(ctx, before), /stale-source/)
    plan.picks[0].layerHash = hash(original)
    assert.throws(audit, /stale-source/)
  })
}

function sourceFrames() {
  function frame(prefix) {
    const id = prefix + ':1'
    const box = { x: 1024, y: -640, width: 32, height: 16 }
    const layers = ['FRAME', 'VECTOR', 'RECTANGLE', 'ELLIPSE', 'TEXT'].map((type, i) => ({
      id: prefix + ':' + (i + 1), type, parentId: i ? id : null, opacity: 1,
      absoluteBoundingBox: { ...box }, absoluteRenderBounds: { ...box },
      ...(type === 'VECTOR' && { vectorPaths: [{ windingRule: 'NONZERO', data: 'M0 0L32 16' }] })
    }))
    return { id, layers }
  }
  return { frames: [frame(1), frame(2)] }
}

test('one float32 step of computed source ink is disclosed for selected shapes only', () => {
  const original = sourceFrames()
  const observed = structuredClone(original)
  assert.deepEqual(roundedSourceInk(original, observed, picks), [])
  const layers = observed.frames[0].layers
  layers[1].absoluteRenderBounds.x += step
  layers[2].absoluteRenderBounds.width -= step
  layers[3].absoluteRenderBounds.y -= step / 2
  const before = structuredClone(observed)
  assert.deepEqual(roundedSourceInk(original, observed, picks), ['1:2', '1:3', '1:4'])
  assert.deepEqual(observed, before)
  assert.deepEqual(original, sourceFrames())
})

test('source ink cannot hide other changes or relax unselected shapes', () => {
  for (const mutate of [
    data => { data.frames[1].layers[1].absoluteRenderBounds.x += step },
    data => { data.frames[0].layers[0].absoluteRenderBounds.x += step },
    data => { data.frames[0].layers[4].absoluteRenderBounds.x += step },
    data => { data.frames[0].layers[1].absoluteBoundingBox.x += step },
    data => { data.frames[0].layers[1].opacity = 0.9 },
    data => { data.frames[0].layers[1].vectorPaths[0].data = 'M1 0L32 16' },
    data => { data.frames[0].layers.pop() },
    data => { data.frames[0].id = '9:1' },
    data => { data.frames.reverse() }
  ]) {
    const original = sourceFrames()
    const observed = structuredClone(original)
    observed.frames[0].layers[1].absoluteRenderBounds.x += step
    mutate(observed)
    assert.throws(() => roundedSourceInk(original, observed, picks), /protected-state-changed/)
  }
  const original = sourceFrames()
  original.frames[0].layers[1].vectorPaths = []
  const observed = structuredClone(original)
  observed.frames[0].layers[1].absoluteRenderBounds.x += step
  assert.throws(() => roundedSourceInk(original, observed, picks), /protected-state-changed/)
})

test('computed ink requires valid float32 boxes and bounds both edges and size', () => {
  for (const [start, end] of [
    [{}, { x: 1024 + 2 * step, width: 32 - step }], // near edge
    [{}, { x: 1024 + step, width: 32 + step }], // far edge
    [{}, { y: -640 + step }], // the y scale is smaller
    [{ x: 8192 }, { x: 8192 + 1 / 1024 }], // absolute cap
    [{ x: 4096 }, { x: 4096 - 1 / 2048, width: 32 + 1 / 1024 }], // edges pass, size fails
    [{}, { x: 1024 + step / 2 }],
    [{}, { height: Infinity }],
    [{}, { x: NaN }],
    [{ width: 2 ** -20 }, { width: 0 }],
    [{ height: 2 ** -20 }, { height: -(2 ** -20) }],
    [{}, { extra: 0 }]
  ]) {
    const original = sourceFrames()
    Object.assign(original.frames[0].layers[2].absoluteRenderBounds, start)
    const observed = structuredClone(original)
    Object.assign(observed.frames[0].layers[2].absoluteRenderBounds, end)
    assert.throws(() => roundedSourceInk(original, observed, picks), /protected-state-changed/)
    assert.throws(() => roundedSourceInk(observed, original, picks), /protected-state-changed/)
  }
})

test('high-coordinate source ink can round by one float32 step only with matching pinned geometry', () => {
  const original = sourceFrames()
  const [vector, , ellipse] = original.frames[0].layers.slice(1)
  for (const node of [vector, ellipse]) {
    node.absoluteBoundingBox.x = 9859
    node.absoluteRenderBounds.x = 9859
  }
  const seen = structuredClone(original)
  const one = 1 / 1024
  const [v, , e] = seen.frames[0].layers.slice(1)
  v.absoluteRenderBounds.width -= one
  e.absoluteRenderBounds.x -= one
  e.absoluteRenderBounds.width += one
  assert.deepEqual(roundedSourceInk(original, seen, picks), ['1:2','1:4'])
  assert.deepEqual(roundedSourceInk(seen, original, picks), ['1:2','1:4'])
  for (const change of [
    n => { n.absoluteRenderBounds.x -= one },
    n => { n.absoluteBoundingBox.x += one },
    n => { n.absoluteRenderBounds.width += one },
    n => { n.absoluteRenderBounds.y += one },
    n => { n.opacity = .999 }
  ]) {
    const altered = structuredClone(seen)
    change(altered.frames[0].layers[3])
    assert.throws(() => roundedSourceInk(original, altered, picks), /protected-state-changed/)
  }
})

// A painted edge misses both the frame and child interval proofs. The
// opposite edge agrees exactly relative to its reconstructed origin.
function labelPair(changes = []) {
  const args = inputs(changes, { x: 23000 })
  const local = Math.fround(490.55)
  for (const [i, frame] of args.slice(0,2).entries()) {
    const root = frame.layers[0]
    const flat = { visible:true, opacity:1, isMask:false, effects:[], rotation:0 }
    const transform = (x,y) => [[1,0,x],[0,1,y]]
    Object.assign(root, flat, { width:1000, height:400, relativeTransform:transform(root.x,0),
      absoluteBoundingBox:{x:root.x,y:0,width:1000,height:400} })
    const x = Math.fround(root.x + local)
    const start = i ? x + 1 : 491.548583984375
    frame.layers.push({ ...flat, type:'TEXT', id:(i+1)+':2', parentId:root.id, x:local, y:40,
      characters:'8', fontSize:14, hasMissingFont:false, width:20, height:20,
      relativeTransform:transform(local,40),
      absoluteBoundingBox:{x,y:40,width:20,height:20},
      absoluteRenderBounds:{x:start,y:42,width:x+18-start,height:16} })
  }
  return args
}

test('an ambiguous translated edge requires an independent, exact local crop and a valid whole export', () => {
  const args = labelPair([[1]])
  assert.throws(() => verifyCopy(...args), /copy-bounds-mismatch/)
  const result = verifyRenderedCopy(...args)
  assert.deepEqual(result.paintReview, ['1:2'])
  assert.equal(result.pixels.changedPixels, 1)
  assert.equal(result.pixels.renderEvidence.classification, 'bounded-edge')
  // Even a single otherwise admissible pixel in the crop vetoes it.
  assert.throws(() => verifyRenderedCopy(...labelPair([[46]])), /render-difference/)
  assert.throws(() => verifyRenderedCopy(...labelPair([[39]])), /render-difference/)
  assert.throws(() => verifyRenderedCopy(...labelPair([[1],[2],[3]])), /copy-pixels-mismatch/)
})

test('matching exports cannot rescue structural edits or untrustworthy evidence', () => {
  for (const change of [
    n => { n.characters='9' }, n => { n.fontSize+=0.001 }, n => { n.x+=0.001 },
    n => { n.relativeTransform[0][2]+=0.0001 }, n => { n.absoluteBoundingBox.x+=1/512 },
    n => { n.absoluteRenderBounds.x+=1/512 }, n => { n.absoluteRenderBounds.y+=1e-7 },
    n => { n.absoluteRenderBounds.width+=1/512 }, n => { n.absoluteRenderBounds.x+=1e-8 }
  ]) {
    const args = labelPair()
    change(args[1].layers[1])
    assert.throws(() => verifyRenderedCopy(...args), /copy-/,String(change))
  }
  for (const key of ['visible','isMask','hasMissingFont','opacity']) {
    const args = labelPair()
    for (const f of args.slice(0,2)) f.layers[1][key] = key === 'opacity' ? 0 : !f.layers[1][key]
    assert.throws(() => verifyRenderedCopy(...args), /copy-bounds-mismatch/)
  }
  const corrupt = labelPair()
  corrupt[3][corrupt[3].length-1] ^= 1
  assert.throws(() => verifyRenderedCopy(...corrupt), /render-unavailable/)
})
