import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { compare } from '../src/revision-evidence.mjs'
import { checkCapacity, checkSelection } from '../src/promotion-evidence.mjs'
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
  checkCapacity(ctx, captured(3))
  assert.throws(() => checkCapacity(ctx, captured(4)), /destination-full/)
  assert.throws(() => checkCapacity(ctx, captured(24)), /destination-full/)
})
