import assert from 'node:assert/strict'
import { test } from 'node:test'
import { routingState, refusal } from '../src/operation-state.mjs'
import { deadline, available, remaining } from '../src/availability.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { pairingBudget, waitForPairing } from '../src/pair-readiness.mjs'

test('the same budget includes slow probes, lock waits and pre-arm retries', async ()=>{
  const end = deadline(80)
  let checks = 0
  await available(end, async ()=>{await delay(15)})
  const budget = pairingBudget(end)
  assert.ok(budget.remaining() <= 70)
  await assert.rejects(waitForPairing({async health(){checks++;await delay(95);return {ready:true}}},{},undefined,budget),/pairing-deferred/)
  assert.equal(checks,1)
  assert.equal(remaining(end),0)
  await assert.rejects(available(end,async()=>{checks++}),/route-owner-busy/)
  assert.equal(checks,1)
})

test('busy, idle, interrupted and held do not imply a write outcome',()=>{
  assert.equal(routingState({state:'connected',attached:false}).connection,'idle')
  assert.equal(routingState({state:'connected',attached:true}).connection,'attached')
  assert.equal(routingState({state:'inflight'}).connection,'inflight')
  const deferred = refusal('pairing-deferred')
  assert.equal(deferred.queued,false)
  assert.equal(deferred.routing.dispatch,'unknown')
  assert.equal(deferred.routing.delivery,'unconfirmed')
  const ambiguous = refusal('route-restore-unconfirmed',{issued:true,status:'write-unresolved'})
  assert.equal(ambiguous.pairing,'unconfirmed')
  assert.equal(ambiguous.routing.verification,'pending')
  assert.equal(ambiguous.routing.delivery,'uncertain')
  assert.equal(ambiguous.routing.dispatch,'issued')
  assert.equal(refusal('pair-start-interrupted',{issued:false}).routing.dispatch,'not-issued')
  assert.equal(routingState({status:'promoted-unverified',state:'connected'}).delivery,'observed')
  assert.equal(routingState({status:'verified',operation:'op',acknowledged:false}).dispatch,'issued')
  assert.equal(routingState({status:'verified',operation:'op',outcomes:{observation:'conflict'}}).delivery,'previously-verified')
  assert.equal(routingState({verified:true,documentWrites:0}).delivery,'not-applicable')
  assert.equal(routingState({status:'verified',operation:'op'}).delivery,'verified')
})
