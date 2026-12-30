import test from 'node:test'
import assert from 'node:assert/strict'
import { appendEvidence } from '../bridge/once.mjs'
import { observe } from '../bridge/observe.mjs'
import { expandSiblings } from '../src/one-shot.mjs'
import { taskBudget, phaseLimit, taskTimeout, writeTimeout } from '../src/task-budget.mjs'
import { roundedChild } from '../src/geometry.mjs'

test('slow append preparation adapts to measured reads only after progress, without extending execution', () => {
  let now = 0
  const scope = taskBudget({appendTo:'2:1'}, () => now)
  const page = { trees:[{layers:Array(13000).fill(1)}] }
  const initial = scope.begin(page)
  now += 220872
  const measured = scope.elapsed()
  assert.equal(scope.begin(page, measured), initial)
  now += 1000
  assert.equal(scope.progress(), initial-1000)
  assert.equal(scope.progress('append'), 2*measured-1000)
  now += 315449-1000
  assert(scope.progress() > 0)
  assert.equal(scope.begin(page), initial)
  assert.equal(scope.progress('append'), initial)
  scope.begin(page, measured)
  now += initial
  assert.throws(() => scope.progress('append'), /bridge-timeout/)
  scope.begin(page, phaseLimit)
  assert.equal(scope.progress('append'), phaseLimit)
  now += phaseLimit
  assert.throws(() => scope.progress('append'), /bridge-timeout/)
  // A faster first observation must not hide a much slower guard sweep.
  scope.begin(page, 43731)
  now += 225449
  assert.equal(scope.progress('append',true),225449)
  now += 90000
  assert(scope.progress()>0)
})

test('append loads an off-page destination once and still pins all roots, nested values and order', async () => {
  let loads=0, lookups=0, mixedReads=0
  const mixed = {}
  const page={id:'1:2',type:'PAGE',name:'Drafts',getPluginData:()=>'',async loadAsync(){loads++}}
  page.children=Array.from({length:12}, (_,i)=>{
    const node={id:'2:'+i,type:'FRAME',name:'Frame '+i,parent:page}
    node.children=[{id:'3:'+i,type:'TEXT',name:'Title',parent:node,characters:'Hello',fontSize:mixed}]
    return node
  })
  const api={root:{id:'0:0',name:'Study',children:[page]},currentPage:{id:'1:1'},
    get mixed(){mixedReads++;return mixed},
    async getNodeByIdAsync(id){lookups++;return page.children.find(n=>n.id===id)}}
  const guards=[]
  const capture=await appendEvidence(api,{appendTo:page.id,page:page.name},observe,()=>{},fn=>guards.push(fn))
  assert.deepEqual([loads,lookups,mixedReads],[1,0,12])
  assert.equal(capture.trees.length,12)
  for (const tree of capture.trees) {
    assert.equal(tree.layers[1].fontSize, 'MIXED')
    assert.deepEqual(tree, await observe(api,{kind:'layers',target:tree.target}))
  }
  function validate(){ for (const guard of guards) guard() }
  validate()
  page.children[0].children[0].characters='Edited'
  assert.throws(validate,/reference-changed/)
  page.children[0].children[0].characters='Hello'
  page.children.reverse()
  assert.throws(validate,/destination-changed/)
  page.children.reverse()
  page.children.at(-1).parent={id:'1:3',type:'PAGE'}
  await assert.rejects(appendEvidence(api,{appendTo:page.id,page:page.name},observe,()=>{},()=>{}),/Target moved/)
})

test('large baseline, execution and observation use separate bounded clocks', () => {
  let now = 0
  const budget = taskBudget({ sources:[{layerCount:4477}] }, () => now)
  assert.equal(taskBudget({}).begin(),180000)
  const preparation = budget.begin()
  now += 42626
  const capture = budget.begin({trees:[{layers:Array(29876).fill(1)}]})
  assert(capture > preparation)
  now += 47386
  assert(budget.progress() > 90000)
  now += 90000
  assert.equal(budget.begin(),capture)
  const start = now
  for (now += capture - 1000; now < start+phaseLimit; now += 5000) {
    const left = budget.progress()
    assert(left > 0 && left <= phaseLimit - (now-start))
  }
  assert.throws(() => budget.progress(),/bridge-timeout/)
  assert(taskTimeout > phaseLimit && writeTimeout > 4*phaseLimit)
})

test('compact final snapshot rechecks all trees and sends changed roots in full', async () => {
  let reads=0, exports=0
  const roots=['2:3','2:4'].map(id=>({id,type:'FRAME',name:id}))
  const page={id:'1:2',name:'Drafts',getPluginData:()=>'',children:roots.map(r=>({...r,
    async exportAsync(){exports++;return new Uint8Array([1])}}))}
  const api={root:{children:[page]},currentPage:page,base64Encode:()=> 'AQ=='}
  const job={appendTo:page.id,page:page.name}
  const read=async (_,r)=>{reads++;return {target:r.target,layers:[{type:'VECTOR',absoluteRenderBounds:{},x:0}]}}
  const capture=previous=>appendEvidence(api,job,read,()=>{},()=>{},previous)
  const baseline=await capture()
  baseline.trees[1].layers[0].x=1
  const final=await capture(baseline)
  assert.deepEqual(final.trees[0],{unchanged:roots[0].id})
  assert.equal(final.trees[1].layers[0].x,0)
  assert.equal(exports,3)
  const crossed=structuredClone(final)
  crossed.trees[0].unchanged=roots[1].id
  assert.throws(()=>expandSiblings(baseline,crossed),/destination-changed/)
  expandSiblings(baseline,final)
  assert.deepEqual(final.trees[0],baseline.trees[0])
  assert.equal(final.images[0],null)
  await capture()
  assert.equal(reads,6)
  assert.equal(exports,5)
})

test('text spanning a float32 grid transition must prove both translated endpoints', () => {
  const parent={x:0,y:0,relativeTransform:[[1,0,0],[0,1,0]],absoluteBoundingBox:{x:0}}
  const node={type:'TEXT',x:1075,y:0,relativeTransform:[[1,0,1075],[0,1,0]],absoluteBoundingBox:{x:1075},
    absoluteRenderBounds:{x:1075.4949951171875,width:61.1475830078125}}
  const seen={...node,absoluteBoundingBox:{x:32713},absoluteRenderBounds:{x:32713.494140625,width:61.150390625}}
  const ancestor={node:parent,seen:{...parent,absoluteBoundingBox:{x:31638}}}
  const valid=()=>roundedChild(node,seen,ancestor,'absoluteRenderBounds',true,'x','width',1/1024,31638)
  assert(valid())
  seen.absoluteRenderBounds.width+=1/256
  assert(!valid())
  seen.absoluteRenderBounds.width-=1/256
  seen.absoluteRenderBounds.x-=1/512
  assert(!valid())
})

test('shared preparation anticipates existing work, progress helps but never revives a phase', () => {
  let now = 0
  const plan = { appendTo:'2:1', sources:[{layerCount:4477}] }
  const scope = taskBudget(plan, () => now)
  const first = scope.begin()
  assert(first > 200000)
  now = first - 1
  assert.equal(scope.progress(),90000)
  now += 90000
  assert.throws(() => scope.progress(),/bridge-timeout/)
  const promotion = taskBudget({ destination:{id:'2:1',order:Array(16)} })
  assert(promotion.begin() > first)
})

test('shared evidence and journal limits count encoded bytes and preserve growth room', async () => {
  const { limits, jsonSize, receiptLimit, checkScope } = await import('../src/evidence-limits.mjs')
  for (const name of ['scope.json','history.json','destination.json','siblings.json']) {
    assert.equal(receiptLimit(name), limits.transfer)
  }
  const sample = { label:'界🌍' }
  const available = limits.transfer - limits.reserve - jsonSize(sample)
  assert(jsonSize(sample) > JSON.stringify(sample).length)
  checkScope(sample,available)
  assert.throws(()=>checkScope(sample,available+1),/payload-too-large/)
  assert.equal(receiptLimit('layers.json'),limits.file)
})

test('append admission checks the protected envelope and reserves a root before issuing', async () => {
  const {checkAdmission} = await import('../src/evidence-limits.mjs')
  const state={append:{roots:Array(9999).fill(null)}}
  checkAdmission(state,true)
  state.append.roots.push(null)
  assert.throws(()=>checkAdmission(state,true),/destination-full/)
  assert.throws(()=>checkAdmission({append:{}},true),/destination-full/)
})
