import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fixture } from '../examples/last-light/fixture.mjs'
import { bindBrowser, browserHome } from '../src/browser-home.mjs'
import { digest, initialize, privateDir, record } from '../src/local.mjs'
import { loadPlan, once, preview, read } from '../src/plan.mjs'
import { preflightPromotion, previewPromotion, promotionStatus } from '../src/promote.mjs'
import { loadRevision, previewRevision } from '../src/revise.mjs'
import { checkBrowserWrites } from '../src/journal.mjs'
import { temporaryHome } from './support/home.mjs'

const hash = value => digest(JSON.stringify(value))
const title = 'Same title'
const recipe = new URL('../examples/last-light/posters.mjs', import.meta.url)
const mismatch = /backend-target-mismatch/
const desktop = { browser: undefined, instance: undefined, binding: 'paired-instance' }

function workspace(t, browser = true) {
  const { root, cleanup } = temporaryHome('cf-bp-')
  t.after(cleanup)
  if (browser) browserHome(root, true)
  else initialize(root)
  const binding = browser ? bindBrowser(root, 'FirstKey') : undefined
  const session = randomUUID()
  const reader = browser ? { binding: 'browser-key', browser: binding, instance: randomUUID() } : desktop
  const source = { id: '1:2', name: 'Source', type: 'FRAME' }
  function receipt(request, data, patch, number) {
    return record({ base: root }, { id: randomUUID(), request, read: number, session, titleHash: digest(title),
      documentWrites: 0, ...reader, ...patch }, { data }).id
  }
  function input(index, reference, blank = false) {
    const id = receipt({ kind: 'index' }, { kind: 'index', pageId: '1:1',
      pages: [{ id: '1:1', name: 'Base' }], children: blank ? [] : [source] }, index, 1)
    const sourceInput = blank ? { blank } : { reference: receipt({ kind: 'layers', target: source.id },
      { kind: 'layers', target: source.id, layers: [{ ...source, parentId: null }] }, reference, 2) }
    return { title, page: 'Draft', recipe, index: id, ...sourceInput }
  }
  return { root, binding, input, reader }
}

test('browser baselines require the same workspace, key, title, ordered session and editor instance', t => {
  const { root, input, binding } = workspace(t)
  for (const patch of [desktop, { browser: { ...binding, workspace: randomUUID() } },
    { browser: { ...binding, fileKey: 'SecondKey' } }]) {
    assert.throws(() => preview(root, input(patch, {}, true)), mismatch)
    assert.throws(() => preview(root, input({}, patch)), mismatch)
  }
  const wrongTitle = { titleHash: digest('A different file') }
  assert.throws(() => preview(root, input(wrongTitle, {}, true)), /unrelated-reference/)
  for (const patch of [wrongTitle, { session: randomUUID() }, { read: 1 }, { instance: randomUUID() }]) {
    assert.throws(() => preview(root, input({}, patch)), /unrelated-reference/)
  }
  for (const patch of [{ instance: undefined }, { instance: '' }, { binding: 'plugin-key' }, { backend: 'desktop' }]) {
    assert.throws(() => preview(root, input(patch, {}, true)), /invalid-reference/)
  }
  assert(!existsSync(join(root, 'operations')))
  assert(!existsSync(join(root, 'bridge')))
})

test('reload checks the proposal against the current target and both original read receipts', t => {
  const { root, input, binding } = workspace(t)
  const paired = { binding: 'paired-instance' }
  const { plan, digest: sum } = preview(root, input(paired, paired))
  assert.equal(sum, hash(plan))
  const reload = () => loadPlan(root, plan.operation)
  assert.deepEqual(reload().plan.binding, binding)
  bindBrowser(root, 'SecondKey')
  assert.throws(reload, mismatch)
  bindBrowser(root, binding.fileKey)
  const instance = randomUUID()
  for (const id of [plan.index, plan.reference]) {
    const file = join(root, 'reads', id, 'receipt.json')
    writeFileSync(file, JSON.stringify({ ...read(file), instance }))
  }
  assert.throws(reload, /reference-changed/)
  assert.deepEqual(readdirSync(join(root, 'operations', plan.operation)), ['plan.json'])
})

test('Desktop proposals keep the original format and refuse browser receipts and plans', t => {
  const { reader } = workspace(t)
  const { root, input } = workspace(t, false)
  assert.throws(() => preview(root, input(reader, reader)), mismatch)
  const { plan } = preview(root, input())
  assert(!Object.hasOwn(plan, 'binding'))
  assert(!Object.hasOwn(plan, 'readEvidenceHash'))
  assert.deepEqual(loadPlan(root, plan.operation).plan, plan)
  plan.binding = reader.browser
  writeFileSync(join(root, 'operations', plan.operation, 'plan.json'), JSON.stringify({ plan, digest: hash(plan) }))
  assert.throws(() => loadPlan(root, plan.operation), mismatch)
})

// An offline, synthetic review for planning only. No dispatch or permit.
async function review(root, plan) {
  const dir = join(root, 'operations', plan.operation)
  const name = 'review-' + randomUUID()
  const folder = privateDir(join(dir, name), true)
  const box = { x: 0, y: 0, width: 12, height: 8 }
  const geometry = { ...box, absoluteBoundingBox: box, opacity: 1, visible: true }
  const frame = { id: '2:2', type: 'FRAME', name: 'Design', parentId: null, layoutMode: 'NONE', ...geometry }
  const node = { id: '2:3', type: 'RECTANGLE', name: 'Shape', parentId: frame.id, ...geometry }
  const order = [frame.id]
  const pageId = '2:1'
  const frames = [{ id: frame.id, name: frame.name, width: box.width, height: box.height, layers: [frame, node] }]
  const png = await fixture().currentPage.children[0].exportAsync.call(box)
  const files = {}
  for (const [key, bytes] of [['layers.json', JSON.stringify({ pageId, pageName: plan.page, order, frames })],
    ['frame-1.png', png]]) {
    once(folder, key, bytes)
    files[key] = { bytes: Buffer.byteLength(bytes), sha256: digest(bytes) }
  }
  once(dir, 'created.json', { pageId, order, frameIds: order })
  once(folder, 'verified.json', { binding: plan.binding, operation: plan.operation, status: 'verified',
    referenceUnchanged: true, pageId, page: plan.page, order, frames, files })
  return { from: plan.operation, baseline: name, frame: frame.id }
}

test('revision and promotion pin the parent binding and reject a changed review or target before dispatch', async t => {
  const { root, input, binding } = workspace(t)
  const { plan } = preview(root, input({}, {}, true))
  const source = await review(root, plan)
  const change = patch => previewRevision(root, { ...source, node: '2:3', property: 'opacity', value: 0.5, ...patch })
  const promote = patch => previewPromotion(root, { ...source, newPage: 'Chosen', ...patch })
  const unrelated = { binding: { ...binding, fileKey: 'SecondKey' } }
  assert.throws(() => change(unrelated), mismatch)
  await assert.rejects(promote(unrelated), mismatch)
  const revision = change()
  const promotion = await promote()
  for (const result of [revision, promotion]) {
    assert.deepEqual(result.plan.binding, binding)
    assert.equal(result.digest, hash(result.plan))
  }
  const reload = () => loadRevision(root, revision.plan.operation)
  assert.deepEqual(reload().plan, revision.plan)
  assert.equal(promotionStatus(root, promotion.plan.operation).status, 'prepared')
  bindBrowser(root, 'SecondKey')
  assert.throws(reload, mismatch)
  await assert.rejects(preflightPromotion(root, promotion.plan.operation, {}), mismatch)
  bindBrowser(root, binding.fileKey)
  const file = join(root, 'operations', plan.operation, source.baseline, 'verified.json')
  writeFileSync(file, JSON.stringify({ ...read(file), binding: undefined }))
  assert.throws(change, mismatch)
  await assert.rejects(promote(), mismatch)
  for (const [folder, result] of [['revisions', revision], ['promotions', promotion]]) {
    assert.deepEqual(readdirSync(join(root, folder, result.plan.operation)), ['plan.json'])
  }
})

test('an unresolved issue blocks a new browser parent on the same file even without visible artwork', t => {
  const { root, binding, input } = workspace(t)
  const { plan, digest } = preview(root, input({}, {}, true))
  const dir = join(root, 'operations', plan.operation)
  const at = new Date().toISOString()
  once(dir, 'started.json', { at, operation: plan.operation, digest, binding })
  once(dir, 'issued.json', { at, operation: plan.operation, checkpoint: randomUUID(),
    deadline: Date.now() + 2000, binding })
  assert.throws(() => checkBrowserWrites(root, binding), /write-unresolved/)
  assert.doesNotThrow(() => checkBrowserWrites(root, { ...binding, fileKey: 'OtherKey' }))
})

test('a proposal refuses expression lists in place of a standalone drawing declaration', t => {
  const { root, input } = workspace(t)
  const path = join(root, 'unsafe.mjs')
  writeFileSync(path, 'export async function draw() {}, unexpected()', { mode: 0o600 })
  assert.throws(() => preview(root, { ...input({}, {}, true), recipe: path }), /invalid-recipe-syntax/)
})
