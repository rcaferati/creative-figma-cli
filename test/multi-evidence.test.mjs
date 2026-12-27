import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { temporaryHome } from './support/home.mjs'
import { join } from 'node:path'
import test from 'node:test'
import { inspectDrafts } from '../bridge/inspect-drafts.mjs'
import { observe } from '../bridge/observe.mjs'
import { capture } from '../bridge/revise.mjs'
import { fixture, page } from '../examples/last-light/fixture.mjs'
import { inspect } from '../src/journal.mjs'
import { digest } from '../src/local.mjs'
import { once, sourcePins, stamp } from '../src/plan.mjs'
import { comparePromotion, sample } from '../src/promotion-evidence.mjs'
import { compare, evidence, restore, save } from '../src/revision-evidence.mjs'

// Exercise the same capture used for revision, promotion and reconciliation.
// Two distinct pages contribute a reference each. The third holds a draft.
async function setup() {
  const figma = fixture()
  const [a, b] = figma.root.children.map(p => p.children[0])
  b.exportAsync = a.exportAsync
  b.width = 360
  const sourceIds = [a.id, b.id]
  const index = await observe(figma, { kind: 'index' })
  const reference = await observe(figma, { kind: 'sources', targets: sourceIds })
  const parentOperation = randomUUID()
  const frame = { type: 'FRAME', name: 'Cover', x: 0, y: 0, width: 12, height: 8, exportAsync: a.exportAsync }
  const draft = page(3, 'Draft', [frame], figma.root)
  draft.getPluginData = () => parentOperation
  figma.root.children.push(draft)
  const request = { pageId: draft.id, frameIds: [frame.id] }
  const plan = { version: 1, action: 'revise', operation: randomUUID(), parentOperation,
    expiresAt: stamp(), page: draft.name, pageId: draft.id, order: request.frameIds,
    referenceId: a.id, sources: sourcePins(reference) }
  const ctx = { index, request, reference, plan }
  const result = await capture(figma, { ...plan, request, sourceIds, basePageId: index.pageId }, () => {}, observe, inspectDrafts)
  return { ctx, result, before: evidence(ctx, result) }
}

test('each source requires its own matching layers and native PNG in the pinned order', async () => {
  const { ctx, result, before } = await setup()
  const [a, b] = result.reference
  assert.equal(before.reference.length, 2)
  assert.notDeepEqual(before.reference[0], before.reference[1])
  for (const reference of [a, [a], [b, a], [a, a], [a, { ...b, png: a.png }]]) {
    assert.throws(() => evidence(ctx, { ...result, reference }))
  }
  b.layers[0].x = 1
  assert.throws(() => evidence(ctx, result), /reference-changed/)
  const after = { ...before, reference: [before.reference[0], before.reference[0]] }
  assert.throws(() => compare({}, before, after), /reference-render-changed/)
  assert.throws(() => comparePromotion(ctx, before, after), /protected-state-changed/)
})

test('a destination on a reference page must show the pinned frame in its original position', async () => {
  const { ctx, result } = await setup()
  const { id, name } = ctx.index.pages[1]
  const destination = { id, name, stamp: '', tags: [], draft: null }
  ctx.plan.destination = { id, name, create: false }
  assert.throws(() => sample(ctx, { source: result, destination }), /invalid-destination/)
})

test('the archived permit and offline journal cover even the last reference PNG', async t => {
  const { ctx, before } = await setup()
  const { root, cleanup } = temporaryHome('cf-multi-proof-')
  t.after(cleanup)
  const { plan } = ctx
  const { operation } = plan
  const dir = join(root, 'revisions', operation)
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const sum = digest(JSON.stringify(plan))
  once(dir, 'plan.json', { plan, digest: sum })
  once(dir, 'started.json', { operation, digest: sum, at: stamp() })
  const hash = save(join(dir, 'before'), before)
  once(dir, 'issued.json', { operation, before: hash, at: stamp(), deadline: Date.now() })
  assert.deepEqual(restore({ ...ctx, dir }), before)
  assert.equal(inspect(root, operation).status, 'write-unresolved')
  appendFileSync(join(dir, 'before', 'reference-2.png'), 'changed')
  assert.throws(() => restore({ ...ctx, dir }), /before-evidence-changed/)
  assert.equal(inspect(root, operation).status, 'damaged')
})
