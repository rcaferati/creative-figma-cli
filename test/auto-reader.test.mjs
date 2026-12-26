import { test } from 'node:test'
import assert from 'node:assert/strict'
import { temporaryHome } from './support/home.mjs'
import { simulate } from './support/driver.mjs'
import { initialize, ready } from '../src/local.mjs'
import { start } from '../src/session.mjs'
import { parse } from '../src/commands.mjs'
import { present, run } from '../src/main.mjs'

const read = ['read', '--title', 'Last Light', '--file-key', 'SampleKey']
function fixture(t, options) {
  const { root, cleanup } = temporaryHome('cf-auto-')
  initialize(root)
  const driver = simulate(root, options)
  const original = driver.launch
  driver.launch = async job => {
    assert.equal(job.command, 'Pair')
    assert.equal(job.write, false)
    assert.equal(job.backgroundKey, 'SampleKey')
    return { ...await original(job), readPairingCode: async () => options?.incorrect ? 'invalid' : driver.code }
  }
  const launch = job => start(job, { root, driver, number:0, autoReader:true })
  const cli = (...args) => run(parse(args), { root, driver, launch, number:0 })
  t.after(async () => {
    await cli('end-reads')
    await Promise.all(driver.plugins)
    cleanup()
  })
  return { root, driver, cli }
}

for (const desktop of [false,true]) {
  test('cold keyed reader releases Desktop after private pairing ' +
    (desktop ? 'without' : 'with') + ' an available plugin key', async t => {
    const { root, driver, cli } = fixture(t, desktop ? {desktopKey:'unverified'} : {})
    if (desktop) driver.document.fileKey = undefined
    const first = await cli(...read)
    assert.equal(first.reader, 'persistent')
    assert.equal(first.desktopReleased, true)
    assert.equal(first.binding, 'paired-instance')
    assert.equal(first.backgroundPaired, true)
    assert.equal(first.documentWrites, 0)
    const checks = driver.checks
    const status = await cli('health', ...read.slice(1))
    assert.equal(status.desktop.transport, 'reader')
    assert.equal(status.identityVerified, false)
    assert.equal(status.ready, true)
    driver.document.currentPage = driver.document.root.children[1]
    await assert.rejects(cli(...read.slice(0, -1), 'OtherKey'), /reader-target-mismatch/)
    await assert.rejects(cli(...read.slice(0, 3)), /reader-target-mismatch/)
    for (let i = 0; i < 5; i++) {
      const next = await cli(...read)
      assert.equal(next.session, first.session)
      assert.equal(present(next).data.pageId, driver.document.currentPage.id)
    }
    assert.equal(driver.launches, 1)
    assert.equal(driver.checks, checks)
    assert.equal((await cli('session-status','--session',first.session)).writeAuthority, false)
    await cli('end-reads')
    ready(root)
  })
}

test('cold one-shot reads retry only before dispatch and leave no reader', async t => {
  const { driver, cli } = fixture(t)
  const launch = driver.launch
  let attempts = 0
  driver.launch = options => {
    if (!attempts++) throw Error('menu-busy')
    return launch(options)
  }
  assert.equal((await cli(...read,'--once')).reader, 'closed')
  assert.equal(attempts, 2)
  assert.equal(driver.launches, 1)
  assert.equal((await cli('end-reads')).ended, false)
})

test('a cold reader without the private editor challenge cannot become resident', async t => {
  const { driver, cli } = fixture(t, {incorrect:true})
  driver.document.fileKey = undefined
  await assert.rejects(cli(...read), /pairing-failed/)
  assert.equal(driver.launches, 1)
  assert.equal((await cli('end-reads')).ended, false)
})

test('a mismatched plugin key blocks cold pairing before any content is read', async t => {
  const { driver, cli } = fixture(t)
  driver.document.fileKey = 'DifferentFile'
  await assert.rejects(cli(...read), /document-mismatch|plugin-context-mismatch/)
  assert.equal(driver.endpoints.includes('/result'), false)
})
