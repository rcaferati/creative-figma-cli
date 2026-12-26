import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { digest } from '../src/local.mjs'
import { once } from '../src/plan.mjs'
import { pixelDiff } from '../src/pixel-diff.mjs'
import { comparePromotion, hash, roundedSourceInk } from '../src/promotion-evidence.mjs'
import { compareObservation, recordWriterView, save } from '../src/revision-evidence.mjs'
import { verifyRenderedCopy } from '../src/verify-copy.mjs'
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
function png(changes, height, alpha = 255) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1000)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const line = Buffer.alloc(4001)
  line.fill(Buffer.from([176, 96, 24, alpha]), 1, 2001)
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

const picks = [{ source: '1:1' }]
const step = 2 ** -13 // One float32 step at x=1024

for (const resident of [false, true]) {
  test('promotion rechecks bound source ink to the original permit across views, resident=' + resident, t => {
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
    const before = { scope, data: { frames: [frame(1)] }, pngs: [image], reference: null }
    const ctx = { dir, plan, index, registered: [], request: { frameIds: ['1:1'] }, approved: before }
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
    for (const zoom of [1, 2]) {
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
