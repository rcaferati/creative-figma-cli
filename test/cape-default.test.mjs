import test from 'node:test'
import assert from 'node:assert/strict'
import { needsPreview, previewCommand } from '../src/cape-preview.mjs'
import { guidedResult } from '../src/onboarding.mjs'

test('paired CLI renders new drawings once and leaves native operations alone', () => {
  for (const values of [{blank:true}, {destination:'1:2'}, {sources:'1:2,2:3'}]) {
    assert.equal(needsPreview(values,undefined,true),true)
    assert.equal(needsPreview(values,{printHash:'p'},true),false)
    assert.equal(needsPreview(values,undefined,false),false)
  }
  for (const key of ['derive','native-only','index','reference','from-node','apply'])
    assert.equal(needsPreview({[key]:true},undefined,true),false)
})

test('checked prints stay in the handoff for both autonomous and manual policies', () => {
  const plan = {operation:'id',action:'explore'}
  const handoff = {recipe:'original', print:'print'}
  for (const mode of ['manual','autonomous']) {
    const {next} = guidedResult({plan,digest:'hash',handoff}, ['explore'], 'darwin', {mode})
    assert.ok(next.includes(mode==='manual'?' approve ':' apply '))
    assert.match(next,/--recipe RECIPE --print PRINT/)
  }
  assert.doesNotMatch(guidedResult({plan,digest:'hash'},['explore']).next,/--print/)
})

test('local rendering rejects ambiguous inputs and editor arguments before starting a renderer',async () => {
  await assert.rejects(previewCommand(['--inputs','x','--sources','1:3']),/conflicting-source-inputs/)
  await assert.rejects(previewCommand(['--recipe','a','--recipe','b']),/unexpected-options/)
  await assert.rejects(previewCommand(['--apply','id']),/Unknown option/)
})
