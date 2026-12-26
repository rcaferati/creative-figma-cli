import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { idleChannel } from '../src/continuity.mjs'
import { idleShutdown } from '../src/resident-idle.mjs'

const ready = { ready:true, documentKey:'matching', offSpace:false, inactive:true,
  registered:true, selected:true, menuBusy:false, menuAvailable:true, reportingRequired:false }

function fixture(t, { quietMs = 10_005, probe = () => ready } = {}) {
  t.mock.timers.enable({ apis:['setTimeout', 'Date'], now:Date.UTC(2026,0,1) })
  const channel = idleChannel(assert.fail, p => p, { author:true })
  const counts = { probes:0, retired:0 }
  let number = 0
  function poll(options = {}) {
    const res = new EventEmitter()
    channel.accept(res, { token:channel.token, poll:++number, retry:false, ...options }, () => {})
    return res
  }
  const idle = idleShutdown({
    settleRenewal: signal => channel.settleRenewal(signal),
    eligible: () => channel.status().state === 'connected' ? null : 'connection',
    probe: () => probe(++counts.probes),
    retire: () => counts.retired++
  }, { quietMs })
  t.after(() => { idle.suspend(); channel.close() })
  const stream = poll()
  idle.detached()
  return { idle, stream, counts, poll, channel, tick:ms => t.mock.timers.tick(ms) }
}

test('a routine poll rotation at the second idle check no longer adds two minutes', async t => {
  const d = fixture(t, { quietMs:60_005, probe:n => n === 1 ? { ready:false } : ready })
  for (let i = 1; i <= 6; i++) {
    d.tick(10_000)
    d.poll()
  }
  d.tick(5)
  await flush()
  assert.equal(d.idle.status().held, 'readiness')
  for (let i = 1; i <= 6; i++) {
    d.tick(i === 1 ? 9_995 : 10_000)
    if (i < 6) d.poll()
  }
  d.tick(5)
  assert.equal(d.channel.status().state, 'renewing')
  assert.equal(d.idle.status().checking, true)
  assert.deepEqual(d.counts, { probes:1, retired:0 })
  d.tick(5)
  d.poll()
  await flush()
  assert.deepEqual(d.counts, { probes:2, retired:1 })
  assert.equal(d.idle.status(), undefined)
  assert.equal(d.channel.status().reconnects, 0)
})

test('a poll rotating at the end of the native readiness check gets the same bounded wait', async t => {
  const health = Promise.withResolvers()
  const d = fixture(t, { quietMs:9_995, probe:() => health.promise })
  d.tick(9_995)
  assert.equal(d.counts.probes, 1)
  d.tick(5)
  health.resolve(ready)
  await flush()
  assert.equal(d.idle.status().checking, true)
  d.tick(20)
  d.poll()
  await flush()
  assert.deepEqual(d.counts, { probes:1, retired:1 })
})

for (const fault of ['late', 'buffered', 'retry', 'skipped', 'closed']) {
  test('shutdown still waits for a safe connection after a ' + fault + ' poll', async t => {
    const d = fixture(t)
    d.tick(10_000)
    d.tick(5)
    if (fault === 'late') {
      d.tick(499)
      assert.equal(d.idle.status().checking, true)
      d.tick(1)
      await flush()
      d.poll()
    }
    if (fault === 'buffered') {
      t.mock.timers.setTime(Date.now() + 501)
      d.poll()
    }
    if (fault === 'retry') d.poll({ retry:true })
    if (fault === 'skipped') d.poll({ poll:3 })
    if (fault === 'closed') d.poll().emit('close')
    await flush()
    assert.equal(d.idle.status().held, 'connection')
    assert.equal(d.idle.status().detail, 'renewal-unconfirmed')
    assert.deepEqual(d.counts, { probes:0, retired:0 })
  })
}

test('suspending for a client cancels the renewal grace period across detachments', async t => {
  const d = fixture(t)
  d.tick(10_000)
  d.tick(5)
  d.idle.suspend()
  d.idle.detached()
  const next = d.idle.status()
  d.poll()
  await flush()
  assert.deepEqual(d.idle.status(), next)
  assert.deepEqual(d.counts, { probes:0, retired:0 })
})

test('a real disconnect does not get the routine renewal grace period', async t => {
  const d = fixture(t)
  d.stream.emit('close')
  d.tick(10_005)
  await flush()
  assert.equal(d.channel.status().state, 'reconnecting')
  assert.equal(d.idle.status().held, 'connection')
  assert.deepEqual(d.counts, { probes:0, retired:0 })
})
