import assert from 'node:assert/strict'
import test from 'node:test'
import { independentOfDraft } from '../src/ink-review.mjs'
import { independentOfPromotion } from '../src/promotion-evidence.mjs'

const plan = { operation: 'write', title:'Atlas', page: 'Draft', pageId: '2:1', parentOperation: 'draft' }
const ack = { destination: { id: '3:1', name: 'Canon' } }
const copies = [{ mapping: [
  {source:'2:2',copy:'3:2'}, {source:'2:3',copy:'3:3'}, {source:'2:4',copy:'3:4'}
] }]
const pin = (...ids) => ({target:ids.at(-1),path:ids.map(id=>({id}))})
const pins = (...sources) => ({ referenceId: sources[0]?.target, sources })
const sibling = pin('3:1','3:6','3:7')
const newPage = { title:'Atlas', effect:'create-one-new-draft-page', action:'explore', operation:'new',
  page:'Foundry', ...pins(sibling) }
const independent = target => independentOfPromotion(plan, ack, copies, target)

test('a pinned sibling in the same canon is independent, a disputed source, child or ancestor is not', () => {
  assert.equal(independent(newPage), true)
  for (const source of [pin('2:1','2:2'),pin('3:1','3:2'),pin('3:1','3:3'),
    pin('3:1','3:2','3:9'),pin('2:1','2:4'),pin('3:2')]) {
    assert.equal(independent({ ...newPage,...pins(sibling, source) }), false)
  }
  assert.equal(independent({ ...newPage,sources: undefined, referenceId:'3:3' }), false)
  assert.equal(independent({ ...newPage,sources: undefined, referenceId:'3:6' }), true)
  assert.equal(independent({ ...newPage,sources:undefined,referenceId:undefined }), false)
  assert.equal(independent({ ...newPage,page:'Canon' }), false)
  assert.equal(independent({ ...newPage,operation:'write' }), false)
  assert.equal(independent(undefined), false)
})

test('edits and appends require a separate draft, destination and disjoint dependencies', () => {
  const revise = { action:'revise', title:'Atlas', operation:'e', parentOperation:'other', pageId:'9:1', ...pins(sibling) }
  assert.equal(independent(revise), true)
  assert.equal(independent({...revise, parentOperation:'draft'}), false)
  assert.equal(independent({...revise, pageId:'3:1'}), false)
  const append = { ...revise, action:'promote', destination:{name:'Elsewhere',id:'7:1'} }
  assert.equal(independent(append), true)
  assert.equal(independent({...append, destination:{id:'3:1',name:'Renamed'}}), false)
  assert.equal(independent({...append, destination:{name:'Canon'}}), false)
  assert.equal(independent({...append, ...pins(pin('3:1','3:2'))}), false)
})

test('paint review isolates the derived page, sources and components across write types', () => {
  const source = { title: 'Atlas', operation: 'derive', page: 'Master', sources: [pin('1:1','1:2')] }
  const draft = { pageId: '3:1', frameIds: ['3:2'] }
  const evidence = { data: { frames: [{ layers: [{id:'3:2'}, {id:'3:3', mainComponentId:'9:1'}] }] },
    reference: { sources: [{layers:[{id:'1:2'}, {id:'1:3'}]}] } }
  const separate = { ...newPage, ...pins(pin('4:1','4:2')) }
  const accepts = fields => independentOfDraft(source, draft, evidence, { ...separate, ...fields })
  const edit = { action:'revise', parentOperation:'other', pageId:'4:1' }
  const copy = { ...edit, action:'promote', destination:{ name:'Canon', id:'5:1' } }
  for (const ok of [{}, edit, copy]) assert.equal(accepts(ok), true)
  for (const bad of [newPage, {binding:{}}, {page:'Master'}, {sources:[]},
    {...edit, pageId:'3:1'}, {...edit, parentOperation:'derive'}, {...copy, destination:{id:'1:1'}},
    {...copy, destination:{name:'Master'}}, ...['1:2','1:3','3:2','3:3','9:1'].map(id =>
      pins(...separate.sources, pin('4:1',id,'4:3')))]) assert.equal(accepts(bad), false)
})

test('an unrelated append retains the same input checks as a new draft during a scoped hold', () => {
  const from = { ...plan, sources:[pin('1:1','1:2')] }
  const output = { pageId:'3:1', frameIds:['3:2'] }
  const frames = [{layers:[{id:'3:2'}, {id:'3:3',mainComponentId:'9:1'}]}]
  const inputs = [{layers:[{id:'1:2'}, {id:'1:3'}]}]
  const evidence = { data:{frames}, reference:{sources:inputs} }
  const target = {...newPage, ...pins(pin('4:1','4:2')), effect:'append-draft-frames', appendTo:'5:1'}
  const accepts = (edits,ids = []) => [
    independentOfDraft(from, output, evidence, {...target,...edits}, ids),
    independentOfPromotion(plan, ack, copies, {...target,...edits}, ids,
      [{layers:[{id:'2:2',mainComponentId:'9:1'}]}])
  ]
  for (const fields of [{}, {sources:undefined,referenceId:null,reference:null,referenceHash:null}]) {
    assert.deepEqual(accepts(fields),[true,true])
  }
  for (const fields of [{appendTo:'3:1'},{appendTo:'3:2'},{appendTo:'name'},{appendTo:undefined},
    {effect:newPage.effect},{binding:{}},{sources:[]},{sources:undefined,referenceId:null},
    pins(pin('4:1','3:3','4:2'))]) assert.deepEqual(accepts(fields),[false,false])
  for (const dependency of ['3:2','3:3','9:1']) assert.deepEqual(accepts({},['4:2',dependency]),[false,false])
  assert.equal(accepts({appendTo:'1:1'})[0],false)
  assert.equal(accepts({appendTo:'2:1'})[1],false)
})
