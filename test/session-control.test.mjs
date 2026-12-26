import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, validate } from '../src/commands.mjs'
import { initialize, paths } from '../src/local.mjs'
import { run } from '../src/main.mjs'
import { openSocket } from '../src/socket.mjs'

const actions = ['session-status', 'reconnect']

test('connection controls accept only an explicit v4 session UUID', () => {
  const session = randomUUID()
  for (const action of actions) {
    const args = [action, '--session', session]
    assert.deepEqual(parse(args), { action, session })
    assert.throws(() => parse([action]))
    assert.throws(() => parse([action, '--session', session.slice(0, 14) + '3' + session.slice(15)]))
    for (const extra of [['1:2'], ['--title', 'A'], ['--session', session], ['--pair-code', '00000000'],
      ['--operation', randomUUID()], ['--apply', randomUUID()], ['--once']]) {
      assert.throws(() => parse([...args, ...extra]))
    }
    for (const extra of [{ target: {} }, { grant: {} }, { request: {} }, { operation: session }]) {
      assert.throws(() => validate({ action, session, ...extra }))
    }
  }
})

test('connection controls never launch or fall through to another session on refusal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-'))
  const root = join(dir, 'home')
  const session = randomUUID()
  const opts = { root, driver: {}, launch() { assert.fail('unexpected launch') } }
  const cli = action => run(parse([action, '--session', session]), opts)
  const calls = []
  const closes = []
  t.after(() => {
    for (const close of closes) close()
    rmSync(dir, { recursive: true, force: true })
  })
  await assert.rejects(cli('session-status'), /session-unavailable/)
  assert.equal(existsSync(root), false)
  initialize(root)
  const { socket } = paths(root)
  await assert.rejects(cli('reconnect'), /session-unavailable/)
  closes.push(await openSocket(socket + '.a', job => {
    calls.push(['author', job])
    return { type: 'author' }
  }))
  for (const action of actions) assert.deepEqual(await cli(action), { type: 'author' })
  closes.push(await openSocket(socket, job => {
    calls.push(['reader', job])
    if (job.action === 'reconnect') throw Error('session-reconnecting')
    return { type: 'reader' }
  }))
  assert.deepEqual(await cli('session-status'), { type: 'reader' })
  await assert.rejects(cli('reconnect'), /session-reconnecting/)
  assert.deepEqual(calls, ['author', 'reader'].flatMap(role => actions.map(action => [role, { action, session }])))
})
