import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { pixelDiff } from '../src/pixel-diff.mjs'

function chunk(kind, data = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length)
  chunk.write(kind, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function png(width, height, samples, color = 2, extra = []) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = color
  const data = deflateSync(Buffer.from(samples))
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), ...extra,
    chunk('IDAT', data.subarray(0, 3)), chunk('IDAT', data.subarray(3)), chunk('IEND')
  ])
}

const raw = [
  0, 230, 0, 11, 230, 1, 12, 0, 0, 1,
  0, 20, 230, 12, 5, 4, 1, 4, 5, 7,
  0, 15, 11, 32, 175, 12, 1, 8, 222, 88,
  0, 1, 254, 33, 5, 40, 0, 20, 180, 70,
  0, 11, 120, 88, 6, 180, 42, 220, 201, 87
]
const filtered = [
  0, 230, 0, 11, 230, 1, 12, 0, 0, 1,
  1, 20, 230, 12, 241, 30, 245, 255, 1, 6,
  2, 251, 37, 20, 170, 8, 0, 4, 217, 81,
  3, 250, 249, 17, 173, 163, 239, 14, 49, 26,
  4, 10, 122, 55, 251, 140, 9, 200, 21, 17
]
const before = png(3, 5, raw)
const region = { x: 1, y: 2, width: 1, height: 1 }
const same = { changedPixels: 0, outsidePixels: 0, bounds: null }

test('all five scanline filters decode to the same RGB samples across fragmented IDAT chunks', () => {
  assert.deepEqual(pixelDiff(before, png(3, 5, filtered), region), same)
})

test('counts pixels once and excludes right and bottom edges from the authorized region', () => {
  const edits = raw.slice()
  edits.fill(255, 24, 27) // x=1, y=2
  edits[27]++ // x=2, y=2
  edits[34]++ // x=1, y=3
  const after = png(3, 5, edits)
  const bounds = { x: 1, y: 2, width: 2, height: 2 }
  assert.deepEqual(pixelDiff(before, after, region), { changedPixels: 3, outsidePixels: 2, bounds })
  assert.deepEqual(pixelDiff(before, after, { x: 1.9, y: 2.9, width: 0.2, height: 0.2 }),
    { changedPixels: 3, outsidePixels: 0, bounds })
  assert.equal(pixelDiff(before, after, { ...region, x: 2, y: 3 }).outsidePixels, 3)
})

test('compares alpha and hidden RGB samples exactly, with opaque defaults for RGB', () => {
  const rgba = (r, a) => png(1, 1, [0, r, 2, 3, a], 6)
  const rgb = png(1, 1, [0, 1, 2, 3])
  assert.deepEqual(pixelDiff(rgb, rgba(1, 255), region), same)
  const changed = { changedPixels: 1, outsidePixels: 1, bounds: { x: 0, y: 0, width: 1, height: 1 } }
  assert.deepEqual(pixelDiff(rgb, rgba(1, 254), region), changed)
  assert.deepEqual(pixelDiff(rgba(1, 0), rgba(2, 0), region), changed)
})

test('rejects mismatched exports and invalid regions', () => {
  assert.throws(() => pixelDiff(before, png(5, 3, Buffer.alloc(48)), region), /dimensions differ/)
  for (const invalid of [null, {}, { width: 0 }, { height: -1 }, { x: NaN }, { y: Infinity }]) {
    const value = invalid && Object.keys(invalid).length ? { ...region, ...invalid } : invalid
    assert.throws(() => pixelDiff(before, before, value), /Invalid comparison region/)
  }
})

test('fails closed on unsupported samples, corrupt scanlines and excessive inflation', () => {
  const compare = other => pixelDiff(before, other, region)
  assert.throws(() => compare(before.subarray(0, -1)), /Incomplete PNG/)
  assert.throws(() => compare(png(3, 5, raw, 3)), /Unsupported PNG format/)
  assert.throws(() => compare(png(3, 5, raw, 2, [chunk('tRNS', Buffer.alloc(6))])), /Unsupported PNG chunk/)
  assert.throws(() => compare(png(3, 5, raw.with(20, 5))), /Invalid PNG scanline filter/)
  assert.throws(() => compare(png(3, 5, raw.slice(0, -1))), /Incorrect PNG stream length/)
  assert.throws(() => compare(png(1, 1, Buffer.alloc(64 * 1024))), { code: 'ERR_BUFFER_TOO_LARGE' })
  assert.throws(() => compare(png(50000, 50000, raw)), /oversized PNG dimensions/)
})
