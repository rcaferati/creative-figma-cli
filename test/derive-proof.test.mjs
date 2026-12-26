import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyDerivation } from '../src/derive-proof.mjs'

function layer(id, type, parentId, x, y, ox, oy, width, height) {
  return { id, parentId, type, name: 'Entry', width, height, x, y,
    relativeTransform: [[1, 0, x], [0, 1, y]],
    absoluteBoundingBox: { x: x + ox, y: y + oy, width, height },
    absoluteRenderBounds: { x: x + ox - 2.5, y: y + oy - 1.5, width: width + 5, height: height + 3 } }
}

function heading(id, parentId, x, y, ox, oy) {
  return { ...layer(id, 'TEXT', parentId, x, y, ox, oy, 240, 46),
    characters: 'Title 20:3', hasMissingFont: false, autoRename: true,
    segments: [{ start: 0, end: 6, textStyleId: '20:3' }, { start: 6, end: 10, textStyleId: '8:8' }] }
}

function grid(group, instance, parentId, x, y, ox, oy) {
  const label = 'I' + instance + ';8:3'
  return [
    layer(group, 'GROUP', parentId, x, y, ox, oy, 160, 90),
    { ...layer(instance, 'INSTANCE', group, 10, 12, x + ox, y + oy, 140, 66),
      mainComponentId: '8:2', componentProperties: { State: { type: 'VARIANT', value: 'Selected' } },
      overrides: [{ id: label, overriddenFields: ['characters'] }] },
    { ...layer(label, 'TEXT', instance, 4, 5, x + ox + 10, y + oy + 12, 130, 56),
      hasMissingFont: false, characters: 'I20:3;8:3', boundVariables: { fontSize: { id: '20:3' } } }
  ]
}

function pin(layers, ...ancestors) {
  const target = layers[0].id
  return { target, path: [...ancestors, target].map(id => ({ id })), layers }
}

function sample() {
  const reference = { kind: 'sources', sources: [
    pin([heading('10:3', null, 20, 16, 800, 400)], '10:1', '10:2'),
    pin(grid('20:2', '20:3', null, -48, 60, 0, 0), '20:1')
  ] }
  const layers = [
    layer('30:2', 'FRAME', null, 100, 200, 0, 0, 600, 400),
    layer('30:3', 'FRAME', '30:2', 30, 24, 100, 200, 400, 90),
    heading('30:4', '30:3', 15, 9, 130, 224),
    ...grid('30:5', '30:6', '30:2', 40, 120, 100, 200),
    layer('30:7', 'RECTANGLE', '30:2', 15, 22, 100, 200, 2, 2)
  ]
  const data = { pageId: '30:1', frames: [{ id: '30:2', layers }] }
  const claims = [
    { source: '20:2', copy: '30:5', parent: '30:2', frame: '30:2' },
    { source: '10:3', copy: '30:4', parent: '30:3', frame: '30:2' }
  ]
  return { reference, data, claims, layers, proof: () => verifyDerivation(reference, data, claims) }
}

test('different nested origins and recipe order retain exact native text, instances and override links', () => {
  const s = sample()
  const inputs = structuredClone([s.reference, s.data, s.claims])
  assert.deepEqual(s.proof(), [
    { ...s.claims[0], mapping: [
      { source: '20:2', copy: '30:5' }, { source: '20:3', copy: '30:6' },
      { source: 'I20:3;8:3', copy: 'I30:6;8:3' }
    ] },
    { ...s.claims[1], mapping: [{ source: '10:3', copy: '30:4' }] }
  ])
  assert.deepEqual([s.reference, s.data, s.claims], inputs)
  s.layers.push(heading('30:8', '30:2', 200, 50, 100, 200))
  s.claims.push({ ...s.claims[1], copy: '30:8', parent: '30:2' })
  assert.deepEqual(s.proof().at(-1).mapping, [{ source: '10:3', copy: '30:8' }])
})

test('a full frame can be placed directly on the new page', () => {
  const source = pin([layer('10:2', 'FRAME', null, 0, 0, 0, 0, 160, 90)], '10:1')
  const copy = layer('30:2', 'FRAME', null, 8, 9, 0, 0, 160, 90)
  const claim = { source: source.target, copy: copy.id, parent: '30:1', frame: copy.id }
  const result = verifyDerivation({ kind: 'sources', sources: [source] },
    { pageId: '30:1', frames: [{ id: copy.id, layers: [copy] }] }, [claim])
  assert.deepEqual(result[0].mapping, [{ source: '10:2', copy: '30:2' }])
  copy.absoluteBoundingBox.x++
  copy.absoluteRenderBounds.x++
  assert.throws(() => verifyDerivation({ kind: 'sources', sources: [source] },
    { pageId: '30:1', frames: [{ id: copy.id, layers: [copy] }] }, [claim]), /copy-bounds-mismatch/)
})

function distantStudy() {
  const inset = Math.fround(0.001)
  const tree = (prefix, y) => {
    const row = layer(prefix + ':1', 'FRAME', null, 0, y, 0, 0, 300, 200)
    const panel = layer(prefix + ':2', 'FRAME', row.id, 5, inset, 0, y, 290, 160)
    const title = heading(prefix + ':3', panel.id, 10, inset, 5, Math.fround(y + inset))
    for (const node of [panel, title]) {
      const box = node.absoluteBoundingBox
      box.y = Math.fround(box.y)
      node.absoluteRenderBounds.y = Math.fround(box.y - 1.5)
    }
    return [row, panel, title]
  }
  const original = tree('5', 256)
  const layers = tree('6', 20256)
  const reference = { kind: 'sources', sources: [pin(original, '10:1')] }
  const data = { pageId: '30:1', frames: [{ id: '6:1', layers }] }
  const claims = [{ source: '5:1', copy: '6:1', parent: '30:1', frame: '6:1' }]
  return { original, layers, proof: () => verifyDerivation(reference, data, claims) }
}

test('distant nested copies reconstruct the rounded parent and child positions independently', () => {
  const s = distantStudy()
  const a = s.original[2].absoluteBoundingBox.y
  const b = s.layers[2].absoluteBoundingBox.y
  assert(Math.abs(b - a - 20000) > 1 / 1024)
  assert.equal(s.proof()[0].mapping.length, 3)
  const ink = s.original[2].absoluteRenderBounds
  ink.y += 0.0009
  ink.height += 0.0009
  const copy = s.layers[2].absoluteRenderBounds
  copy.height = Math.fround(b + (ink.y + ink.height - a)) - copy.y
  assert(Math.abs(copy.height - ink.height) > 1 / 1024)
  assert.equal(s.proof()[0].mapping.length, 3)
})

test('rounding cannot explain edited local properties, displaced ink, an incorrect origin or an unchanged axis', () => {
  for (const change of [
    node => { node.y += 1e-6 },
    node => { node.width += 1e-6 },
    node => { node.characters += '!' },
    node => { node.absoluteBoundingBox.y += 1 / 512 },
    node => { node.absoluteBoundingBox.x += 1e-8 },
    node => { node.absoluteRenderBounds.y += 1 / 512 },
    node => { node.absoluteRenderBounds.height += 1 / 512 },
    node => { node.relativeTransform[1][2] += 1e-6 }
  ]) {
    const s = distantStudy()
    change(s.layers[2])
    assert.throws(s.proof, /copy-/, String(change))
  }
})

test('independent proof rejects unknown, unplaced, incomplete and overlapping claims', () => {
  for (const change of [
    s => s.claims.pop(),
    s => { s.claims[0].source = '99:9' },
    s => { s.claims[0].copy = '99:9' },
    s => { s.claims[0].parent = '30:3' },
    s => { s.claims[0].frame = '30:3' },
    s => { s.claims[0].mapping = [] },
    s => s.claims.push(s.claims[0]),
    s => { s.claims.length = 129 },
    s => { s.layers[6].id = '10:2' },
    s => { s.layers[6].id = '8:2' },
    s => { s.layers[6].id = '30:6' },
    s => { s.data.pageId = '20:1' },
    s => { s.layers[6].parentId = '30:5' },
    s => { s.layers[1].rotation = 15 },
    s => { s.layers[0].relativeTransform[0][0] = 2 }
  ]) {
    const s = sample()
    change(s)
    assert.throws(s.proof, /copy-|derivation/, String(change))
  }
  const s = sample()
  const [, instance, label] = s.reference.sources[1].layers
  s.reference.sources.push(pin([{ ...instance, parentId: null }, label], '20:1', '20:2'))
  s.claims.push({ source: '20:3', copy: '30:6', parent: '30:5', frame: '30:2' })
  assert.throws(s.proof, /derivation-overlap/)
})

test('native instance pins preserve an identifiable master and remap the full override path', () => {
  const s = sample()
  const [, instance, label] = s.reference.sources[1].layers
  s.reference.sources[1] = pin([{ ...instance, parentId: null }, label], '20:1', '20:2')
  s.claims[0] = { source: '20:3', copy: '30:6', parent: '30:5', frame: '30:2' }
  assert.deepEqual(s.proof()[0].mapping, [
    { source: '20:3', copy: '30:6' }, { source: 'I20:3;8:3', copy: 'I30:6;8:3' }
  ])
  s.reference.sources[1].layers[0].mainComponentId = s.layers[4].mainComponentId = null
  assert.throws(s.proof, /invalid-derivation-source/)
})

test('changed copy content, child positions or instance properties invalidate the entire proof', () => {
  for (const change of [
    l => { l[2].characters = 'Title 30:6' },
    l => { l[2].segments[0].textStyleId = '30:6' },
    l => { delete l[2].autoRename },
    l => { l[2].relativeTransform[0][2]++ },
    l => { l[2].width += 1e-6 },
    l => { l[3].name = 'Renamed' },
    l => { l[4].mainComponentId = '8:3' },
    l => { l[4].componentProperties.State.value = 'Idle' },
    l => { l[4].overrides = [] },
    l => { l[4].overrides[0].id = 'I20:3;8:3' },
    l => { l[4].overrides[0].id = l[5].id = 'I30:6;8:4' },
    l => { l[4].absoluteBoundingBox.x += 0.1 },
    l => { l[5].boundVariables.fontSize.id = '30:6' },
    l => { l[5].absoluteRenderBounds.y++ },
    l => { l[5].x++ },
    l => { l[5].parentId = '30:5' }
  ]) {
    const s = sample()
    change(s.layers)
    assert.throws(s.proof, /copy-/, String(change))
  }
})
