import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { authCommand, authorizationStatus, automaticAuthorization, proposalAuthorization } from '../src/authorization.mjs'
import { guidedResult } from '../src/onboarding.mjs'
import { bindBrowser, browserHome } from '../src/browser-home.mjs'
import { history, inspect } from '../src/journal.mjs'
import { digest, initialize } from '../src/local.mjs'
import { checkGrant } from '../src/plan.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { setup } from './support/drawing.mjs'
import { extraReader, temporaryHome } from './support/home.mjs'

function fixture(t, browser = false) {
  const { root, cleanup } = temporaryHome('cf-auth-')
  t.after(cleanup)
  if (browser) browserHome(root, true)
  else initialize(root)
  return { root, configure: (...args) => authCommand(root, args, async () => {}),
    file: join(root, 'authorization.json') }
}

test('default and explicit policies are per home, redacted and revocable', async t => {
  const a = fixture(t), b = fixture(t)
  assert.deepEqual(authorizationStatus(a.root), { mode: 'autonomous', source: 'default', verification: 'automatic' })
  assert.equal(existsSync(a.file), false)
  const policy = await a.configure('scoped', '--file-key', 'Private123', '--minutes', '20')
  assert.equal(policy.scope, 'document')
  assert.equal(policy.expired, false)
  assert.ok(!JSON.stringify(policy).includes('Private123'))
  const bytes = readFileSync(a.file, 'utf8')
  assert.ok(!bytes.includes('Private123'))
  assert.equal(authorizationStatus(b.root).mode, 'autonomous')
  await b.configure('manual')
  writeFileSync(b.file, bytes)
  assert.throws(() => authorizationStatus(b.root), /invalid-authorization/)
  assert.equal((await a.configure('revoke')).mode, 'manual')
  assert.throws(() => automaticAuthorization(a.root, {}), /manual-approval-required/)
})

test('invalid scope syntax or stale settings cannot broaden authority', async t => {
  const { root, configure, file } = fixture(t)
  await configure('manual')
  const session = randomUUID()
  for (const args of [[], ['status', '--yes'], ['manual', '--minutes', '1'], ['autonomous', '--yes'],
    ['scoped'], ['scoped', '--session', 'x'], ['scoped', '--page-id', '0:1'],
    ['scoped', '--session', session, '--file-key', 'ABC'], ['scoped', '--session', session, '--page-id', '2:1'],
    ['scoped', '--file-key', 'new'], ['scoped', '--file-key', 'A', '--page-id', 'My pages'],
    ['scoped', '--file-key', 'A', '--file-key', 'B'],
    ...['0', '-1', '1441', 'NaN', '1.5'].map(value => ['scoped', '--session', session, '--minutes', value])]) {
    await assert.rejects(authCommand(root, args, assert.fail))
    assert.equal(authorizationStatus(root).mode, 'manual')
  }
  await assert.rejects(authCommand(root, ['autonomous'], () => configure('revoke')), /authorization-changed/)
  assert.equal(authorizationStatus(root).mode, 'manual')
  extraReader(file, true)
  try { assert.throws(() => automaticAuthorization(root, {}), /invalid-authorization/) }
  finally { extraReader(file, false) }
  for (const bad of ['{', 'null', '{"mode":"autonomous"}']) {
    writeFileSync(file, bad)
    assert.throws(() => automaticAuthorization(root, {}), /invalid-authorization/)
  }
  assert.equal((await configure('revoke')).mode, 'manual')
})

test('blocked guidance keeps the proposal ID and never suggests a forbidden apply', async t => {
  const { root, configure, file } = fixture(t)
  const report = { plan: { action: 'explore', operation: randomUUID() }, digest: 'test' }
  function blocked(reason) {
    const result = guidedResult(report, [], process.platform, proposalAuthorization(root, report))
    assert.equal(result.plan.operation, report.plan.operation)
    assert.equal(result.authorization.blocked, reason)
    assert.doesNotMatch(result.next, / apply --/)
  }
  await configure('scoped', '--file-key', 'A', '--page-id', '1:2')
  blocked('outside-authorization-scope')
  await configure('scoped', '--session', randomUUID())
  blocked('outside-authorization-scope')
  const lock = join(root, 'authorization.lock')
  mkdirSync(lock)
  blocked('authorization-busy')
  await assert.rejects(configure('revoke'), /authorization-busy/)
  assert.throws(() => automaticAuthorization(root, report.plan), /authorization-busy/)
  rmdirSync(lock)
  writeFileSync(file, '{')
  blocked('invalid-authorization')
  assert.equal((await configure('revoke')).mode, 'manual')
})

test('page scope tests the write destination by ID, never the name or the copy source', async t => {
  const { root, configure } = fixture(t)
  await configure('scoped', '--file-key', 'A', '--page-id', '4:4')
  const check = (plan, key = 'A') => automaticAuthorization(root, plan, { backgroundKey: key })
  const revision = { action: 'revise', pageId: '4:4' }
  assert.equal(check(revision).mode, 'scoped')
  assert.equal(check({ action: 'promote', pageId: '5:1', destination: { create: false, id: '4:4' } }).mode, 'scoped')
  for (const plan of [{ action: 'explore', page: '4:4' }, { ...revision, pageId: '4:5' },
    { action: 'promote', pageId: '4:4', destination: { create: false, id: '5:1' } },
    { action: 'promote', pageId: '4:4', destination: { create: true, name: '4:4' } }]) {
    assert.throws(() => check(plan), /outside-authorization-scope/)
  }
  assert.throws(() => check(revision, 'B'), /outside-authorization-scope/)
  assert.throws(() => automaticAuthorization(root, revision), /outside-authorization-scope/)
})

test('a rebound browser cannot inherit the file grant even for an identical title', async t => {
  const { root, configure } = fixture(t, true)
  const title = 'Untitled'
  const binding = bindBrowser(root, 'First')
  await assert.rejects(configure('scoped', '--file-key', 'Second'), /backend-target-mismatch/)
  await configure('scoped', '--file-key', 'First')
  assert.equal(automaticAuthorization(root, { title, binding }).mode, 'scoped')
  const other = bindBrowser(root, 'Second')
  assert.throws(() => automaticAuthorization(root, { title, binding }), /backend-target-mismatch/)
  assert.throws(() => automaticAuthorization(root, { title, binding: other }), /outside-authorization-scope/)
})

test('scope expiry caps permit lifetime and never reverts to the autonomous default', async t => {
  const { root, configure } = fixture(t)
  const transport = { backgroundKey: 'ABC' }
  const status = await configure('scoped', '--file-key', 'ABC', '--minutes', '1')
  const operation = randomUUID()
  const deadline = Date.parse(status.expiresAt)
  const plan = { operation, action: 'explore', expiresAt: new Date(deadline + 60000).toISOString() }
  const ctx = { paths: { base: root }, plan, digest: 'a'.repeat(64) }
  const { authorization } = automaticAuthorization(root, plan, transport)
  const grant = { operation, approve: ctx.digest, authorization }
  assert.equal(checkGrant(ctx, grant, transport).until, deadline)
  assert.throws(() => checkGrant(ctx, { ...grant, authorization: undefined }, transport), /independent-approval-required/)
  assert.throws(() => checkGrant(ctx, { ...grant, mode: 'autonomous' }, transport), /independent-approval-required/)
  t.mock.method(Date, 'now', () => deadline)
  assert.equal(authorizationStatus(root).expired, true)
  assert.throws(() => checkGrant(ctx, grant, transport), /authorization-expired/)
  await configure('scoped', '--file-key', 'ABC')
  assert.throws(() => checkGrant(ctx, grant, transport), /authorization-changed/)
})

test('Desktop uses the exact key for both background launches and automatically verifies one scoped write', async t => {
  const backgroundKey = 'ExampleFile'
  const d = await setup(t, {documentHash:digest(backgroundKey)})
  await authCommand(d.root, ['scoped', '--file-key', backgroundKey], async () => {})
  const { authorization } = automaticAuthorization(d.root, { action: 'explore' }, { backgroundKey })
  let launches = 0
  const driver = { async launch(options) {
    assert.equal(options.backgroundKey, backgroundKey)
    launches++
    const handle = await d.driver.launch(options)
    return { ...handle, readPairingCode: async () => d.driver.code }
  } }
  const { operation } = d.grant
  const result = await runReadyWrite(d.root, { operation, recipe: d.input.recipe, backgroundKey },
    { ...d.runtime, driver, codeFromEditor: assert.fail }, () => ({ ...d.grant, authorization }))
  assert.equal(result.status, 'verified')
  assert.equal(launches, 2)
  assert.deepEqual(d.scripts.map(x => x.writer), [false, true, false])
  assert.equal(inspect(d.root, operation).authorizationMode, 'scoped')
  assert.equal(history(d.root)[0].authorizationMode, 'scoped')
  assert.equal(d.driver.endpoints.filter(x => x === '/authorize').length, 1)
})

test('revocation after preflight and before the permit leaves no design change', async t => {
  let root
  const d = await setup(t, { async fetch(url) {
    if (new URL(url).pathname === '/authorize') await authCommand(root, ['revoke'])
  } })
  root = d.root
  const { operation } = d.grant
  const { authorization } = automaticAuthorization(root, { action: 'explore' })
  await assert.rejects(runReadyWrite(root, { operation, recipe: d.input.recipe }, d.runtime,
    () => ({ ...d.grant, authorization })), /authorization-changed/)
  assert.equal(existsSync(join(d.dir, 'issued.json')), false)
  assert.equal(d.stats.pages, 0)
  const row = inspect(root, operation)
  assert.equal(row.status, 'refused')
  assert.equal(row.reason, 'authorization-changed')
  assert.equal(row.authorizationMode, 'autonomous')
})
