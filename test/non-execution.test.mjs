import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { digest, privateDir } from '../src/local.mjs'
import { once, read } from '../src/plan.mjs'
import { save } from '../src/revision-evidence.mjs'
import { nonExecution, resolveUnused } from '../src/non-execution.mjs'

const hash = value => digest(JSON.stringify(value))

function fixture(t, { stage = 'recheck-baseline', outcome = 'stale-baseline', late = true } = {}) {
  const dir = privateDir(mkdtempSync(join(tmpdir(), 'unused-permit-')), true)
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  const operation = randomUUID()
  const binding = { backend:'browser', workspace:randomUUID(), fileKey:'Testing' }
  const destination = {id:'4:1', name:'Approved', draft:null, tags:[], stamp:''}
  const at = offset => new Date(1000000 + offset).toISOString()
  const frame = { id:'1:1', layers:[] }
  const png = Buffer.from('fixture')
  const plan = { operation, binding, action:'promote', effect:'append-editable-copies', pageId:'1:0',
    referenceId:null, order:['1:1'], parentOperation:randomUUID(), expiresAt:at(60000),
    picks:[{source:frame.id,layerHash:hash(frame),pngHash:digest(png)}],
    destination:{create:false,id:destination.id,hash:hash(destination)} }
  const before = { reference:null, data:{pageId:'1:0', order:plan.order, frames:[frame]}, pngs:[png],
    scope:{parentOperation:plan.parentOperation, destination, index:{}, reference:null,
      view:{page:'0:1', selection:[], zoom:1, center:{x:0,y:0}}} }
  const baseline = save(join(dir,'before'),before)
  once(dir,'started.json',{operation,binding,digest:hash(plan),at:at(-1)})
  once(dir,'issued.json',{binding,operation,instance:'original',checkpoint:randomUUID(),
    before:baseline,at:at(0),deadline:1010000})
  once(dir,'interruption.json',{operation,status:'write-unresolved',role:'writer',reason:outcome,
    stage,at:at(late ? 12534 : 5000)})
  const ctx = {dir,plan,instance:'reopened'}
  const prior = () => {
    save(join(dir,'after-'+randomUUID()),before)
    once(dir,'reconcile-'+randomUUID()+'.json',{operation,role:'observer',stage:'verify',
      reason:'unexpected-copy-count',status:'write-unresolved',at:at(14000)})
  }
  const recover = () => {
    const receipt = 'after-'+randomUUID()
    save(join(dir,receipt),before)
    return resolveUnused(ctx,before,before,receipt)
  }
  return { dir, plan, ctx, prior, recover }
}

test('legacy refusal needs a prior observation and an independent editor, with durable proof', t => {
  const {dir,plan,ctx,prior,recover}=fixture(t)
  assert.equal(recover(),undefined)
  prior()
  ctx.instance='original'
  assert.equal(recover(),undefined)
  ctx.instance='reopened'
  assert.equal(recover().basis.kind,'expired-before-clone')
  assert(nonExecution(dir,plan))
  const first=read(join(dir,'not-executed.json')).captures[0]
  writeFileSync(join(dir,first.name,'frame-1.png'),'changed')
  assert.throws(()=>nonExecution(dir,plan))
})
for (const variation of [{stage:'clone-frame'},{stage:'place-copy'},{outcome:'browser-disconnected'},{late:false}]) {
  test('unchanged manifests cannot excuse '+JSON.stringify(variation), t => {
    const {dir,plan,prior,recover}=fixture(t,variation)
    prior()
    try { recover() } catch (e) { assert.equal(e.message,'invalid-journal') }
    assert.equal(nonExecution(dir,plan),undefined)
  })
}
