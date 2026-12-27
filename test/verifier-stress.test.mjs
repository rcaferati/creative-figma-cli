import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyDerivation } from '../src/derive-proof.mjs'
import { stress } from './verifier-stress.mjs'
import { verificationClass } from '../src/journal.mjs'
import { verifyCopy, roundedSourceInk } from '../src/verify-copy.mjs'

test('generated translations, equivalent paths and isolated changes have zero errors', () => {
  const r = stress({ cases:512 })
  assert.deepEqual(r.failures, {})
  assert.equal(r.falseRefusalRate, 0)
  assert.equal(r.missedMutationRate, 0)
  assert.equal(r.invalidControls, 0)
  assert.equal(r.valid, 512*9 + 384 + 256)
  assert.equal(r.mutations, 512*5 + 384 + 256)
  for (const group of ['outlined','outlined/change','rotated','rotated/transform','workflow','workflow/style','identity','direct','inverse','second-leg','render/pixel','derive/segment',
    'move/string','derive/path','move/color','move/transform','move/reuse','reread/opacity']) {
    assert.ok(r.byCheck[group].trials, group)
  }
})

test('seeded counts are reproducible and invalid generators cannot silently pass', () => {
  assert.deepEqual(stress({seed:42,cases:24}),stress({seed:42,cases:24}))
  for (const options of [{seed:-1},{seed:2**32},{cases:0},{cases:1.2},{cases:100001}]) {
    assert.throws(()=>stress(options), /Invalid seed or case count/)
  }
})

test('a text box spanning zero retains a valid endpoint after width quantization', () => {
  function tree(prefix,x,left,width) {
    const id = prefix+':1'
    const frame = {id, type:'FRAME', parentId:null, x, y:0,
      relativeTransform:[[1,0,x],[0,1,0]], absoluteBoundingBox:{x,y:0,width:1024,height:100}}
    const local = 3.632838487625122
    const text = { id:prefix+':2',parentId:id,type:'TEXT',characters:'AB',x:local,y:0,
      relativeTransform:[[1,0,local],[0,1,0]],
      absoluteBoundingBox:{x:Math.fround(x+local),y:0,width:70,height:14},
      absoluteRenderBounds:{x:left,y:0,width,height:12} }
    return {id, layers:[frame,text]}
  }
  const a = tree(1,16500.72265625,16507.29296875,65.125)
  const b = tree(2,-10.276508331298828,-3.7064108848571777,65.126220703125)
  assert.equal(verifyCopy(a,b,b.layers[0]).length,2)
  assert.equal(verifyCopy(b,a,a.layers[0]).length,2)
  b.layers[1].absoluteRenderBounds.width += 1/256
  assert.throws(()=>verifyCopy(a,b,b.layers[0]), /copy-bounds-mismatch/)
})

test('one grid step at a distant measured shape never permits two or relaxes another property', () => {
  const box = {x:24000,y:32,width:16,height:16}
  const shape = { id:'1:2',type:'ELLIPSE',opacity:1,absoluteBoundingBox:box,absoluteRenderBounds:box }
  const original = {frames:[{ id:'1:1', layers:[shape] }]}
  const c = structuredClone(original)
  const n = c.frames[0].layers[0]
  n.absoluteRenderBounds = {...box,x:box.x+1/512}
  const compare = () => roundedSourceInk(original,c,[{source:'1:1'}])
  assert.deepEqual(compare(),['1:2'])
  n.absoluteRenderBounds.x += 1/512
  assert.throws(compare,/protected-state-changed/)
  n.absoluteRenderBounds.x -= 1/512
  n.opacity -= 1e-6
  assert.throws(compare,/protected-state-changed/)
  n.opacity = 1
  shape.absoluteBoundingBox = n.absoluteBoundingBox = {...box,x:0}
  assert.throws(compare,/protected-state-changed/)
})

test('a tiny span cannot change sign inside the translation tolerance', () => {
  function frame(id,x,width) {
    return {id,layers:[{id,type:'FRAME',parentId:null,x,y:0,
      absoluteRenderBounds:{x,y:0,width,height:10}}]}
  }
  const source = frame('1:1',0,1e-5)
  const copy = frame('2:1',1000,-1e-5)
  assert.throws(()=>verifyCopy(source,copy,copy.layers[0]),/copy-bounds-mismatch/)
})

test('a verification classification cannot turn missing evidence into a pass or a proven edit', () => {
  const event = {status:'created-unverified',role:'observer',stage:'verify'}
  const classify = detail => verificationClass({status:event.status,issued:true,interruption:{...event,...detail}})
  for (const reason of ['render-limit','render-unavailable','bridge-timeout','copy-bounds-mismatch','unknown-failure','copy-layer-mismatch']) {
    assert.equal(classify({reason}), 'insufficient-evidence')
  }
  assert.equal(classify({reason:'copy-layer-mismatch',copyMismatch:{property:'characters'}}),'mismatch')
  assert.equal(classify({reason:'copy-id-reused'}),'mismatch')
  assert.equal(classify({reason:'render-difference'}),'mismatch')
  assert.equal(classify({reason:'copy-id-reused',role:'writer'}),'insufficient-evidence')
  assert.equal(verificationClass({status:'verified',verification:{observedVariance:true}}),'verified-with-variance')
  assert.equal(verificationClass({status:'verified',observation:'unavailable'}),'insufficient-evidence')
  assert.equal(verificationClass({status:'verified'}),'verified')
})

test('derived paint can quantize both ends of a filled shape without changing its editable span', () => {
  const width = Math.fround(5.18)
  function tree(prefix,x,span) {
    const id = prefix + ':1'
    const box = {x:x+2,y:2,width,height:5}
    return {id,layers:[
      { id,type:'FRAME',parentId:null,x,y:0,width:16,height:16,relativeTransform:[[1,0,x],[0,1,0]],
        absoluteBoundingBox:{x,y:0,width:16,height:16} },
      { id:prefix+':2',parentId:id,type:'ELLIPSE',visible:true,isMask:false,rotation:0,
        x:2,y:2,width,height:5,relativeTransform:[[1,0,2],[0,1,2]],
        fills:[{type:'SOLID'}],opacity:1,strokes:[],effects:[],
        absoluteBoundingBox:box,absoluteRenderBounds:{...box,width:span} }
    ]}
  }
  const a = tree(1,0,Math.fround(2+width)-2)
  const b = tree(2,27600,2653/512)
  const check = () => verifyDerivation({
    kind:'sources',sources:[{target:a.id,path:[{id:'7:1'},{id:a.id}],layers:a.layers}]
  },{pageId:'8:1',frames:[b]},[{source:a.id,copy:b.id,frame:b.id,parent:'8:1'}])
  assert.equal(check()[0].mapping.length,2)
  assert.throws(()=>verifyCopy(a,b,b.layers[0]), /copy-bounds-mismatch/)
  const shape = b.layers[1]
  shape.absoluteRenderBounds.width += 1/512
  assert.throws(check,/copy-bounds-mismatch/)
  shape.absoluteRenderBounds.width -= 1/512
  shape.opacity -= 1e-6
  assert.throws(check,/copy-layer-mismatch/)
  shape.opacity = 1
  shape.strokes = a.layers[1].strokes = [{type:'SOLID'}]
  assert.throws(check,/copy-bounds-mismatch/)
})

