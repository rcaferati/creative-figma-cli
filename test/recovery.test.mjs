import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setup } from './support/drawing.mjs'
import { recheck, reconcileOperation, retryingObserver } from '../src/recovery.mjs'
import { guidedResult, hint, onboarding } from '../src/onboarding.mjs'
import { inspect, status } from '../src/journal.mjs'
import { baseline } from '../src/revise.mjs'

async function loseReply(t, reverse = false) {
  let drop = true
  const ctx = await setup(t, { reverse, fetch(url, opts, driver) {
    if (drop && url.endsWith('/complete')) {
      drop = false
      driver.takeover()
      throw Error('lost confirmation')
    }
  } })
  const { root, dir, grant: { operation }, runtime, figma, driver } = ctx
  await assert.rejects(ctx.execute(), /write-unresolved/)
  const original = readFileSync(join(dir, 'interruption.json'))
  const state = () => inspect(root, operation)
  assert.equal(state().status, 'write-unresolved')
  runtime.codeFromEditor = async role => {
    assert.equal(role, 'observer')
    const script = readFileSync(join(root, 'bridge', 'code.js'), 'utf8')
    assert.doesNotMatch(script, /drawTwin|figma\.createPage\(|\.setPluginData\(|post\('authorize'/)
    return driver.code
  }
  t.after(() => {
    assert.equal(driver.endpoints.filter(p => p === '/authorize').length, 1)
    assert.equal(ctx.stats.pages, 1)
  })
  return { ...ctx, operation, state, page: figma.root.children.at(-1),
    async recover() {
      // Ignore stray writer inputs even when called from a trusted script.
      const result = await reconcileOperation(root, operation, { ...runtime, grant: ctx.grant,
        source: 'drawTwin', prepare() { assert.fail('observer cannot prepare') } })
      assert.deepEqual(readFileSync(join(dir, 'interruption.json')), original)
      assert(!existsSync(join(dir, 'created.json')))
      return result
    } }
}

const backgroundKey = 'RecoveryTarget42'

test('keyed recovery waits through a transient launch failure and never repeats the writer or prompts', async t => {
  const d = await loseReply(t)
  const { driver, runtime } = d
  const { launch } = driver
  let attempts = 0
  runtime.backgroundKey = backgroundKey
  runtime.codeFromEditor = () => assert.fail('unexpected terminal prompt')
  driver.launch = async options => {
    assert.equal(options.command, 'Pair')
    assert.equal(options.backgroundKey, backgroundKey)
    assert.equal(options.title, d.input.title)
    assert.equal(options.write, false)
    attempts++
    if (attempts === 1) throw Object.assign(Error('private text'), { code: 'editor-not-ready' })
    if (attempts === 2) throw Error('figma-foreground')
    const desktop = await launch(options)
    assert.ok(!readFileSync(join(d.root, 'bridge', 'code.js'), 'utf8').includes(backgroundKey))
    return { ...desktop, readPairingCode: () => driver.code }
  }
  const recovered = await d.recover()
  assert.equal(recovered.status, 'verified')
  assert.equal(recovered.acknowledged, false)
  assert.equal(attempts, 3)
  const reviewed = await recheck(d.root, d.operation, runtime, 'explore')
  assert.equal(reviewed.status, 'verified')
  assert.equal(attempts, 4)
  assert.deepEqual(d.state().attempts.map(entry => entry.status), ['verified', 'verified'])
  assert.ok(!JSON.stringify([recovered, reviewed, d.state()]).includes(backgroundKey))
  assert.equal(d.scripts.filter(entry => entry.writer).length, 1)
})

test('a busy keyed observer stops after two retries and leaves the lost write unresolved', async t => {
  const d = await loseReply(t)
  let attempts = 0
  d.runtime.backgroundKey = backgroundKey
  d.driver.launch = async () => { attempts++; throw Error('menu-busy') }
  d.runtime.driver = retryingObserver(d.driver)
  const result = await d.recover()
  assert.equal(attempts, 3)
  assert.equal(result.status, 'write-unresolved')
  assert.equal(result.reason, 'pairing-deferred')
  assert.equal(result.stage, 'launch')
  assert.equal(result.role, 'observer')
  assert.equal(d.state().attempts.length, 1)
  assert.equal(d.state().latestAttempt.reason, 'pairing-deferred')
  assert.equal(status(d.root).attention.length, 1)
})

test('writes, interactive observers, identity failures and armed launches cannot be retried', async () => {
  const options = { command: 'Pair', write: false, backgroundKey, onReady() {} }
  for (const [input, code, armed] of [
    [{ write: true }, 'menu-busy'], [{ write: undefined }, 'menu-busy'],
    [{ backgroundKey: undefined }, 'editor-not-ready'], [{}, 'editor-not-ready', true],
    [{}, 'document-mismatch'], [{}, 'desktop-context-lost'], [{}, 'background-plugin-unconfirmed'],
    [{}, 'target-ambiguous-or-unselected'], [{}, 'dispatch-interrupted'], [{}, 'pairing-notification-unavailable'],
    [{}, 'figma-hidden'], [{}, 'window-minimized'], [{}, 'inactive-target-required']
  ]) {
    let attempts = 0
    const observer = retryingObserver({ async launch({ onReady }) {
      attempts++
      if (armed) await onReady()
      throw Error(code)
    } })
    await assert.rejects(observer.launch({ ...options, ...input }), { message: code })
    assert.equal(attempts, 1, code)
  }
})

test('cancellation during readiness backoff leaves the pending operation in the journal', async t => {
  const d = await loseReply(t)
  const controller = new AbortController()
  let attempts = 0
  Object.assign(d.runtime, { backgroundKey, signal: controller.signal })
  d.driver.launch = async () => {
    attempts++
    setImmediate(() => controller.abort())
    throw Error('editor-not-ready')
  }
  const result = await d.recover()
  assert.equal(attempts, 1)
  assert.equal(result.reason, 'operation-cancelled')
  assert.equal(d.state().status, 'write-unresolved')
})

test('background guidance retains the pairing method without printing the key or mixing transports', () => {
  const proposal = { plan: { action: 'explore', operation: 'ID' }, digest: 'digest' }
  for (const pin of [['--background-key', backgroundKey], ['--background-key=' + backgroundKey]]) {
    const args = ['explore', '--recipe', 'last-light', ...pin]
    const result = guidedResult(proposal, args, 'darwin')
    assert.equal(result.next, 'creative-figma apply --operation ID --recipe last-light --background-key KEY')
    assert.ok(!JSON.stringify(result).includes(backgroundKey))
    assert.doesNotMatch(guidedResult({ ...proposal, session: 'SESSION' }, args).next, /--background-key/)
    assert.match(guidedResult(proposal, args, 'darwin', { mode: 'manual' }).next,
      /approve --operation ID --recipe last-light --background-key KEY$/)
    const superseded = { status: 'superseded', next: 'creative-figma reconcile --operation ID' }
    assert.equal(guidedResult(superseded, ['reconcile', ...pin]).next, superseded.next + ' --background-key KEY')
  }
  const guide = onboarding('darwin')
  for (const command of [guide.steps[1].command, guide.steps[2].command,
    guide.desktop.review, guide.desktop.verify, guide.desktop.reconcile]) {
    assert.match(command, /--background-key KEY$/)
  }
  assert.match(guide.desktop.read, /--file-key KEY$/)
  assert.match(guide.desktop.scope, /Reuse a matching resident first/)
  assert.match(guide.desktop.handoff, /up to 30 seconds before dispatch/)
  assert.match(guide.desktop.recovery, /pairing-deferred.*Nothing is queued/)
  const windows = onboarding('win32')
  assert.equal(windows.desktop, undefined)
  assert.doesNotMatch(JSON.stringify(windows.steps), /--background-key/)
  for (const code of ['pairing-deferred', 'figma-foreground', 'figma-hidden', 'window-minimized',
    'menu-busy', 'editor-not-ready', 'inactive-target-required', 'target-ambiguous-or-unselected']) {
    assert.match(hint(code), /Leave .*view untouched/)
    assert.match(hint(code), /Never ask the user to switch pages.*apps.*close a menu.*pause a review/)
  }
  assert.match(hint('pairing-deferred'), /never dispatched.*Nothing is queued/)
  assert.match(hint('pairing-deferred'), /without a question.*Never loop or replay/)
  assert.doesNotMatch(hint('background-plugin-unconfirmed'), /never dispatched|Nothing is queued/)
})

for (const reverse of [false, true]) {
  test('a delayed draft is verified in its original logical order, reverse=' + reverse, async t => {
    const d = await loseReply(t, reverse)
    const delayed = d.figma.root.children.pop()
    const absent = await d.recover()
    assert.equal(absent.status, 'write-unresolved')
    assert.equal(absent.reason, 'draft-not-found')
    assert(!existsSync(join(d.dir, 'recovered.json')))
    assert.equal(status(d.root).attention.length, 1)
    await assert.rejects(d.execute(), /operation-already-used/)
    d.figma.root.children.push(delayed)
    const result = await d.recover()
    assert.equal(result.status, 'verified')
    assert.equal(result.acknowledged, false)
    assert.deepEqual(result.frames.map(f => f.name), ['One', 'Two'])
    assert.deepEqual(result.order, delayed.children.map(f => f.id))
    assert.equal(d.state().acknowledged, false)
    assert.equal(d.state().status, 'verified')
    assert.deepEqual(d.state().attempts.map(a => a.status), ['write-unresolved', 'verified'])
    assert.equal(status(d.root).attention.length, 0)
    const base = baseline(d.root, d.operation, basename(result.directory))
    assert.equal(base.request.pageId, delayed.id)
    assert.equal((await d.inspect()).status, 'verified')
    await assert.rejects(d.execute(), /operation-already-used/)
    // Keep historical evidence, but surface a later unsuccessful observation.
    d.stats.failRender = true
    assert.equal((await d.recover()).previouslyVerified, true)
    assert.equal(d.state().status, 'verified')
    assert.equal(status(d.root).attention.length, 1)
  })
}

const key = 'creative-figma-completed'
test('recheck a recovered pointer if an interruption prevented the final review receipt', async t => {
  const d = await loseReply(t)
  const { directory } = await d.recover()
  // Model a stop between saving the pointer and publishing the first receipt.
  unlinkSync(join(directory, 'verified.json'))
  for (const entry of readdirSync(d.dir)) {
    if (entry.startsWith('reconcile-')) unlinkSync(join(d.dir, entry))
  }
  const original = d.page.getPluginData(key)
  d.page.setPluginData(key, '')
  assert.equal((await d.recover()).reason, 'draft-checkpoint-missing')
  assert.equal(d.state().status, 'write-unresolved')
  d.page.setPluginData(key, original)
  assert.equal((await d.recover()).status, 'verified')
})

test('a busy observer before writer confirmation does not invalidate the later proof', async t => {
  let early
  const d = await setup(t, { async fetch(url) {
    if (url.endsWith('/complete') && !early) {
      early = await reconcileOperation(d.root, d.grant.operation, d.runtime)
    }
  } })
  const report = await d.execute()
  assert.equal(early.status, 'write-unresolved')
  assert.equal(early.reason, 'bridge-not-idle')
  assert.equal(early.stage, 'prepare')
  assert.equal(report.status, 'verified')
  assert.equal(inspect(d.root, report.operation).status, 'verified')
  assert.equal(status(d.root).attention.length, 0)
})

for (const [name, reason, change] of [
  ['matching name without provenance', 'wrong-draft', d => d.page.setPluginData('creative-figma-operation', '')],
  ['unfinished recipe', 'draft-checkpoint-missing', d => d.page.setPluginData(key, '')],
  ['truncated marker', 'draft-checkpoint-invalid', d => d.page.setPluginData(key, '{')],
  ['wrong checkpoint', 'draft-checkpoint-invalid', d =>
    d.page.setPluginData(key, JSON.stringify({ ...JSON.parse(d.page.getPluginData(key)), checkpoint: 'other' }))],
  ['duplicate page', 'draft-ambiguous', d => d.figma.root.children.push({ ...d.page, id: '10:10', name: 'Copy' })],
  ['reordered frames', 'draft-changed', d => d.page.children.reverse()],
  ['changed reference', 'reference-changed', d => { d.figma.currentPage.children[0].name = 'Edited' }],
  ['changed page during export', 'draft-changed', d => {
    const target = d.page.children[0]
    const render = target.exportAsync
    target.exportAsync = opts => { d.page.setPluginData(key, 'changed'); return render.call(target, opts) }
  }],
  ['legacy permit', 'draft-checkpoint-invalid', d => {
    const path = join(d.dir, 'issued.json')
    const permit = JSON.parse(readFileSync(path))
    delete permit.checkpoint
    writeFileSync(path, JSON.stringify(permit))
  }]
]) {
  test(name + ' cannot clear a lost draw confirmation', async t => {
    const d = await loseReply(t)
    change(d)
    const report = await d.recover()
    assert.equal(report.status, 'write-unresolved')
    assert.equal(report.reason, reason)
    assert.equal(d.state().latestAttempt.reason, reason)
    assert.equal(d.state().status, 'write-unresolved')
    assert(!existsSync(join(d.dir, 'recovered.json')))
  })
}

test('an approved draw failing at page creation stays unresolved after an empty observation', async t => {
  const d = await setup(t)
  d.figma.createPage = () => { throw Error('private error text') }
  const id = d.grant.operation
  await assert.rejects(d.execute(), e => e.message === 'write-unresolved' &&
    e.operationFailure.stage === 'create-page' && e.operationFailure.reason === 'plugin-task-failed')
  const row = inspect(d.root, id)
  assert.equal(row.stage, 'create-page')
  assert.equal(row.role, 'writer')
  assert.doesNotMatch(JSON.stringify(row), /private error/)
  assert.equal((await reconcileOperation(d.root, id, d.runtime)).reason, 'draft-not-found')
  assert.equal(inspect(d.root, id).stage, 'create-page')
  assert.equal(d.stats.pages, 0)
  assert.equal(d.driver.endpoints.filter(p => p === '/authorize').length, 1)
})

test('refuse an unissued operation locally, then recover a failed review without writer access', async t => {
  const d = await setup(t)
  const recover = () => reconcileOperation(d.root, d.grant.operation, d.runtime)
  await assert.rejects(recover(), /operation-not-issued/)
  assert.equal(d.driver.launches, 1)
  d.stats.failRender = true
  await assert.rejects(d.execute(), /created-unverified/)
  assert.equal(inspect(d.root, d.grant.operation).role, 'observer')
  assert.equal((await recover()).status, 'created-unverified')
  d.stats.failRender = false
  assert.equal((await recover()).status, 'verified')
  assert.equal(d.stats.pages, 1)
  assert.equal(d.driver.endpoints.filter(p => p === '/authorize').length, 1)
})
