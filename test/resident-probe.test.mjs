import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { authorBundle } from '../bridge/author.mjs'
import { idleChannel } from '../src/continuity.mjs'

function fixture(t) {
  const failures = [], replies = [], deadlines = []
  const timeout = Promise.withResolvers()
  const channel = idleChannel(error => failures.push(error), (ready, ms) => {
    deadlines.push(ms)
    return Promise.race([ready, timeout.promise])
  }, { author: true })
  t.after(() => channel.close())
  function poll(number, options = {}) {
    const stream = new EventEmitter()
    channel.accept(stream, { token: channel.token, poll: number, retry: false, ...options },
      reply => replies.push(reply))
    return stream
  }
  poll(1)
  return { channel, poll, replies, failures, deadlines, timeout }
}

test('only the idle author can issue a challenge, with no work or stop mixed into it', async t => {
  const reader = idleChannel(assert.fail, p => p)
  t.after(() => reader.close())
  assert.equal(reader.probe, undefined)
  assert.equal(reader.pulse, undefined)
  const { channel, replies, poll, failures } = fixture(t)
  assert.throws(() => channel.pulse({}), /unexpected-bridge-message/)
  assert.throws(() => channel.send({ challenge: 'forged' }), /unexpected-bridge-message/)
  for (let n = 1; n <= 2; n++) {
    let finished = false
    const done = channel.probe().then(() => { finished = true })
    await tick()
    const message = replies.at(-1)
    assert.deepEqual(Object.keys(message), ['challenge'])
    assert.match(message.challenge, /^[0-9a-f]{64}$/)
    assert.notEqual(message.challenge, channel.token)
    await assert.rejects(channel.probe(), /session-reconnecting/)
    assert.throws(() => channel.send({ job: {} }), /unexpected-bridge-message/)
    channel.pulse(message)
    await tick()
    assert.equal(finished, false)
    poll(n + 1)
    await done
    assert.deepEqual(channel.status(), { state: 'connected', reconnects: 0, duplicatePolls: 0 })
  }
  assert.notEqual(replies[0].challenge, replies[1].challenge)
  assert.deepEqual(failures, [])
  channel.send({ job: 'ordinary' })
  await assert.rejects(channel.probe(), /session-reconnecting/)
  channel.complete()
  poll(4)
  assert.equal(channel.status().state, 'connected')
})

test('a malformed, replayed, interrupted or skipped exchange retires the author with no resend', async t => {
  for (const fault of ['wrong', 'extra', 'missing', 'duplicate', 'early', 'retry', 'skip', 'token', 'lost', 'close']) {
    const { channel, replies, failures, poll } = fixture(t)
    const done = channel.probe()
    await tick()
    const message = replies[0]
    if (fault === 'wrong') assert.throws(() => channel.pulse({ challenge: 'wrong' }))
    if (fault === 'extra') assert.throws(() => channel.pulse({ ...message, job: {} }))
    if (fault === 'missing') assert.throws(() => channel.pulse(null))
    if (fault === 'early') assert.throws(() => poll(2))
    if (fault === 'close') channel.close()
    if (['duplicate', 'retry', 'skip', 'token', 'lost'].includes(fault)) channel.pulse(message)
    if (fault === 'duplicate') assert.throws(() => channel.pulse(message))
    if (fault === 'retry') assert.throws(() => poll(2, { retry: true }))
    if (fault === 'skip') assert.throws(() => poll(3))
    if (fault === 'token') assert.throws(() => poll(2, { token: 'another' }))
    if (fault === 'lost') poll(2).emit('close')
    await assert.rejects(done)
    assert.equal(channel.status().state, 'closed', fault)
    assert.equal(failures.length, 1, fault)
    assert.equal(replies.length, 1, fault)
    assert.throws(() => channel.pulse(message))
    assert.throws(() => poll(3))
  }
})

test('one bounded deadline covers both the pulse and the next poll', async t => {
  for (const pulsed of [false, true]) {
    const { channel, deadlines, timeout, failures, replies, poll } = fixture(t)
    const done = channel.probe()
    await tick()
    if (pulsed) channel.pulse(replies[0])
    assert.deepEqual(deadlines, [7000])
    timeout.reject(Error('bridge-timeout'))
    await assert.rejects(done, /bridge-timeout/)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].message, 'bridge-timeout')
    assert.equal(channel.status().state, 'closed')
    assert.throws(() => channel.pulse(replies[0]))
    assert.throws(() => poll(2))
    assert.equal(replies.length, 1)
  }
})

// Execute the serialized plugin with only the APIs required to check its
// original view and pairing. No file, network, renderer or design mutations.
async function runAuthor(fault) {
  const challenge = 'c'.repeat(64)
  const config = { url: 'test:', ticket: 'ticket', proof: 'host', title: 'Study', page: 'Draft',
    basePageId: '0:1', pageId: '0:2', parentOperation: 'original', frameIds: [], referenceId: null }
  const calls = []
  const draft = { type: 'PAGE', id: config.pageId, name: config.page, getPluginData: () => config.parentOperation }
  let closed = 0
  const figma = {
    command: 'pair', editorType: 'figma', root: { id: '0:0', name: config.title, children: [draft] },
    currentPage: { id: config.basePageId, selection: [] }, viewport: { zoom: 1 },
    notify: () => ({ cancel() {} }), closePlugin() { closed++ }
  }
  await runInNewContext(authorBundle(config), {
    figma,
    async fetch(url, options) {
      const route = url.slice(config.url.length)
      const body = JSON.parse(options.body)
      calls.push({ route, body, ticket: options.headers['X-Creative-Figma'] })
      const reply = fields => ({ ok: true, json: () => ({ proof: config.proof, ...fields }) })
      if (route === '/claim') return reply({ code: '01234567' })
      if (route === '/bind') return reply({ accept: true, continuation: 'a'.repeat(64) })
      if (route === '/next') {
        if (body.poll > (fault === 'repeat' ? 2 : 1)) return reply({ stop: true })
        if (fault === 'view') figma.viewport.zoom++
        if (fault === 'draft') draft.removed = true
        if (fault === 'mixed') return reply({ challenge, job: {} })
        return reply({ challenge: fault === 'malformed' ? 'x' : challenge })
      }
      if (route === '/pulse') {
        if (fault === 'offline') throw Error('lost')
        if (fault === 'proof') return reply({ proof: 'wrong' })
        if (fault === 'late-view') figma.viewport.zoom++
      }
      return reply({})
    }
  })
  assert.equal(closed, 1)
  assert.ok(calls.every(call => call.ticket === config.ticket))
  return calls
}

test('the serialized author authenticates a single pulse and resumes its original poll sequence', async () => {
  const calls = await runAuthor()
  assert.deepEqual(calls.map(x => x.route), ['/claim', '/bind', '/next', '/pulse', '/next', '/stopped'])
  assert.deepEqual(calls[3].body, { challenge: 'c'.repeat(64) })
  assert.deepEqual(calls[4].body, { ...calls[2].body, poll: 2, retry: false })
})

test('the serialized author checks the bound context and never retries a failed or repeated pulse', async () => {
  for (const fault of ['view', 'draft', 'mixed', 'malformed', 'offline', 'proof', 'late-view', 'repeat']) {
    const calls = await runAuthor(fault)
    const routes = calls.map(x => x.route)
    assert.equal(routes.at(-1), '/blocked', fault)
    assert.equal(routes.filter(x => x === '/pulse').length,
      ['offline', 'proof', 'late-view', 'repeat'].includes(fault) ? 1 : 0, fault)
    assert.equal(routes.filter(x => x === '/next').length, fault === 'repeat' ? 2 : 1, fault)
    assert.ok(!routes.some(x => x.startsWith('/task/')))
  }
})
