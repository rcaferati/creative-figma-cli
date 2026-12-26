import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { compareLayout } from '../src/layout-proof.mjs'
import { pixelDiffRegions } from '../src/pixel-diff.mjs'

// Fixed scale-one exports with isolated samples to probe the pixel boundary.
function png(...points) {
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
  for (const [x, y] of points) raw[301 * y + 3 * x + 1] = 255
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

test('pixel unions keep gaps, overlapping cells, fractional edges and row boundaries distinct', () => {
  const regions = [{ x: 50, y: 2, width: 1, height: 1 }, { x: 0, y: 3, width: 100, height: 1 },
    { x: 0.3, y: 2.6, width: 1.9, height: 1 }, { x: 2, y: 2, width: 4, height: 1 }]
  const changed = png([0, 2], [2, 2], [5, 2], [6, 2], [50, 2], [80, 3], [50, 4])
  assert.deepEqual(pixelDiffRegions(png(), changed, regions),
    { changedPixels: 7, outsidePixels: 2, bounds: { x: 0, y: 2, width: 81, height: 3 } })
  for (const invalid of [[], Array(1), [regions[0], null]]) {
    assert.throws(() => pixelDiffRegions(png(), changed, invalid), /Invalid comparison region/)
  }
})

function layer(id, parent, type, x, y, width, height) {
  const box = { x: (parent?.absoluteBoundingBox.x ?? 0) + x,
    y: (parent?.absoluteBoundingBox.y ?? 0) + y, width, height }
  return { id, type, name: id, parentId: parent?.id ?? null, x, y, width, height, opacity: 1,
    layoutMode: 'NONE', layoutSizingHorizontal: 'FIXED', relativeTransform: [[1, 0, x], [0, 1, y]],
    absoluteBoundingBox: box, absoluteRenderBounds: { ...box } }
}

function sample(updated) {
  const cover = layer('cover', null, 'FRAME', 1234, -200, 100, 50)
  const mark = layer('mark', cover, 'FRAME', updated ? 80 : 2, updated ? 8 : 5, 10, 12)
  const inner = layer('inner', mark, 'FRAME', 1, 2, 8, 9)
  const emblem = layer('emblem', inner, 'VECTOR', 1, 1, 6, 7)
  const back = layer('back', null, 'FRAME', 0, 0, 100, 50)
  const bar = layer('bar', back, 'RECTANGLE', updated ? 20 : 10, 10, updated ? 12 : 20, 4)
  const label = layer('label', back, 'TEXT', updated ? 60 : 56, 10, updated ? 22 : 17, 10)
  label.characters = updated ? 'Read more' : 'Read'
  label.segments = [{ start: 0, end: label.characters.length, characters: label.characters, fontSize: 10 }]
  if (updated) label.opacity = 0.5
  const control = layer('control', null, 'FRAME', 0, 0, 100, 50)
  const frames = [[cover, mark, inner, emblem], [back, bar, label], [control]].map(layers =>
    ({ id: layers[0].id, width: 100, height: 50, layers }))
  const order = frames.map(frame => frame.id)
  return {
    data: { frames, order },
    scope: { view: { page: 'untouched', zoom: 1 }, roots: [...order], additional: [{ layers: [{}] }],
      reference: { kind: 'sources', sources: [{ layers: [{}] }, { layers: [{}, {}] }] } },
    reference: [png(), png()],
    pngs: updated ? [png([83, 11]), png([30, 12], [75, 15]), png()] : [png([5, 10]), png([10, 12]), png()]
  }
}

const edits = [
  ['back', 'bar', 'width', 20, 12], ['cover', 'mark', 'y', 5, 8], ['back', 'label', 'opacity', 1, 0.5],
  ['cover', 'mark', 'x', 2, 80], ['back', 'label', 'characters', 'Read', 'Read more'],
  ['back', 'bar', 'x', 10, 20], ['back', 'label', 'x', 56, 60]
].map(([frame, node, property, before, value]) => ({ frame, node, property, before, value }))

test('proof keeps edit order, coalesces target regions and proves rigid movement through nested frames', () => {
  const before = sample(false), after = sample(true)
  const proof = compareLayout(edits, before, after)
  assert.deepEqual(proof.changes, edits.map(({ value: after, ...edit }) => ({ ...edit, after })))
  assert.deepEqual(proof.controls, ['control'])
  assert.equal(proof.unchangedDraftLayers, 3)
  assert.equal(proof.movedDescendants, 2)
  assert.equal(proof.additionalLayers, 1)
  assert.equal(proof.referenceLayers, 3)
  assert.equal(proof.comparisons.length, 2)
  assert.deepEqual(proof.comparisons[0], { frame: 'cover',
    regions: [{ node: 'mark', phase: 'before', x: 0, y: 3, width: 14, height: 16 },
      { node: 'mark', phase: 'after', x: 78, y: 6, width: 14, height: 16 }],
    pixels: { changedPixels: 2, outsidePixels: 0, bounds: { x: 5, y: 10, width: 79, height: 2 } } })
  assert.equal(proof.comparisons[1].regions.length, 4)
  assert.deepEqual(before, sample(false))
  assert.deepEqual(after, sample(true))
})

test('only changed absolute axes admit bounded float32 rounding', () => {
  const after = sample(true)
  const emblem = after.data.frames[0].layers[3]
  emblem.absoluteBoundingBox.x += 0.00012
  emblem.absoluteRenderBounds.width += 0.00012
  compareLayout(edits, sample(false), after)
  emblem.absoluteRenderBounds.width += 0.001
  assert.throws(() => compareLayout(edits, sample(false), after), /unexpected-layer-change/)
})

test('only an empty static frame or unbound fixed rectangle can resize', () => {
  const before = sample(false), after = sample(true)
  const bars = [before, after].map(sample => sample.data.frames[1].layers[1])
  for (const bar of bars) bar.type = 'FRAME'
  compareLayout(edits, before, after)
  for (const bar of bars) bar.layoutMode = 'HORIZONTAL'
  assert.throws(() => compareLayout(edits, before, after), /unsafe-target/)
  for (const bar of bars) Object.assign(bar, { type: 'RECTANGLE', layoutMode: 'NONE', boundVariables: { width: {} } })
  assert.throws(() => compareLayout(edits, before, after), /unsafe-target/)
  for (const bar of bars) Object.assign(bar, { layoutSizingHorizontal: 'FILL', boundVariables: {} })
  assert.throws(() => compareLayout(edits, before, after), /unsafe-target/)
})

test('native width after a text change must still fit the frame at its new position', () => {
  const after = sample(true)
  const label = after.data.frames[1].layers[2]
  label.width = label.absoluteBoundingBox.width = label.absoluteRenderBounds.width = 41
  assert.throws(() => compareLayout(edits, sample(false), after), /target-exceeds-frame/)
})

for (const [reason, code, change] of [
  ['pixel in the gap between old and new positions', 'unexpected-pixel-change', a => { a.pngs[0] = png([40, 10]) }],
  ['pixel between two targets', 'unexpected-pixel-change', a => { a.pngs[1] = png([40, 10]) }],
  ['one invisible edited frame', 'no-visible-change', (a, b) => { a.pngs[1] = b.pngs[1] }],
  ['control render', 'control-render-changed', a => { a.pngs[2] = png([1, 1]) }],
  ['reference render', 'reference-render-changed', a => { a.reference[1] = png([1, 1]) }],
  ['view drift', 'context-changed', a => { a.scope.view.zoom = 2 }],
  ['other page content', 'scope-changed', a => { a.scope.additional[0].layers.pop() }],
  ['wrong order', 'unexpected-layer-change', a => { a.data.order.reverse() }],
  ['missing assignment', 'edit-mismatch', a => { a.data.frames[1].layers[1].width = 20 }],
  ['local transform', 'unexpected-layer-change', a => { a.data.frames[0].layers[1].relativeTransform[0][2] += 0.0001 }],
  ['descendant changed locally', 'unexpected-layer-change', a => { a.data.frames[0].layers[3].x++ }],
  ['descendant stayed put', 'unexpected-layer-change', (a, b) => {
    a.data.frames[0].layers[3].absoluteBoundingBox = b.data.frames[0].layers[3].absoluteBoundingBox
  }],
  ['unaffected axis drift', 'unexpected-layer-change', a => { a.data.frames[1].layers[1].absoluteBoundingBox.y += 1e-10 }],
  ['changed text style', 'unexpected-layer-change', a => { a.data.frames[1].layers[2].segments[0].fontSize++ }],
  ['unbounded text ink', 'unexpected-ink-bounds', a => { a.data.frames[1].layers[2].absoluteRenderBounds.width += 4 }]
]) {
  test('proof refuses ' + reason, () => {
    const before = sample(false), after = sample(true)
    change(after, before)
    assert.throws(() => compareLayout(edits, before, after), new RegExp(code))
  })
}

test('proof rejects a second edit to a child of a moved frame, duplicate assignments and unknown targets', () => {
  const child = { frame: 'cover', node: 'inner', property: 'x', before: 1, value: 2 }
  for (const extra of [child, edits[0], { ...child, node: 'unknown' }]) {
    assert.throws(() => compareLayout([...edits, extra], sample(false), sample(true)), /unsafe-target|edit-mismatch/)
  }
})
