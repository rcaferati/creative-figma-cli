import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32 } from 'node:zlib'
import { fixture } from '../examples/last-light/fixture.mjs'
import { verifyCopiedTree, verifyCopy, verifyRenderedCopy } from '../src/verify-copy.mjs'

const destination = { x: 800, y: -128 }

function frame(prefix, x, y) {
  const id = prefix + ':1'
  const instance = prefix + ':2'
  const text = 'I' + instance + ';8:5'
  const box = { x, y, width: 320, height: 240 }
  const mark = { x: 8, y: 8, width: 80, height: 40 }
  const label = { x: 4, y: 2, width: 60, height: 30 }
  const name = 'Edition 1:2'
  const characters = 'I1:2;8:5'
  return { id, name, width: box.width, height: box.height, layers: [
    { id, parentId: null, name, type: 'FRAME', ...box, absoluteBoundingBox: box,
      relativeTransform: [[1, 0, x], [0, 1, y]], absoluteRenderBounds: box },
    { id: instance, parentId: id, name: 'Mark', type: 'INSTANCE', ...mark, mainComponentId: '8:4',
      overrides: [{ id: text, overriddenFields: ['characters', 'styledTextSegments'] }],
      absoluteBoundingBox: { ...mark, x: x + mark.x, y: y + mark.y }, absoluteRenderBounds: null },
    { id: text, parentId: instance, name: 'Time', type: 'TEXT', ...label, characters,
      segments: [{ characters, start: 0, end: characters.length, textStyleId: '1:2' }],
      relativeTransform: [[1, 0, 4], [0, 1, 2]],
      absoluteRenderBounds: { x: Math.fround(x + 12.2), y: y + 10, width: 59, height: 28 } },
    { id: prefix + ':3', parentId: id, name: 'Time', type: 'RECTANGLE',
      x: 125, y: 106, width: 5, height: 5, opacity: 0.25 }
  ] }
}

test('copy mapping keeps component paths, literal ID-like content and overrides intact', () => {
  const source = frame(1, 0, 0)
  const copy = frame(2, destination.x, destination.y)
  const initial = structuredClone([source, copy])
  assert.deepEqual(verifyCopy(source, copy, destination), [
    { source: '1:1', copy: '2:1' }, { source: '1:2', copy: '2:2' },
    { source: 'I1:2;8:5', copy: 'I2:2;8:5' }, { source: '1:3', copy: '2:3' }
  ])
  assert.deepEqual([source, copy], initial)
})

test('copy verification rejects mismatched native structure and layer properties', () => {
  const source = frame(1, 0, 0)
  for (const [reason, change] of [
    ['frame metadata', (_, f) => { f.name = 'Renamed' }],
    ['flattened subtree', l => { l.splice(1, 2) }],
    ['order', l => { [l[2], l[3]] = [l[3], l[2]] }],
    ['duplicate ID', l => { l[3].id = l[1].id }],
    ['reused source ID', l => { l[3].id = '1:2' }],
    ['reused master ID', l => { l[3].id = '8:4' }],
    ['orphaned layer', l => { l[2].parentId = l[0].id }],
    ['component link', l => { l[1].mainComponentId = '9:4' }],
    ['stale override', l => { l[1].overrides[0].id = 'I1:2;8:5' }],
    ['missing override', l => { l[1].overrides = [] }],
    ['changed instance path', l => { l[2].id = l[1].overrides[0].id = 'I2:2;8:6' }],
    ['literal text', l => { l[2].characters = 'I2:2;8:5' }],
    ['style reference', l => { l[2].segments[0].textStyleId = '2:2' }],
    ['new property', l => { l[1].locked = true }],
    ['root transform', l => { l[0].relativeTransform[0][2]++ }],
    ['nested transform', l => { l[2].relativeTransform[0][2]++ }],
    ['local size', l => { l[2].height += 1e-6 }],
    ['missing bounds', l => { delete l[2].absoluteRenderBounds }],
    ['ink displacement', l => { l[2].absoluteRenderBounds.x += 0.002 }]
  ]) {
    const copy = frame(2, destination.x, destination.y)
    change(copy.layers, copy)
    assert.throws(() => verifyCopy(source, copy, destination), /copy-/, reason)
  }
})

test('unchanged axes are exact and approval covers the precise destination', () => {
  const source = frame(1, 0, 0)
  const copy = frame(2, 0, 0)
  assert.equal(verifyCopy(source, copy, { x: 0, y: 0 }).length, 4)
  assert.throws(() => verifyCopy(source, copy, destination), /copy-/)
  copy.layers[2].absoluteRenderBounds.x += 1e-7
  assert.throws(() => verifyCopy(source, copy, { x: 0, y: 0 }), /copy-/)
})

const origin = { x: 0, y: 0 }
const png = await fixture().currentPage.children[0].exportAsync.call(frame(1, 0, 0))

function vectorFrame(prefix, x = 0) {
  const result = frame(prefix, x, 0)
  const mark = result.layers[3]
  const box = { x: x + mark.x, y: mark.y, width: mark.width, height: mark.height }
  Object.assign(mark, {
    type: 'VECTOR', vectorPaths: [{ windingRule: 'NONZERO', data: 'M0 0 L5 0 L0 5 Z' }],
    relativeTransform: [[1, 0, mark.x], [0, 1, mark.y]],
    absoluteBoundingBox: box, absoluteRenderBounds: { ...box }
  })
  return result
}

test('only promotion with matching decoded pixels can account for rounded vector ink', () => {
  const source = vectorFrame(1)
  const copy = vectorFrame(2)
  const mapping = verifyCopy(source, copy, origin)
  // A valid ancillary chunk changes the PNG bytes without changing a pixel.
  const note = Buffer.alloc(15)
  note.writeUInt32BE(3)
  note.write('tEXta\0b', 4)
  note.writeUInt32BE(crc32(note.subarray(4, -4)), note.length - 4)
  const annotated = Buffer.concat([png.subarray(0, -12), note, png.subarray(-12)])
  const pixels = { changedPixels: 0, outsidePixels: 0, bounds: null }
  assert.deepEqual(verifyRenderedCopy(source, copy, origin, png, annotated), { mapping, rounded: [], pixels })

  // The right edge is at 130. Its single-precision spacing is twice that at x=125.
  copy.layers[3].absoluteRenderBounds.width += 2 ** -16
  const initial = structuredClone([source, copy])
  assert.deepEqual(verifyRenderedCopy(source, copy, origin, png, Buffer.from(png)), { mapping, rounded: ['1:3'], pixels })
  assert.deepEqual([source, copy], initial)
  assert.throws(() => verifyCopy(source, copy, origin), /copy-/)
  assert.throws(() => verifyCopiedTree(source, copy, { ...origin, parent: null }), /copy-/)
  assert.deepEqual(verifyRenderedCopy(source, copy, origin, png, annotated), { mapping, rounded: ['1:3'], pixels })
  annotated[annotated.length - 18] ^= 1
  assert.throws(() => verifyRenderedCopy(source, copy, origin, png, annotated), /copy-/)
  copy.layers[1].mainComponentId = '9:4'
  assert.throws(() => verifyRenderedCopy(source, copy, origin, png, png), /copy-/)
})

test('rounded ink cannot mask changed editable data, malformed evidence or excessive drift', () => {
  for (const [reason, change] of [
    ['path', v => { v.vectorPaths[0].data += ' M1 1' }],
    ['missing paths', (v, s) => {
      delete v.vectorPaths
      delete s.vectorPaths
    }],
    ['empty paths', (v, s) => { v.vectorPaths = s.vectorPaths = [] }],
    ['non-vector', (v, s) => { v.type = s.type = 'RECTANGLE' }],
    ['transform', v => { v.relativeTransform[0][2] += 2 ** -17 }],
    ['layout bounds', v => { v.absoluteBoundingBox.width += 2 ** -16 }],
    ['local width', v => { v.width += 2 ** -16 }],
    ['opacity', v => { v.opacity += 2 ** -16 }],
    ['missing ink', v => { v.absoluteRenderBounds = null }],
    ['extra field', v => { v.absoluteRenderBounds.extra = true }],
    ['non-float32 source', (_, s) => { s.absoluteRenderBounds.y += 1e-8 }],
    ['non-float32 copy', v => { v.absoluteRenderBounds.y += 1e-8 }],
    ['vertical epsilon', v => { v.absoluteRenderBounds.height += 2 ** -16 }],
    ['far edge drift', v => { v.absoluteRenderBounds.x += 2 ** -16 }],
    ['absolute cap', (v, s) => {
      s.absoluteRenderBounds.x = 2048
      v.absoluteRenderBounds.x = 2048 + 2 ** -12
    }]
  ]) {
    const source = vectorFrame(1)
    const copy = vectorFrame(2)
    copy.layers[3].absoluteRenderBounds.width += 2 ** -16
    change(copy.layers[3], source.layers[3])
    assert.throws(() => verifyRenderedCopy(source, copy, origin, png, png), /copy-/, reason)
  }
})

test('a translated promotion keeps the stationary axis exact even for matching vector renders', () => {
  const source = vectorFrame(1)
  const copy = vectorFrame(2, 800)
  const pick = { x: 800, y: 0 }
  assert.deepEqual(verifyRenderedCopy(source, copy, pick, png, png).rounded, [])
  copy.layers[3].absoluteRenderBounds.y += 2 ** -17
  assert.throws(() => verifyRenderedCopy(source, copy, pick, png, png), /copy-/)
})
