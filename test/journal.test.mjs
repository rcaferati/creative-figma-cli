import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync,
  readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { extraReader, temporaryHome } from './support/home.mjs'
import { checkBrowserWrites, history, inspect, pendingProposal, status, unresolvedWrites } from '../src/journal.mjs'
import { digest } from '../src/local.mjs'
import { once } from '../src/plan.mjs'
import { reconcileOperation } from '../src/recovery.mjs'
import { applyRevision, previewRevision } from '../src/revise.mjs'
import { setup } from './support/drawing.mjs'
import { editableFrames } from './support/editable.mjs'

function temporary(t) {
  const { root, cleanup } = temporaryHome('cf-history-')
  t.after(cleanup)
  return root
}

const at = second => new Date(1700000000000 + second * 1000).toISOString()
function proposal(root, action = 'explore', binding) {
  const group = { explore: 'operations', revise: 'revisions', promote: 'promotions' }[action]
  const operation = randomUUID()
  const dir = join(root, group, operation)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const hash = digest('sample')
  const plan = { version: 1, operation, action, binding, expiresAt: at(900), title: 'PRIVATE title',
    page: 'PRIVATE page', referenceId: '1:2', options: { copy: 'PRIVATE copy' }, index: randomUUID(),
    reference: randomUUID(), recipeHash: hash, referenceHash: hash, indexHash: hash,
    parentOperation: randomUUID(), parentDigest: hash, pageId: '2:1', order: ['2:2'],
    edit: { frame: '2:2', node: '2:3', property: 'characters', value: 'PRIVATE edit' },
    destination: { name: 'PRIVATE destination', create: true }, picks: [{ source: '2:2' }] }
  const sum = digest(JSON.stringify(plan))
  once(dir, 'plan.json', { plan, digest: sum })
  const start = time => once(dir, 'started.json', { operation, binding, digest: sum, at: at(time) })
  const issue = () => once(dir, 'issued.json', { operation, at: at(3), deadline: Date.parse(at(13)) })
  return { dir, operation, start, issue, plan, row: () => inspect(root, operation) }
}

test('browser and parent gates distinguish an unissued proposal from missing permit evidence', t => {
  const root = temporary(t)
  const binding = { backend: 'browser', workspace: randomUUID(), fileKey: 'A' }
  const work = proposal(root, 'promote', binding)
  const gate = () => checkBrowserWrites(root, binding)
  const children = () => unresolvedWrites(root, work.plan.parentOperation)
  assert.doesNotThrow(gate)
  work.start(2)
  mkdirSync(join(work.dir, 'before'), { mode: 0o700 })
  once(work.dir, 'interruption.json', { operation: work.operation, status: 'refused', at: at(3) })
  assert.equal(children().size, 0)
  assert.doesNotThrow(gate)
  for (const file of ['promoted.json', 'browser-proof.json', 'verified.json', 'writer-view.json',
    'reconcile-' + randomUUID() + '.json', 'after-' + randomUUID()]) {
    once(work.dir, file, {})
    assert.equal(work.row().status, 'damaged')
    assert.throws(gate, /write-unresolved/)
    assert.throws(children, /invalid-journal/)
    assert.doesNotThrow(() => checkBrowserWrites(root, { ...binding, fileKey: 'B' }))
    renameSync(join(work.dir, file), join(work.dir, 'away-' + file))
    assert.doesNotThrow(gate)
  }
})

test('empty, absent or staged bridge homes are never initialized or reset by local commands', t => {
  const base = temporary(t)
  const root = join(base, 'absent')
  assert.deepEqual(status(root), { total: 0, counts: {}, attention: [] })
  assert(!existsSync(root))
  assert.throws(() => inspect(base, randomUUID()), /operation-not-found/)
  assert.throws(() => inspect(base, '../x'), /invalid-operation/)
  const a = proposal(base)
  const b = proposal(base, 'revise')
  const c = proposal(base, 'promote')
  assert.equal(a.row().status, 'prepared')
  a.start(1)
  b.start(2)
  c.start(3)
  once(b.dir, 'interruption.json', { operation: b.operation, at: at(4), status: 'refused',
    reason: 'desktop-context-lost', stage: 'pair', role: 'writer' })
  mkdirSync(join(base, 'bridge'))
  const code = join(base, 'bridge', 'code.js')
  writeFileSync(code, 'PRIVATE staged entry')
  const names = () => readdirSync(base, { recursive: true }).sort()
  const before = names()
  const rows = history(base)
  assert.deepEqual(rows.map(r => r.operation), [b.operation, c.operation, a.operation])
  assert.deepEqual(rows.map(r => r.action), ['revise', 'promote', 'explore'])
  assert.equal(rows[0].stage, 'pair')
  assert.equal(rows[0].role, 'writer')
  assert.equal(rows[0].issued, false)
  assert.deepEqual(status(base).counts, { started: 2, refused: 1 })
  assert.deepEqual(status(base).attention, rows.slice(1))
  assert(!JSON.stringify([rows, b.row()]).includes('PRIVATE'))
  assert(!JSON.stringify(rows).includes(base))
  assert.deepEqual(names(), before)
  assert.equal(readFileSync(code, 'utf8'), 'PRIVATE staged entry')
})

test('legacy permit without confirmation stays unresolved even after a later empty observation', t => {
  const root = temporary(t)
  const { operation, dir, start, issue, row } = proposal(root)
  start(1)
  issue()
  assert.equal(row().status, 'write-unresolved') // process died before any interruption record
  once(dir, 'interruption.json', { operation, at: at(4), status: 'write-unresolved', reason: 'plugin-task-failed' })
  once(dir, 'reconcile-' + randomUUID() + '.json', {
    operation, at: at(9), status: 'write-unresolved', reason: 'draft-not-found', role: 'observer', stage: 'observe'
  })
  const result = row()
  assert.equal(result.status, 'write-unresolved')
  assert.equal(result.issued, true)
  assert.equal(result.acknowledged, false)
  assert.equal(result.stage, null)
  assert.equal(result.reason, 'plugin-task-failed')
  assert.equal(result.latestAttempt.reason, 'draft-not-found')
  assert.equal(result.next, 'creative-figma reconcile --operation ' + operation)
  assert.deepEqual(result.milestones.map(m => m.event), ['prepared', 'started', 'issued', 'interrupted'])
  assert.deepEqual(status(root).attention, history(root))
  once(dir, 'reconcile-' + randomUUID() + '.json', { operation, at: at(10), status: 'verified' })
  assert.equal(row().status, 'damaged') // a summary alone cannot establish success
})

test('journal diagnostics omit arbitrary text, tokens, malformed records and cross-operation results', t => {
  const root = temporary(t)
  const a = proposal(root)
  a.start(1)
  once(a.dir, 'interruption.json', { operation: a.operation, at: at(2), status: 'refused',
    reason: 'private-token', stage: 'private-token', role: 'private-token' })
  assert.equal(a.row().reason, 'unknown-failure')
  assert(!JSON.stringify(a.row()).includes('private-token'))
  const b = proposal(root)
  appendFileSync(join(b.dir, 'plan.json'), '{')
  const c = proposal(root)
  c.start(2)
  once(c.dir, 'issued.json', { operation: a.operation, at: at(3), deadline: Date.parse(at(13)) })
  const d = proposal(root)
  extraReader(join(d.dir, 'plan.json'), true)
  const e = proposal(root)
  e.start(1)
  once(e.dir, 'issued.json', { operation: e.operation, at: at(3), deadline: Date.parse(at(13)), checkpoint: 'bad' })
  const fake = randomUUID()
  symlinkSync(a.dir, join(root, 'operations', fake), 'junction')
  for (const id of [b.operation, c.operation, d.operation, e.operation, fake]) {
    assert.equal(inspect(root, id).status, 'damaged')
  }
  assert.deepEqual(status(root).counts, { refused: 1, damaged: 5 })
  mkdirSync(join(root, 'revisions', a.operation), { recursive: true, mode: 0o700 })
  assert.equal(a.row().status, 'ambiguous')
  symlinkSync(join(root, 'revisions'), join(root, 'promotions'), 'junction')
  assert.throws(() => history(root), /unsafe-private-directory/)
})

test('a fresh observer proves a draft independently, a later failed recheck retains the proof', async t => {
  const { root, execute, stats, dir, grant, inspect: review } = await setup(t)
  const { operation } = grant
  stats.failRender = true
  await assert.rejects(execute(), /created-unverified/)
  assert.equal(inspect(root, operation).status, 'created-unverified')
  stats.failRender = false
  const report = await review()
  once(dir, 'reconcile-' + randomUUID() + '.json', { operation, status: 'created-unverified',
    at: new Date(Date.parse(report.at) + 1000).toISOString(), reason: 'context-changed' })
  const row = inspect(root, operation)
  assert.equal(row.status, 'verified')
  assert.equal(row.verification.at, report.at)
  assert.equal(row.interruption.status, 'created-unverified')
  assert.equal(row.latestAttempt.reason, 'context-changed')
  assert.equal(status(root).attention.length, 1)
  const png = join(report.directory, 'frame-1.png')
  renameSync(png, png + '.old')
  if (process.platform === 'win32') linkSync(png + '.old', png)
  else symlinkSync(png + '.old', png)
  assert.equal(inspect(root, operation).status, 'damaged')
})

async function repeatRevision(t, firstValue = 0.5) {
  const d = await setup(t)
  editableFrames(d.figma, {})
  const draft = await d.execute()
  const from = draft.operation
  const frame = d.figma.root.children.at(-1).children[0]
  const propose = value => previewRevision(d.root, { from, baseline:basename(draft.directory),
    frame:frame.id, node:frame.children[0].id, property:'opacity', value })
  const first = propose(firstValue)
  const { plan:{operation}, digest } = propose(0.5)
  const pending = () => pendingProposal(d.root, from)
  assert.equal(pending(), true)
  const result = await applyRevision(d.root, operation, () => ({ operation, approve:digest }), d.runtime)
  assert.equal(result.status, 'verified')
  return { ...d, first, operation, propose, pending, result }
}

test('a verified edit does not release a proposal for another value on the same layer', async t => {
  const d = await repeatRevision(t, 0.25)
  assert.equal(d.pending(), true)
})

test('the same assignments in another order remain separate proposals', async t => {
  const d = await setup(t)
  editableFrames(d.figma, {layout:true})
  const draft = await d.execute()
  const from = draft.operation
  const input = { from, baseline:basename(draft.directory) }
  const edits = d.figma.root.children.at(-1).children.map(frame => ({
    frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5 }))
  previewRevision(d.root, { ...input, edits:edits.toReversed() })
  const { plan:{operation}, digest } = previewRevision(d.root, { ...input, edits })
  await applyRevision(d.root, operation, () => ({ operation, approve:digest }), d.runtime)
  assert.equal(pendingProposal(d.root, from), true)
})

test('a new request stays pending when a previous identical edit is rechecked later', async t => {
  const d = await repeatRevision(t)
  assert.equal(d.pending(), false)
  const latest = d.propose(0.5)
  assert.equal((await reconcileOperation(d.root, d.operation, d.runtime)).status, 'verified')
  assert.equal(d.pending(), true)
  assert.equal(inspect(d.root, latest.plan.operation).issued, false)
})

test('a started attempt is protected even if a separate identical edit verified', async t => {
  const d = await repeatRevision(t)
  assert.equal(d.pending(), false)
  const { plan:{operation}, digest } = d.first
  once(join(d.root, 'revisions', operation), 'started.json', { operation, digest, at:new Date().toISOString() })
  assert.equal(d.pending(), true)
})

test('a failed recheck disqualifies a previously verified replacement', async t => {
  const d = await repeatRevision(t)
  assert.equal(d.pending(), false)
  once(join(d.root, 'revisions', d.operation), 'reconcile-' + randomUUID() + '.json', {
    operation:d.operation, at:new Date().toISOString(), status:'revised-unverified', reason:'edit-mismatch' })
  assert.equal(d.pending(), true)
})

test('a damaged replacement proof prevents idle retirement', async t => {
  const d = await repeatRevision(t)
  assert.equal(d.pending(), false)
  appendFileSync(join(d.result.directory, 'layers.json'), ' ')
  assert.throws(d.pending, /invalid-journal/)
})

async function switchedRevision(t) {
  const d = await setup(t)
  const { figma, driver, runtime, root } = d
  editableFrames(figma, {})
  const draft = await d.execute()
  const frame = figma.root.children.at(-1).children[0]
  async function revise(review, value) {
    const { plan: { operation }, digest } = previewRevision(root, {
      from: draft.operation, baseline: basename(review.directory),
      frame: frame.id, node: frame.children[0].id, property: 'opacity', value
    })
    return applyRevision(root, operation, () => ({ operation, approve: digest }), runtime)
  }
  // The operator changes page after the writer finishes, before a fresh
  // observer starts. No plugin ever changes the selected page itself.
  const launch = driver.launch
  driver.launch = options => {
    if (options.write === false) figma.currentPage = figma.root.children[1]
    return launch(options)
  }
  const first = await revise(draft, 0.5)
  driver.launch = launch
  assert.equal(first.pageChangedSinceWrite, true)
  const dir = join(root, 'revisions', first.operation)
  return { ...d, first, dir, revise, row: () => inspect(root, first.operation) }
}

test('a page change before the first verification needs a matching writer view even on later offline checks', async t => {
  const { root, first, dir, runtime, row } = await switchedRevision(t)
  assert.equal(row().verification.pageChangedSinceWrite, true)
  const next = await reconcileOperation(root, first.operation, runtime)
  assert.equal(next.viewportBaseline, basename(first.directory))
  assert.equal(next.pageChangedSinceWrite, true)
  assert.equal(row().latestAttempt.pageChangedSinceWrite, true)
  const path = join(first.directory, 'verified.json')
  for (const changes of [
    { pageChangedSinceWrite: undefined }, { viewUnchanged: true }, { writerViewHash: undefined },
    { writerViewHash: digest('other') }, { acknowledged: false }
  ]) {
    writeFileSync(path, JSON.stringify({ ...first, ...changes }))
    assert.equal(row().status, 'damaged')
  }
  writeFileSync(path, JSON.stringify(first))
  assert.equal(row().status, 'verified')
  const writer = join(dir, 'writer-view.json')
  const forged = { ...JSON.parse(readFileSync(writer)), resultHash: digest('other acknowledgement') }
  writeFileSync(writer, JSON.stringify(forged))
  writeFileSync(path, JSON.stringify({ ...first, writerViewHash: digest(JSON.stringify(forged)) }))
  assert.equal(row().status, 'damaged')
})

test('a verified successor can connect identical evidence from different active pages', async t => {
  const d = await switchedRevision(t)
  const review = await d.inspect()
  d.figma.currentPage = d.figma.root.children[0]
  const second = await d.revise(review, 0.25)
  const { launches } = d.driver
  const prior = await reconcileOperation(d.root, d.first.operation, d.runtime)
  assert.equal(prior.status, 'superseded')
  assert.equal(prior.supersededBy, second.operation)
  assert.equal(d.driver.launches, launches)
})
