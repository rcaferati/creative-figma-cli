import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { temporaryHome } from './support/home.mjs'
import { simulate } from './support/driver.mjs'
import { setup } from './support/drawing.mjs'
import { initialize, ready } from '../src/local.mjs'
import { prepareExplore } from '../src/explore.mjs'
import { context } from '../src/context.mjs'
import { recheck } from '../src/recovery.mjs'
import { guidedResult, hint, onboarding, resolveRecipe } from '../src/onboarding.mjs'
import { read } from '../src/plan.mjs'
import { start } from '../src/session.mjs'
import { run } from '../src/main.mjs'
import { parse } from '../src/commands.mjs'

test('the guide distinguishes a viewed draft from a conflicting edit', () => {
  assert.match(onboarding().editing, /Never ask the user to switch pages/)
  assert.match(hint('wrong-draft'), /draft ID and ownership/)
  assert.match(hint('wrong-draft'), /Never ask the user to switch pages/)
  assert.match(hint('stale-target'), /Preserve concurrent edits/)
})

test('the Desktop guide keeps recipe changes separate from cold pairing and authorization', () => {
  const { desktop } = onboarding('darwin')
  assert.match(desktop.rounds, /new recipe.*earlier rounds.*without another pairing/)
  assert.match(desktop.rounds, /own proposal, permit and verification/)
  assert.equal(desktop.hold, 'creative-figma resident hold --resident UUID')
  assert.equal(desktop.release, 'creative-figma resident release --resident UUID')
  assert.match(desktop.creativeSession, /creativeHoldUntil.*10 minutes.*no write authority/)
  assert.match(hint('resident-hold-unsupported'), /managed Desktop resident/)
  for (const error of ['failed', 'timeout', 'stalled', 'limit']) {
    assert.match(hint('recipe-runtime-' + error), /read-only.*Never switch executors automatically or replay/)
  }
  assert.doesNotMatch(JSON.stringify(onboarding('win32')), /resident hold|resident release/)
})

test('the Windows guide starts on the browser path and uses the npm command shim', () => {
  const windows = onboarding('win32')
  const desktop = onboarding('darwin')
  assert.equal(windows.steps[0].command, 'creative-figma.cmd setup --browser')
  assert.match(windows.steps[0].bind, /--file-key KEY/)
  assert.match(windows.steps[0].effect, /CREATIVE_FIGMA_HOME/)
  assert.match(windows.pairing, /fresh challenge/)
  assert.ok(windows.steps.every(step => step.command.startsWith('creative-figma.cmd ')))
  assert.match(desktop.steps[0].effect, /bring Figma forward.*setup --manual/)
  assert.deepEqual(windows.example, desktop.example)
})

test('approval hints use only bundled aliases or a safe placeholder for custom recipes', () => {
  const operation = randomUUID()
  const proposal = { plan: { action: 'explore', operation }, digest: 'test' }
  for (const [platform, cli] of [['darwin', 'creative-figma'], ['win32', 'creative-figma.cmd']]) {
    const command = cli + ' apply --operation ' + operation
    for (const [value, hint] of [['night-bloom', 'night-bloom'], ['last-light', 'last-light'], ['stack-sources', 'stack-sources'],
      ['./stack-sources', 'RECIPE'], ['./custom $(example).mjs', 'RECIPE']]) {
      for (const args of [['--recipe', value], ['--recipe=' + value]]) {
        const result = guidedResult(proposal, ['explore', '--title', 'stack-sources', ...args], platform)
        assert.equal(result.next, command + ' --recipe ' + hint)
        assert.equal(result.nextActor, 'agent')
        const manual = guidedResult(proposal, args, platform, { mode: 'manual' })
        assert.equal(manual.nextActor, 'operator')
        assert.equal(manual.next, 'Review this proposal and run ' + cli + ' approve --operation ' +
          operation + ' --recipe ' + hint)
      }
    }
    const revision = { ...proposal, plan: { action: 'revise', operation } }
    assert.equal(guidedResult(revision, ['revise'], platform).next, command)
    assert.equal(guidedResult(revision, ['revise'], platform, { mode: 'scoped', scope: 'document' }).next,
      command + ' --background-key KEY')
  }
})

function scenario(t, blank = false) {
  const { root, cleanup } = temporaryHome('cf-onboard-')
  initialize(root)
  const driver = simulate(root)
  const { root: doc, currentPage } = driver.document
  driver.document.fileKey = undefined
  const title = doc.name
  const reference = currentPage.children[0].id
  if (blank) {
    doc.children.splice(1)
    currentPage.children.length = currentPage.selection.length = 0
  }
  const runtime = { root, driver, number: 0, codeFromEditor: async role => {
    assert.equal(role, 'reader')
    assert.ok(!existsSync(readySocket))
    return driver.code
  } }
  const readySocket = ready(root).socket
  const values = { title, page: 'Design proposals', recipe: 'last-light',
    ...(blank ? { blank: true } : { 'from-node': reference }) }
  const cli = (...args) => run(parse(args), { ...runtime, launch: job => start(job, runtime) })
  t.after(async () => {
    try { await cli('end-reads') } catch {}
    await Promise.all(driver.plugins)
    cleanup()
  })
  return { root, driver, runtime, values, cli,
    propose: (flags = values) => prepareExplore(root, { 'native-only': true, ...flags }, runtime),
    receipt: id => read(join(root, 'reads', id, 'receipt.json')) }
}

test('a named reference uses one private pairing for two ordered reads with no writer', async t => {
  const { root, driver, values, receipt, propose } = scenario(t)
  const { plan, digest } = await propose()
  const a = receipt(plan.index)
  const b = receipt(plan.reference)
  assert.equal(a.session, b.session)
  assert.deepEqual([a.read, a.reader, b.read, b.reader], [1, 'private', 2, 'closed'])
  assert.equal(a.request.kind, 'index')
  assert.deepEqual(b.request, { kind: 'layers', target: values['from-node'] })
  assert.equal(plan.referenceId, values['from-node'])
  assert.equal(plan.recipeHash, onboarding().example.sha256)
  assert.equal(driver.launches, 1)
  await Promise.all(driver.plugins)
  assert.equal(driver.closed, 1)
  assert.equal(driver.endpoints.includes('/authorize'), false)
  assert.equal(existsSync(ready(root).socket), false)
  assert.deepEqual(read(join(root, 'operations', plan.operation, 'plan.json')), { plan, digest })
  const { plan: explicit } = await propose({ title: values.title, page: values.page, recipe: resolveRecipe('last-light'),
    index: a.id, reference: b.id })
  assert.equal(explicit.referenceHash, plan.referenceHash)
  assert.equal(driver.launches, 1)
})

test('blank mode captures only the index and preserves custom recipes without executing them', async t => {
  const { root, driver, values, propose, receipt } = scenario(t, true)
  const recipe = join(root, 'original.mjs')
  writeFileSync(recipe, 'export async function draw() { throw Error("never run during preview") }')
  const { plan } = await propose({ ...values, recipe, options: '{"theme":"forest"}' })
  assert.equal(plan.blank, true)
  assert.equal(plan.reference, null)
  assert.equal(plan.options.theme, 'forest')
  assert.equal(receipt(plan.index).reader, 'closed')
  assert.equal(driver.endpoints.filter(e => e === '/result').length, 1)
  assert.equal(driver.document.root.children.length, 1)
  await Promise.all(driver.plugins)
  assert.equal(driver.closed, 1)
  ready(root)
})

test('conflicts, invalid input and recipe syntax fail before launching a reader', async t => {
  const { root, driver, propose, values } = scenario(t)
  const recipe = join(root, 'malformed.mjs')
  writeFileSync(recipe, 'export async function draw( {')
  for (const invalid of [{ blank: true }, { index: randomUUID() }, { reference: randomUUID() },
    { 'from-node': undefined }, { 'from-node': '' }, { page: '' }, { title: '' },
    { recipe }, { options: '[]' }, { options: '{' }]) {
    await assert.rejects(propose({ ...values, ...invalid }))
  }
  assert.equal(driver.launches, 0)
  assert.equal(existsSync(join(root, 'operations')), false)
})

test('invalid scope never reads a second node or silently falls back to blank', async t => {
  const { root, driver, values, propose } = scenario(t)
  await assert.rejects(propose({ ...values, 'from-node': '99:999' }), /unrelated-reference/)
  await assert.rejects(propose({ ...values, 'from-node': undefined, blank: true }), /document-not-blank/)
  assert.equal(driver.endpoints.filter(e => e === '/result').length, 2)
  assert.equal(existsSync(join(root, 'operations')), false)
  await Promise.all(driver.plugins)
  assert.equal(driver.closed, 2)
  ready(root)
})

test('a proposal never consumes or closes an existing reusable reader', async t => {
  const { driver, cli, propose, values } = scenario(t)
  await cli('pair', '--title', values.title)
  await assert.rejects(propose(), /bridge-not-idle/)
  const index = await cli('read', '--title', values.title, '--pair-code', driver.code, '--once')
  assert.equal(index.request.kind, 'index')
  assert.equal(driver.launches, 1)
})

test('a wrong code, expired prompt and loss of context close without reading', async t => {
  const { root, driver, runtime, propose } = scenario(t)
  runtime.codeFromEditor = async () => 'invalid'
  await assert.rejects(propose(), /pairing-failed/)
  const wait = (_, signal) => new Promise((resolve, reject) =>
    signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true }))
  runtime.pairing = 20
  runtime.codeFromEditor = wait
  await assert.rejects(propose(), /pairing-expired/)
  runtime.pairing = 500
  runtime.codeFromEditor = (...args) => { driver.takeover(); return wait(...args) }
  await assert.rejects(propose(), /desktop-context-lost/)
  assert.equal(driver.endpoints.includes('/result'), false)
  assert.equal(existsSync(join(root, 'operations')), false)
  ready(root)
})

test('a recipe changed during pairing cannot create a proposal', async t => {
  const { root, driver, runtime, propose, values } = scenario(t)
  const recipe = join(root, 'change.mjs')
  writeFileSync(recipe, 'export async function art() {}')
  runtime.codeFromEditor = async () => { appendFileSync(recipe, ' '); return driver.code }
  await assert.rejects(propose({ ...values, recipe }), /recipe-changed/)
  assert.equal(existsSync(join(root, 'operations')), false)
  ready(root)
})

test('context only exposes verified frames for one operation, even with the bridge offline', async t => {
  const { root, execute, driver, grant } = await setup(t, { blank: true })
  const id = grant.operation
  assert.throws(() => context(root, 'latest'), /invalid-operation/)
  assert.deepEqual(context(root, id).frames, [])
  const review = await execute()
  const before = driver.launches
  const code = join(root, 'bridge', 'code.js')
  const idle = readFileSync(code)
  writeFileSync(code, 'not idle')
  const result = context(root, id)
  assert.equal(result.status, 'verified')
  assert.equal(result.baseline, basename(review.directory))
  assert.deepEqual(result.frames.map(frame => frame.id), review.frames.map(frame => frame.id))
  assert.equal(driver.launches, before)
  assert.equal(readFileSync(code, 'utf8'), 'not idle')
  writeFileSync(code, idle)
  appendFileSync(join(review.directory, 'layers.json'), ' ')
  assert.equal(context(root, id).status, 'damaged')
  assert.deepEqual(context(root, id).frames, [])
})

test('a failed explicit review hides stale targets until a fresh observation succeeds', async t => {
  const { root, execute, runtime, grant, driver } = await setup(t)
  const id = grant.operation
  await execute()
  assert.equal(context(root, id).frames.length, 2)
  await assert.rejects(recheck(root, id, runtime, 'revise'), /wrong-operation-kind/)
  await assert.rejects(recheck(root, id, { ...runtime, codeFromEditor: async () => 'bad' }, 'explore'))
  const stale = context(root, id)
  assert.equal(stale.baseline, null)
  assert.deepEqual(stale.frames, [])
  assert.match(stale.next, /reconcile/)
  await recheck(root, id, runtime, 'explore')
  assert.equal(context(root, id).frames.length, 2)
  assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 1)
})
