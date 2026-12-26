import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { startAuthor, sendAuthor } from '../src/author.mjs'
import { parse, validate } from '../src/commands.mjs'
import { exploreCommand } from '../src/explore.mjs'
import { paths } from '../src/local.mjs'
import { run } from '../src/main.mjs'
import { start } from '../src/session.mjs'
import { setup } from './support/drawing.mjs'

const key = 'PinnedEditor92'
const pin = ['--background-key', key]
const target = ['--title', 'Design']
const pair = ['pair', '--persistent', ...target]
const wrong = code => code === '00000000' ? '11111111' : '00000000'

test('background pairing requires an explicit unique target and never changes fileKey', async () => {
  assert.deepEqual(parse([...pair, ...pin]), {
    action: 'pair', target: { title: 'Design' }, persistent: true, backgroundKey: key
  })
  for (const args of [pair, ['health', ...target]]) {
    for (const value of ['', 'Bad-key', 'X'.repeat(129)]) {
      assert.throws(() => parse([...args, '--background-key', value]), /invalid-background-key/)
    }
    assert.throws(() => parse([...args, ...pin, '--file-key', key]), /conflicting-targets/)
    assert.throws(() => parse([...args, ...pin, ...pin]), /duplicate-flag/)
  }
  assert.throws(() => parse(['health', ...pin]), /exact-title-required/)
  assert.throws(() => parse(['pair', ...target, ...pin]), /persistent-pair-required/)
  assert.throws(() => parse(['pair', '--persistent', '--config', 'unused', ...pin]), /conflicting-targets/)
  assert.throws(() => validate({ action: 'health', backgroundKey: key }), /exact-title-required/)
  for (const action of ['setup', 'probe', 'read', 'end-reads']) {
    assert.throws(() => parse([action, ...pin]), /Unknown option/)
  }
  await assert.rejects(exploreCommand(['author', '--from', randomUUID(), '--background-key', 'X/Y']),
    /invalid-background-key/)
  await assert.rejects(exploreCommand(['review', '--operation', randomUUID(), ...pin]), /Unknown option/)
})

test('health passes the native pin only to the diagnostic', async t => {
  const { root } = await setup(t)
  const queries = []
  const driver = { async health(options) { queries.push(options); return { ready: true } } }
  for (const args of [[], target, [...target, ...pin]]) {
    const info = await run(parse(['health', ...args]), { root, driver })
    assert.equal(info.identityVerified, false)
    assert.ok(!JSON.stringify(info).includes(key))
  }
  assert.deepEqual(queries, [undefined, { title: 'Design' }, { title: 'Design', backgroundKey: key }])
})

// Exercise the real plugin protocol against a disposable mock editor. The
// background challenge must come from this launch, between context checks.
function pinned(d, adapt = desktop => desktop) {
  const { driver, root } = d
  const { launch, checks } = driver
  driver.launch = async options => {
    assert.equal(options.backgroundKey, key)
    assert.equal(options.fileKey, undefined)
    assert.equal(options.command, 'Pair')
    const desktop = await launch(options)
    assert.ok(!readFileSync(paths(root).code, 'utf8').includes(key))
    return adapt({ ...desktop, async readPairingCode() {
      assert.equal(driver.checks, checks + 1)
      return driver.code
    } })
  }
  return checks
}

const startReader = d => start(parse(['pair', '--persistent', '--title', d.figma.root.name, ...pin]),
  { root: d.root, driver: d.driver, number: 0 })
const startWriter = (d, from) => startAuthor(d.root, from, { ...d.runtime, backgroundKey: key,
  codeFromEditor() { assert.fail('unexpected interactive prompt') } })

function privateReceipt(receipt, driver) {
  assert.equal(receipt.desktopReleased, true)
  assert.equal(receipt.backgroundPaired, true)
  assert.ok(!JSON.stringify(receipt).includes(key))
  assert.ok(!JSON.stringify(receipt).includes(JSON.stringify(driver.code)))
}

test('reader verifies the index privately and publishes only after desktop release', async t => {
  const d = await setup(t)
  const { root, driver, figma } = d
  const reads = () => readdirSync(join(root, 'reads'))
  const previous = reads()
  const before = pinned(d, desktop => ({ ...desktop, closed: desktop.closed.then(() => {
    assert.equal(existsSync(paths(root).socket), false)
    assert.deepEqual(reads(), previous)
  }) }))
  const receipt = await startReader(d)
  privateReceipt(receipt, driver)
  privateReceipt(JSON.parse(readFileSync(join(receipt.directory, 'receipt.json'))), driver)
  assert.equal(driver.checks, before + 3)
  assert.equal(receipt.binding, 'paired-instance')
  assert.equal(receipt.documentWrites, 0)
  assert.deepEqual(receipt.request, { kind: 'index' })
  assert.equal(receipt.reader, 'persistent')
  assert.equal(receipt.read, 1)
  const follow = await run(parse(['read', '--title', figma.root.name, '--session', receipt.session]), d)
  assert.equal(follow.reused, true)
  assert.equal(follow.read, 2)
  assert.equal(follow.backgroundPaired, undefined)
  assert.equal(driver.checks, before + 3)
})

for (const reason of ['background-pairing-unavailable', 'pairing-failed', 'invalid-read-evidence', 'desktop-context-lost']) {
  test('reader leaves no session or index on ' + reason, async t => {
    let corrupt = false
    const d = await setup(t, { fetch(url, options) {
      if (!corrupt || !url.endsWith('/result')) return
      const message = JSON.parse(options.body)
      message.result.pages = []
      options.body = JSON.stringify(message)
    } })
    corrupt = reason === 'invalid-read-evidence'
    const { root, driver } = d
    const before = readdirSync(join(root, 'reads'))
    pinned(d, desktop => {
      if (corrupt) return desktop
      if (reason === 'desktop-context-lost') return { ...desktop,
        closed: desktop.closed.then(() => { throw Error(reason) }) }
      return { ...desktop, readPairingCode: reason === 'pairing-failed' ? () => wrong(driver.code) : undefined }
    })
    await assert.rejects(startReader(d), { message: reason })
    assert.equal(existsSync(paths(root).socket), false)
    assert.deepEqual(readdirSync(join(root, 'reads')), before)
  })
}

for (const kind of ['reader','author']) {
  test(kind + ' cannot open a session after a desktop action without a plugin handshake', async t => {
    const d = await setup(t)
    const from = kind === 'author' ? (await d.execute()).operation : undefined
    const local = paths(d.root)
    const idle = readFileSync(local.code)
    const reads = readdirSync(join(d.root, 'reads'))
    let attempts = 0, closes = 0
    const driver = { async launch({ onReady, backgroundKey, command }) {
      attempts++
      assert.equal(backgroundKey, key)
      assert.equal(command, 'Pair')
      await onReady({ documentKey: 'unavailable' })
      const stop = Promise.withResolvers()
      return { closed: stop.promise, close() { closes++; stop.resolve() },
        readPairingCode() { assert.fail('challenge cannot precede the plugin claim') } }
    } }
    const opts = { root: d.root, driver, claimTimeout: 25, number: 0 }
    const attempt = from ? startAuthor(d.root, from, { ...opts, backgroundKey: key }) :
      start(parse(['pair','--persistent','--title',d.figma.root.name,...pin]), opts)
    await assert.rejects(attempt, /background-plugin-unconfirmed/)
    assert.equal(attempts, 1)
    assert.equal(closes, 1)
    assert.deepEqual(readFileSync(local.code), idle)
    assert.deepEqual(readdirSync(join(d.root, 'reads')), reads)
    for (const name of [local.socket,local.socket+'.a']) assert(!existsSync(name))
  })
}

test('a background author permits fresh verification and still refuses an unapproved edit', async t => {
  const d = await setup(t)
  const { operation } = await d.execute()
  const before = pinned(d)
  const info = await startWriter(d, operation)
  const send = job => sendAuthor(d.root, { session: info.session, ...job })
  try {
    privateReceipt(info, d.driver)
    assert.equal(info.writeAuthority, false)
    assert.equal(d.driver.checks, before + 3)
    assert.equal((await send({ action: 'review', operation })).status, 'verified')
    const edit = { action: 'revise', operation: randomUUID() }
    await assert.rejects(send(edit), /independent-approval-required/)
    const grant = { operation: edit.operation, approve: d.grant.approve }
    await assert.rejects(send({ ...edit, grant }), /preflight-required/)
    assert.equal(d.driver.checks, before + 3)
  } finally {
    await send({ action: 'end' })
  }
})

test('a wrong author notification fails closed without interactive fallback', async t => {
  const d = await setup(t)
  const { operation } = await d.execute()
  pinned(d, desktop => ({ ...desktop, readPairingCode: () => wrong(d.driver.code) }))
  await assert.rejects(startWriter(d, operation), /pairing-failed/)
  assert.equal(existsSync(paths(d.root).socket + '.a'), false)
})
