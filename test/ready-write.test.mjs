import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { setup } from './support/drawing.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { apply } from '../src/explore.mjs'
import { inspect } from '../src/journal.mjs'
import { digest, ready } from '../src/local.mjs'

function attempt(d, ask, runtime = d.runtime, input = {}) {
  return runReadyWrite(d.root, { operation: d.grant.operation, recipe: d.input.recipe, ...input }, runtime, ask)
}

function untouched(d) {
  assert.equal(inspect(d.root, d.grant.operation).status, 'prepared')
  for (const file of ['started.json', 'issued.json', 'before', 'created.json', 'interruption.json']) {
    assert.equal(existsSync(join(d.dir, file)), false, file)
  }
  assert.equal(d.stats.pages, 0)
  assert.ok(!d.driver.endpoints.includes('/authorize'))
}

test('a preloaded grant cannot bypass the cold writer verification callback', async t => {
  const d = await setup(t)
  const count = d.driver.endpoints.length
  await assert.rejects(apply(d.root, d.grant.operation, d.input.recipe, d.grant,
    { ...d.runtime, verifiedAt: new Date().toISOString() }), /independent-approval-required/)
  assert.equal(d.driver.endpoints.length, count)
  untouched(d)
})

test('synchronous cancellation cannot spend a proposal or leave a late rejection', async t => {
  const d = await setup(t)
  const controller = new AbortController()
  await assert.rejects(attempt(d, () => {
    controller.abort(new Error('operation-cancelled'))
    throw controller.signal.reason
  }, { ...d.runtime, signal: controller.signal }), /operation-cancelled/)
  untouched(d)
})

for (const blank of [true,false]) test('preflight releases the paired desktop before a draw question, blank=' + blank, async t => {
  const d = await setup(t, { blank })
  const events = []
  const launch = d.driver.launch
  const driver = { async launch(options) {
    const handle = await launch(options)
    const close = handle.close
    return { ...handle, close() { events.push('release'); close() } }
  } }
  const result = await attempt(d, async (preflight, signal) => {
    events.push('question')
    untouched(d)
    assert.deepEqual(events, ['release', 'question'])
    assert.equal(signal.aborted, false)
    assert.equal(preflight.operation, d.grant.operation)
    assert.equal(preflight.action, 'explore')
    assert.equal(preflight.digest, d.grant.approve)
    assert.equal(preflight.writeAuthority, false)
    assert.equal(preflight.desktopReleased, true)
    assert.deepEqual(d.driver.endpoints.slice(-2), ['/preflight','/decision'])
    return d.grant
  }, { ...d.runtime, driver })
  assert.equal(result.status, 'verified')
  assert.deepEqual(events, ['release','question','release'])
  assert.deepEqual(d.scripts.map(s => s.writer), [false,true,false])
  assert.equal(d.stats.pages, 1)
  assert.equal(d.driver.endpoints.filter(x => x === '/authorize').length, 1)
  const started = JSON.parse(readFileSync(join(d.dir,'started.json')))
  assert(started.verifiedAt <= started.at)
  await assert.rejects(attempt(d, assert.fail), /operation-not-prepared/)
})

test('wrong pairing and inaccessible desktop leave no question or spent grant', async t => {
  const d = await setup(t)
  await assert.rejects(attempt(d, assert.fail, { ...d.runtime, codeFromEditor: async () => 'wrong' }), /pairing-failed/)
  untouched(d)
  await assert.rejects(attempt(d, assert.fail, { ...d.runtime,
    driver: { launch() { throw Error('editor-not-ready') } } }), /editor-not-ready/)
  untouched(d)
  assert(ready(d.root))
  assert.equal((await attempt(d, () => d.grant)).status, 'verified')
})

test('stale live reference prevents a prompt', async t => {
  const d = await setup(t)
  d.figma.currentPage.children[0].name += ' changed'
  await assert.rejects(attempt(d, assert.fail), /reference-changed|index-changed/)
  untouched(d)
})

test('decline, cancellation or invalid operator response leaves only the proposal', async t => {
  for (const type of ['decline','cancel','digest']) {
    const d=await setup(t)
    const controller=new AbortController()
    await assert.rejects(attempt(d, async (_ready,signal) => {
      if(type==='decline') throw Error('approval-declined')
      if(type==='cancel') {
        controller.abort(new Error('operation-cancelled'))
        signal.throwIfAborted()
      }
      return {...d.grant,approve:'no'}
    }, {...d.runtime,signal:controller.signal}), /approval-declined|operation-cancelled|independent-approval-required/)
    untouched(d)
    assert(ready(d.root))
  }
})

test('changed recipe during review cannot dispatch even after the answer', async t => {
  const d = await setup(t)
  await assert.rejects(attempt(d, async () => {
    appendFileSync(d.input.recipe, '\n// changed')
    return d.grant
  }), /recipe-changed/)
  untouched(d)
})

test('recapture after approval detects intervening changes before any permit', async t => {
  const d = await setup(t)
  await assert.rejects(attempt(d, async () => {
    d.figma.currentPage.children[0].name += ' changed'
    return d.grant
  }), /reference-changed|index-changed|stale-baseline/)
  assert.equal(d.stats.pages,0)
  assert.equal(existsSync(join(d.dir, 'issued.json')),false)
  assert.equal(inspect(d.root, d.grant.operation).status,'refused')
})

test('a one-shot writer cannot pair against another file with the same title', async t => {
  const d = await setup(t, {documentHash:digest('RequestedFile')})
  d.figma.fileKey = 'AnotherFile'
  await assert.rejects(attempt(d, assert.fail, { ...d.runtime, codeFromEditor:assert.fail },
    {backgroundKey:'RequestedFile'}), /document-mismatch/)
  untouched(d)
})

test('a file key change after preflight prevents a permit', async t => {
  const d = await setup(t, {documentHash:digest('ExpectedFile')})
  const backgroundKey = 'ExpectedFile'
  d.figma.fileKey = backgroundKey
  const driver = { async launch(options) {
    return { ...await d.driver.launch(options), readPairingCode: async () => d.driver.code }
  } }
  await assert.rejects(attempt(d, () => {
    d.figma.fileKey = 'AnotherFile'
    return d.grant
  }, { ...d.runtime, driver }, { backgroundKey }), /context-changed/)
  assert.equal(d.stats.pages, 0)
  assert.equal(existsSync(join(d.dir,'issued.json')),false)
})

test('background key pairs both launches and waits through repeated idle polls without a second question', async t => {
  const d=await setup(t, {documentHash:digest('exampleFile')})
  let prompts=0, launches=0
  const driver={async launch(options) {
    assert.equal(options.backgroundKey,'exampleFile')
    launches++
    const handle=await d.driver.launch(options)
    return {...handle,readPairingCode: async()=>d.driver.code}
  }}
  const result=await attempt(d,async()=>{
    prompts++
    await new Promise(r=>setTimeout(r,2400))
    return d.grant
  },{...d.runtime,driver,codeFromEditor:assert.fail},{backgroundKey:'exampleFile'})
  assert.equal(result.status,'verified')
  assert.equal(prompts,1)
  assert.equal(launches,2)
  assert(d.driver.endpoints.filter(x=>x==='/decision').length>=2)
})

test('changed view while a decision is pending cancels the prompt without writing', async t => {
  const d=await setup(t)
  await assert.rejects(attempt(d,async(_receipt,signal)=>{
    d.figma.viewport.zoom+=1
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    return d.grant
  }), /context-changed/)
  untouched(d)
})

