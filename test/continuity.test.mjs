import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { idleRequests } from '../bridge/idle.mjs'
import { idleChannel, persistent } from '../src/continuity.mjs'

function fixture(fetch) {
  const delays = [], polls = []
  let checks = 0
  const next = runInNewContext('(' + idleRequests.toString() + ')(channel,token,guard)', {
    channel: { url: 'test:', ticket: 'test', proof: 'host' }, token: 'a'.repeat(64),
    guard() { checks++ },
    setTimeout(done, ms) { delays.push(ms); done() },
    fetch(url, options) {
      assert.equal(url, 'test:/next')
      const { poll, retry } = JSON.parse(options.body)
      polls.push([poll,retry])
      return fetch(poll)
    }
  })
  return { next, delays, polls, checks: () => checks }
}

test('an ordinary dropped idle request retries automatically with a fresh context check', async () => {
  const f = fixture(poll => {
    if (poll < 3) throw Error('timeout')
    return { ok: true, json: () => ({ proof:'host', renew:true }) }
  })
  assert.equal((await f.next()).renew, true)
  assert.deepEqual(f.delays, [150,350])
  assert.deepEqual(f.polls, [[1,false],[2,true],[3,true]])
  assert.equal(f.checks(),4)
  await f.next()
  assert.deepEqual(f.polls.at(-1),[4,false])
})

test('transport loss has a retry ceiling, malformed replies and refusals stop immediately', async () => {
  const down = fixture(() => { throw Error('offline') })
  await assert.rejects(down.next(), /offline/)
  assert.equal(down.polls.length,8)
  assert.equal(down.delays.reduce((a,b) => a+b,0),18750)
  for (const reply of [{ok:false}, {ok:true,json:()=>({proof:'other'})},
    {ok:true,json:()=>{ throw Error('bad-reply') }}]) {
    const f = fixture(() => reply)
    await assert.rejects(f.next(), /refused|unknown-host|bad-reply/)
    assert.deepEqual(f.delays,[])
  }
})

test('a delayed close cannot retire a replacement poll and lost jobs cannot be polled again', async t => {
  const c = idleChannel(assert.fail, promise => promise)
  t.after(() => c.close())
  const data = poll => ({ token:c.token, poll, retry:false })
  const first = new EventEmitter(), second = new EventEmitter()
  const replies = []
  first.destroy = () => { first.destroyed = true }
  c.accept(first,data(1),msg => replies.push(msg))
  const connecting = c.reconnect()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(c.status().state,'reconnecting')
  const challenges = []
  c.accept(new EventEmitter(),data(1),msg => challenges.push(msg))
  assert.deepEqual(challenges,[{renew:true}])
  assert.equal(c.status().state,'reconnecting')
  assert.equal(c.status().reconnects,0)
  assert.equal(c.status().duplicatePolls,1)
  assert.throws(() => c.accept(second,data(1),assert.fail), /invalid-continuation/)
  c.accept(second,data(2),msg => replies.push(msg))
  await connecting
  first.emit('close')
  assert.equal(c.status().state,'connected')
  c.send({ job:'single' })
  assert.throws(() => c.accept(new EventEmitter(),data(3),assert.fail), /unexpected-bridge-message/)
  assert.throws(() => c.send({ job:'single' }),/session-reconnecting/)
  assert.deepEqual(replies,[{ job:'single' }])
  c.complete()
  c.accept(new EventEmitter(),data(3),assert.fail)
  assert.equal(c.status().state,'connected')
  assert.equal(c.status().reconnects,1)
})

test('explicit leases bound both inactivity and total lifetime', () => {
  assert.deepEqual(persistent,{ idle:1800000, lifetime:28800000, reads:4096 })
  assert(Object.isFrozen(persistent))
})
