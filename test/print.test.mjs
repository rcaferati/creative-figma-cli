import test from 'node:test'
import assert from 'node:assert/strict'
import { digest } from '../src/local.mjs'
import { compilePrint } from '../src/print-recipe.mjs'
import { Script } from 'node:vm'
function compile(row){
  const hash=digest('a')
  const bytes=Buffer.from(JSON.stringify({kind:'cape-print',language:'svg',version:1,roots:1,selection:'frames',
    frames:[hash],layoutHash:hash,comparison:hash,sourceIds:[],options:{},hashes:{recipe:hash,options:digest('{}')},
    elements:[['svg',0,{name:'x',width:12,height:21},null],row]}))
  return compilePrint('print-'+digest(bytes)+'.json',bytes)
}
test('the native handoff encodes drawings as guest data and binds execution to the drawing',()=>{
  const a=compile(['text',1,{value:"') $& \"; throw Error('never') //"},null])
  new Script(a.source)
  assert.notEqual(a.sha256,compile(['text',1,{value:'next'},null]).sha256)
  assert.throws(()=>compilePrint('print-modified.json',Buffer.from('{}')),/print-changed/)
})
test('unsupported geometry does not silently flatten or fall back',()=>{
  assert.equal(compile(['path',1,{d:'M1 1 l5 3'},null]).fidelity.vectors,1)
  assert.equal(compile(['rect',1,{width:10,height:10,transform:'scale(2)'},[2,0,0,2,0,0]]).fidelity.transformed,1)
  assert.equal(compile(['group',1,{},null]).fidelity.inferredGroups,1)
  assert.throws(()=>compile(['path',1,{d:'M1 1 h'},null]),e=>e.message==='unsupported-print-path'&&e.element===2)
  assert.throws(()=>compile(['rect',1,{width:10,height:10,transform:'scale(0)'},[0,0,0,0,0,0]]),/singular-print-transform/)
  assert.throws(()=>compile(['group',1,{clip:true},null]),/unsupported-print-bounds/)
  assert.throws(()=>compile(['circle',2,{r:1},null]),/invalid-print-element/)
})
