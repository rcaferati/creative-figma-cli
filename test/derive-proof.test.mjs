import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyDerivation, disputedPaint } from '../src/derive-proof.mjs'
import { verifyCopy } from '../src/verify-copy.mjs'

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

test('copy errors identify only the first changed layer and top-level field', () => {
  const s = sample()
  s.layers[5].name = 'private name'
  s.layers[5].characters = 'private text'
  assert.throws(s.proof, {
    message: 'copy-layer-mismatch',
    copyMismatch: { source: 'I20:3;8:3', copy: 'I30:6;8:3', index: 2, property: 'name' }
  })
  s.layers[4].componentProperties.State.value = 'private value'
  assert.throws(s.proof, {
    message: 'copy-layer-mismatch',
    copyMismatch: { source: '20:3', copy: '30:6', index: 1, property: 'componentProperties' }
  })
  const next = sample()
  next.layers[2].segments[0].textStyleId = 'private style'
  assert.throws(next.proof, {
    message: 'copy-layer-mismatch',
    copyMismatch: { source: '10:3', copy: '30:4', index: 0, property: 'segments' }
  })
})

// The same section is placed in two shorter viewports. The mobile copy
// also moves horizontally. Both retain the original editable geometry.
function viewport({ mobile = true } = {}) {
  const [x, width, height, y, sectionHeight] = mobile ? [1540, 390, 844, 753, 357] : [0, 1440, 900, 758, 160]
  const from = mobile ? 1550 : 0
  const visible = { visible: true, isMask: false, rotation: 0 }
  const root = { ...layer('3:1', 'FRAME', null, x, 0, 0, 0, width, height), ...visible,
    clipsContent: true, cornerRadius: 0, topLeftRadius: 0, topRightRadius: 0,
    bottomLeftRadius: 0, bottomRightRadius: 0 }
  function section(prefix, parentId, offset) {
    const frame = { ...layer(prefix + ':2', 'FRAME', parentId, 0, y, offset, 0, width, sectionHeight), ...visible }
    frame.absoluteRenderBounds = { ...frame.absoluteBoundingBox }
    return [frame, heading(prefix + ':3', frame.id, 25, 24, offset, y),
      layer(prefix + ':4', 'RECTANGLE', frame.id, 24, 106, offset, y, 100, 1)]
  }
  const original = section('2', null, from)
  const copied = section('3', root.id, x)
  copied[0].absoluteRenderBounds.height = height - y
  if (mobile) copied[2].absoluteRenderBounds = null
  const reference = { kind: 'sources', sources: [pin(original, '2:1', '2:9')] }
  const data = { pageId: '3:0', frames: [{ id: root.id, layers: [root, ...copied] }] }
  const claim = { source: original[0].id, copy: copied[0].id, parent: root.id, frame: root.id }
  return { original, root, copied, proof: () => verifyDerivation(reference, data, [claim]) }
}

test('native copies preserve geometry when cropped by a shorter viewport', () => {
  for (const mobile of [false, true]) {
    const { proof, copied } = viewport({ mobile })
    assert.equal(proof()[0].mapping.length, 3)
    assert.equal(copied[0].height, mobile ? 357 : 160)
    assert.equal(copied[0].absoluteRenderBounds.height, mobile ? 91 : 142)
  }
})

test('clipping needs a proven frame edge and never excuses changed content or missing ink', () => {
  for (const change of [
    s => { s.root.clipsContent = false },
    s => { s.root.isMask = true },
    s => { s.root.bottomLeftRadius = 2 },
    s => { s.root.absoluteBoundingBox.width++ },
    s => { s.root.relativeTransform[0][2]++ },
    s => { s.copied[0].absoluteRenderBounds.height-- },
    s => { s.copied[0].absoluteRenderBounds = null },
    s => { s.copied[0].absoluteBoundingBox.height-- },
    s => { s.copied[0].height-- },
    s => { s.copied[1].absoluteRenderBounds = null },
    s => { s.copied[1].characters += '!' },
    s => { delete s.copied[2].absoluteRenderBounds },
    s => { s.copied[2].absoluteRenderBounds = { ...s.copied[2].absoluteBoundingBox } },
    s => { s.copied[2].x++ },
    s => { s.copied[2].visible = false },
    s => { s.original[0].absoluteBoundingBox = null }
  ]) {
    const s = viewport()
    change(s)
    assert.throws(s.proof, /copy-/, String(change))
  }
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

// Two native readings of the same translated ink. Rounding the already
// rounded right edge at its new origin misses by one float32 step.
function translatedTitle() {
  const tree = (prefix, x, left, width) => {
    const panel = layer(prefix + ':1', 'FRAME', null, x, 0, 0, 0, 1440, 900)
    const title = heading(prefix + ':2', panel.id, 88, 10, x, 0)
    Object.assign(title.absoluteRenderBounds, { x: left, width })
    return { id: panel.id, layers: [panel, title] }
  }
  const source = tree('5', 2600, 2689.198486328125, 84.488037109375)
  const copy = tree('6', 16400, 16489.19921875, 84.486328125)
  const proof = () => verifyDerivation({ kind: 'sources', sources: [pin(source.layers, '10:1')] },
    { pageId: '30:1', frames: [copy] },
    [{ source: source.id, copy: copy.id, parent: '30:1', frame: copy.id }])
  return { source, copy, proof }
}

test('translated ink can share an underlying edge even when re-rounding the source would miss', () => {
  const { source, copy, proof } = translatedTitle()
  const a = source.layers[1].absoluteRenderBounds
  const b = copy.layers[1].absoluteRenderBounds
  assert.equal(Math.fround(a.x + a.width + 13800) - (b.x + b.width), 1 / 512)
  assert.equal(proof()[0].mapping.length, 2)
  assert.equal(verifyCopy(source, copy, copy.layers[0]).length, 2)
  assert.equal(verifyCopy(copy, source, source.layers[0]).length, 2)
})

test('the placement delta stays independent of a child layout origin that also rounded', () => {
  const { source, copy, proof } = translatedTitle()
  for (const [tree, x, width] of [
    [source, 3234.56591796875, 49.550048828125],
    [copy, 17034.56640625, 49.548828125]
  ]) {
    const n = tree.layers[1]
    n.x = n.relativeTransform[0][2] = 634.56591796875
    n.absoluteBoundingBox.x = x
    Object.assign(n.absoluteRenderBounds, { x, width })
  }
  assert.equal(proof()[0].mapping.length, 2)
})

test('at an exact midpoint both edges must round to even, with a position-dependent cap at larger scales', () => {
  const step = 1 / 512
  const tree = (prefix, origin, edge) => {
    const frame = layer(prefix + ':1', 'FRAME', null, origin, 0, 0, 0, 1440, 900)
    const title = heading(prefix + ':2', frame.id, 0, 10, origin, 0)
    title.absoluteRenderBounds.x = edge
    return { id: frame.id, layers: [frame, title] }
  }
  const source = tree(1, 16500, 16500)
  const even = tree(2, 16600 + step, 16600)
  assert.equal(verifyCopy(source, even, even.layers[0]).length, 2)
  const odd = tree(2, 16600, 16600 + step)
  assert.throws(() => verifyCopy(source, odd, odd.layers[0]), /copy-bounds-mismatch/)
  const far = tree(3, 33600 + 2 * step, 33600)
  assert.equal(verifyCopy(tree(1, 33500, 33500), far, far.layers[0]).length, 2)
  far.layers[1].absoluteRenderBounds.x -= 2 * step
  assert.throws(() => verifyCopy(tree(1, 33500, 33500), far, far.layers[0]), /copy-bounds-mismatch/)
})

test('ink rounding never excuses a disjoint edge, a fabricated origin or a native edit', () => {
  for (const change of [
    // Same width discrepancy as the real case, but both edges shift left.
    n => { n.absoluteRenderBounds.x -= 1 / 512 },
    n => { n.absoluteRenderBounds.width += 1e-8 },
    n => { n.absoluteRenderBounds.y += 1e-8 },
    n => { n.absoluteBoundingBox.x += 1 / 2048 },
    n => { n.width += 1e-6 },
    n => { n.characters += '!' },
    n => { n.relativeTransform[0][2] += 1e-6 }
  ]) {
    const { copy, proof } = translatedTitle()
    change(copy.layers[1])
    assert.throws(proof, /copy-/, String(change))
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

function strokedPath() {
  function tree(prefix, origin, left, span) {
    const frame = layer(prefix + ':1', 'FRAME', null, origin, 0, 0, 0, 1440, 900)
    const panel = layer(prefix + ':2', 'FRAME', frame.id, Math.fround(670.2), 0, origin, 0, 740, 600)
    const x = panel.absoluteBoundingBox.x = Math.fround(panel.absoluteBoundingBox.x)
    panel.absoluteRenderBounds = { ...panel.absoluteBoundingBox }
    const curve = layer(prefix + ':3', 'VECTOR', panel.id, 47.14689636230469, 160, x, 0, Math.fround(644.84), 230)
    curve.absoluteBoundingBox.x = Math.fround(curve.absoluteBoundingBox.x)
    Object.assign(curve.absoluteRenderBounds, { x: left, width: span })
    Object.assign(curve, { strokes: [{ type: 'SOLID', visible: true }], strokeWeight: Math.fround(6.192),
      vectorPaths: [{ data: 'M 0 0 L 12 12' }], effects: [] })
    return { id: frame.id, layers: [frame, panel, curve] }
  }
  const a = tree(1, 0, 714.2509155273438, 651.0327758789062)
  const b = tree(2, 18400, 19114.248046875, 651.033203125)
  return { a, b, proof: () => verifyDerivation({ kind: 'sources', sources: [pin(a.layers, '10:1')] },
    { pageId: '30:1', frames: [b] }, [{ source: a.id, copy: b.id, parent: '30:1', frame: b.id }]) }
}

test('stroked vector ink accounts for both nested float32 origins and both local edges', () => {
  const { a, b, proof } = strokedPath()
  assert.equal(proof()[0].mapping.length, 3)
  assert.equal(verifyCopy(a, b, b.layers[0]).length, 3)
  assert.equal(verifyCopy(b, a, a.layers[0]).length, 3)
  for (const change of [
    n => { n.vectorPaths[0].data += ' Z' },
    n => { n.strokeWeight += 1e-5 },
    n => { n.relativeTransform[0][2] += 1e-5 },
    n => { n.absoluteBoundingBox.x -= 1 / 512 },
    n => { n.absoluteRenderBounds.x -= 1 / 512 },
    n => { n.absoluteRenderBounds.width -= 1 / 512 },
    n => { n.absoluteRenderBounds.x += 1e-8 },
    n => { n.absoluteRenderBounds.y += 1e-6 }
  ]) {
    const pair = strokedPath()
    change(pair.b.layers[2])
    assert.throws(pair.proof, /copy-/, String(change))
  }
})

// Translation can move two independently measured edges to opposite
// midpoints. Re-rounding the observed source is insufficient in both cases.
function midpointCopy(type, axis, { origin, offset, left, width, start, span }) {
  const size = axis === 'x' ? 'width' : 'height'
  const tree = (prefix, moved) => {
    const parent = origin + (moved ? 23000 : 0)
    const root = layer(prefix+':1', 'FRAME', null,
      axis === 'x' ? parent : 0, axis === 'y' ? parent : 0, 0, 0, 800, 800)
    const n = heading(prefix+':2', root.id, 10, 10, 0, 0)
    n.type = type
    n[axis] = offset
    n.relativeTransform[axis === 'x' ? 0 : 1][2] = offset
    n.absoluteBoundingBox[axis] = Math.fround(parent + offset)
    n.absoluteRenderBounds[axis] = moved ? start : left
    n.absoluteRenderBounds[size] = moved ? span : width
    if (type !== 'TEXT') {
      for (const key of ['characters','segments','autoRename','hasMissingFont']) delete n[key]
      if (type === 'VECTOR') n.vectorPaths = [{ data:'M 0 0 L 2 2' }]
    }
    return { id: root.id, layers:[root,n] }
  }
  const a = tree(1,false), b = tree(2,true)
  const args = [{kind:'sources', sources:[pin(a.layers,'9:1')]},
    {pageId:'8:1',frames:[b]}, [{source:a.id,copy:b.id,frame:b.id,parent:'8:1'}]]
  return {a,b,args}
}

const midpoints = [
  {origin:2002, offset:Math.fround(444.55), left:2447.347900390625, width:7.455078125,
    start:25447.349609375, span:7.455078125},
  {origin:2002, offset:Math.fround(594.55), left:2597.258056640625, width:7.58984375,
    start:25597.2578125, span:7.591796875},
  {origin:Math.fround(2106.8), offset:Math.fround(114.1), left:2222.242919921875, width:31.0966796875,
    start:25222.244140625, span:31.095703125}
]

test('both edges share a local rounding interval across axes, shape types and directions', () => {
  for (const type of ['TEXT','RECTANGLE','ELLIPSE','VECTOR']) for (const axis of ['x','y']) {
    for (const spec of midpoints) {
      const {a,b,args} = midpointCopy(type, axis, spec)
      assert.equal(verifyDerivation(...args)[0].mapping.length,2)
      assert.equal(verifyCopy(a,b,b.layers[0]).length,2)
      assert.equal(verifyCopy(b,a,a.layers[0]).length,2)
    }
  }
})

test('historical ink can need a fresh observation even when new arithmetic explains it', () => {
  const {args} = midpointCopy('TEXT','x',midpoints[1])
  assert.throws(() => disputedPaint(...args), /missing-paint-conflict/)
  assert.deepEqual(disputedPaint(...args,{archived:true}),[])
  args[1].frames[0].layers[1].characters = 'different'
  assert.throws(() => disputedPaint(...args,{archived:true}),/copy-layer-mismatch/)
})

test('the common interval check cannot override text, layout, transforms or displaced edges', () => {
  for (const edit of [
    n => {n.characters+='!'}, n => {n.fontSize=22}, n => {n.width+=1e-6},
    n => {n.relativeTransform[0][2]+=1e-6}, n => {n.absoluteBoundingBox.x+=1/512},
    n => {n.absoluteRenderBounds.x+=1/256}, n => {n.absoluteRenderBounds.width+=1/256},
    n => {n.absoluteRenderBounds.y+=1e-7}, n => {n.absoluteRenderBounds.x+=1e-8}
  ]) for (const spec of midpoints) {
    const {b,args} = midpointCopy('TEXT','x',spec)
    edit(b.layers[1])
    assert.throws(() => verifyDerivation(...args), /copy-/, String(edit))
  }
})
