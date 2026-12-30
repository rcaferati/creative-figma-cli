import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyCopy } from '../src/verify-copy.mjs'

// Generate both sets of bounds from the same local geometry. The parent
// translation rounds the origin first, then each paint edge separately.
function frame(prefix, position, type) {
  const id = prefix + ':1'
  const vector = type === 'VECTOR'
  const transform = (x, y) => [[1, 0, x], [0, 1, y]]
  const local = Math.fround(13.1)
  const span = vector ? Math.fround(14.1) : 14
  const origin = Math.fround(position + local)
  const start = Math.fround(origin + (vector ? -.35 : 1.1))
  const end = Math.fround(origin + (vector ? span + .35 : 13.3))
  const rect = (pos, extent) => vector
    ? { x:pos, y:0, width:extent, height:16 }
    : { x:0, y:pos, width:16, height:extent }
  const root = rect(position, 48), box = rect(local, span)
  return { id, layers:[
    { id, type:'FRAME', parentId:null, ...root,
      relativeTransform:transform(root.x, root.y), absoluteBoundingBox:root },
    { id:prefix + ':2', parentId:id, type, ...box, visible:true, rotation:0, effects:[],
      ...(vector ? { vectorPaths:[{data:'M0 0 L14.1 16'}], strokeWeight:.7 } : { characters:'ab' }),
      relativeTransform:transform(box.x, box.y), absoluteBoundingBox:rect(origin, span),
      absoluteRenderBounds:rect(start, end - start) }
  ] }
}

test('translated text and path bounds can reach a coarser grid than the child origin', () => {
  for (const type of ['TEXT', 'VECTOR']) {
    const a = frame(1, 16360, type), b = frame(2, 40, type)
    const size = type === 'TEXT' ? 'height' : 'width'
    const span = f => f.layers[1].absoluteRenderBounds[size]
    assert(Math.abs(span(a) - span(b)) > 1 / 1024)
    assert.equal(verifyCopy(a, b, b.layers[0]).length, 2)
    assert.equal(verifyCopy(b, a, a.layers[0]).length, 2)
  }
})

test('a larger endpoint grid cannot excuse either disjoint edge, a false origin or a native change', () => {
  const a = frame(1, 16360, 'TEXT')
  for (const change of [
    n => { n.absoluteRenderBounds.y += 1 / 4096; n.absoluteRenderBounds.height -= 1 / 4096 },
    n => { n.absoluteRenderBounds.height -= 1 / 4096 },
    n => { n.absoluteBoundingBox.y += 1 / 8192 },
    n => { n.characters = 'ac' },
    n => { n.height += .001 }
  ]) {
    const b = frame(2, 40, 'TEXT')
    change(b.layers[1])
    assert.throws(() => verifyCopy(a, b, b.layers[0]), /copy-(bounds|layer)-mismatch/)
  }
})
