import test from 'node:test'
import assert from 'node:assert/strict'
import { retryingObserver } from '../src/session.mjs'
import { waitForPairing } from '../src/pair-readiness.mjs'

const pair = { title:'Design', backgroundKey:'Key', command:'Pair', write:false, onReady() {} }

test('a target change while waiting is terminal, even before arming', async () => {
  let launches = 0
  const observer = retryingObserver({
    async launch() { launches++; throw Error('figma-foreground') },
    async pairingDelay() {},
    async health() { return {ready:false, reason:'document-mismatch'} }
  })
  await assert.rejects(observer.launch(pair), /document-mismatch/)
  assert.equal(launches, 1)
})

test('a single passive budget covers focus races across pre-arm attempts', async () => {
  let elapsed = 0, launches = 0
  const observer = retryingObserver({
    async launch() { launches++; throw Error('figma-foreground') },
    async pairingDelay(ms) { elapsed += ms },
    async health() {
      return elapsed > 18_000 && launches === 1 ? {ready:true} : {ready:false, reason:'menu-busy'}
    }
  })
  await assert.rejects(observer.launch(pair), /pairing-deferred/)
  assert.equal(elapsed, 30_000)
  assert.equal(launches, 2)
})

test('a refusal after arming never polls or reissues Pair', async () => {
  let attempts = 0
  const observer = retryingObserver({
    async launch({onReady}) { attempts++; onReady(); throw Error('figma-foreground') },
    async health() { assert.fail('armed') }
  })
  await assert.rejects(observer.launch(pair), /figma-foreground/)
  assert.equal(attempts, 1)
})

test('cancellation wins over both a pending wait and a late positive response', async () => {
  for (const where of ['delay', 'probe']) {
    const controller = new AbortController()
    const driver = {
      async pairingDelay() { if (where === 'delay') controller.abort() },
      async health() {
        assert.equal(where, 'probe')
        controller.abort()
        return {ready:true}
      }
    }
    await assert.rejects(waitForPairing(driver, {...pair, signal:controller.signal},
      {reason:'figma-foreground'}), {name:'AbortError'})
  }
})

test('a confirmed unsent Pair can revalidate one staged entry against a fresh Desktop probe', async () => {
  let attempts=0, probes=0, arm=0, checked=0, dispatched=0
  const observer=retryingObserver({
    async launch(o) {
      attempts++
      await o.onReady({documentKey:'unavailable'})
      if (attempts===1) throw Error('pair-start-interrupted')
      dispatched++
      return 'sent'
    },
    async health(o) { probes++; assert.equal(o.backgroundKey,pair.backgroundKey); return {ready:true} },
    async pairingDelay() {}
  })
  assert.equal(await observer.launch({...pair,onReady(){ arm++; return () => {checked++} }}),'sent')
  assert.deepEqual([attempts,probes,arm,dispatched],[2,1,1,1])
  assert.ok(checked>=2)
})

test('keyed startup never repeats an uncertain, claimed, changed or unpinned action', async () => {
  for (const mode of ['dispatch-interrupted','helper-interrupted','claimed','changed','no-pin','identity','write','no-key','timeout']) {
    let attempts=0, arm=0, checked=0
    const observer=retryingObserver({
      async launch(o){
        attempts++
        await o.onReady({documentKey:mode==='identity'&&attempts>1?'unverified':'unavailable'})
        if(mode==='dispatch-interrupted'||mode==='helper-interrupted')throw Error(mode)
        throw Error('pair-start-interrupted')
      },
      async health(){ return {ready:true} },
      async pairingDelay(){}
    })
    const job={...pair,onReady(){
      arm++
      if (mode==='no-pin')return
      return () => {
        checked++
        if (mode==='claimed') throw Error('background-plugin-unconfirmed')
        if (mode==='changed' && checked>1) throw Error('bridge-changed')
      }
    }}
    if(mode==='write')job.write=true
    if(mode==='no-key')delete job.backgroundKey
    const code={claimed:'background-plugin-unconfirmed',changed:'bridge-changed',identity:'document-mismatch',
      timeout:'pairing-deferred','no-pin':'pair-start-interrupted',write:'pair-start-interrupted','no-key':'pair-start-interrupted'}[mode]??mode
    await assert.rejects(observer.launch(job),{message:code})
    assert.equal(attempts,mode==='identity'?2:mode==='timeout'?3:1,mode)
    assert.equal(arm,1,mode)
  }
})

test('a cold editor returning from another Space resumes with a single Pair', async () => {
  const states = [
    {ready:false,offSpace:true,reason:'tab-unavailable',reportingRequired:true,inactive:true,registered:true},
    {ready:true,offSpace:true,documentKey:'matching'},
    {ready:false,inactive:true,registered:true,reason:'editor-key-unavailable'},
    {ready:true,offSpace:false,documentKey:'matching'}
  ]
  let checks=0, presses=0
  const driver = {
    async health() { assert.equal(presses,0); return states[checks++] },
    async pairingDelay() { assert.equal(presses,0) },
    async launch() { presses++; return 'sent' }
  }
  assert.equal((await waitForPairing(driver,pair)).ready,true)
  assert.equal(checks,4)
  assert.equal(await retryingObserver(driver).launch(pair),'sent')
  assert.equal(presses,1)
})
