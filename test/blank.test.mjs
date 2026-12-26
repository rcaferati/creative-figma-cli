import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../src/explore.mjs'
import { inspect } from '../src/journal.mjs'
import { digest, ready, record } from '../src/local.mjs'
import { loadPlan, preview } from '../src/plan.mjs'
import { reconcileOperation } from '../src/recovery.mjs'
import { setup } from './support/drawing.mjs'

test('blank mode requires explicit intent, one empty page and a bound index', async t => {
  const { input, root, driver, grant } = await setup(t, { blank: true })
  const { plan, index, reference } = loadPlan(root, grant.operation)
  assert.equal(plan.blank, true)
  assert.deepEqual([plan.reference, plan.referenceId, plan.referenceHash, reference], [null, null, null, null])
  assert.equal(index.pages.length, 1)
  assert.deepEqual(index.children, [])
  assert.equal(inspect(root, grant.operation).status, 'prepared')
  assert.throws(() => preview(root, { ...input, blank: false }), /missing-reference/)
  for (const conflict of [{ reference: randomUUID() }, { referenceId: '1:2' }, { 'from-node': '1:2' }, { blank: 'true' }]) {
    assert.throws(() => preview(root, { ...input, ...conflict }), /conflicting-reference/)
  }
  assert.throws(() => preview(root, { ...input, page: index.pages[0].name }), /destination-exists/)
  const paths = ready(root)
  const attempt = (data, binding = 'paired-instance') => {
    const { id } = record(paths, { id: randomUUID(), session: randomUUID(), read: 1, binding,
      documentWrites: 0, request: { kind: 'index' } }, { data })
    return preview(root, { ...input, index: id })
  }
  assert.throws(() => attempt(index, 'unverified'), /invalid-reference/)
  assert.throws(() => attempt({ ...index, pageId: '1:9' }), /current page/)
  assert.throws(() => attempt({ ...index, pages: [...index.pages, { id: '2:1', name: 'Other' }] }),
    /document-not-blank/)
  assert.throws(() => attempt({ ...index, children: [{ id: '1:2', type: 'FRAME', name: 'Existing' }] }),
    /document-not-blank/)
  assert.equal(attempt(index, 'plugin-key').plan.blank, true)
  assert.equal(driver.launches, 1)
})

test('a changed blank declaration cannot turn missing reference evidence into a valid plan', async t => {
  const { dir, grant, root } = await setup(t, { blank: true })
  const path = join(dir, 'plan.json')
  const original = JSON.parse(readFileSync(path)).plan
  for (const patch of [{ reference: randomUUID() }, { referenceId: '1:2' }, { referenceHash: undefined },
    { blank: 'true' }, { blank: undefined }]) {
    const plan = { ...original, ...patch }
    writeFileSync(path, JSON.stringify({ plan, digest: digest(JSON.stringify(plan)) }))
    assert.throws(() => loadPlan(root, grant.operation), /plan-changed/)
    assert.equal(inspect(root, grant.operation).status, 'damaged')
  }
})

test('a blank draft needs fresh approval and refuses intervening edits before a permit', async t => {
  const d = await setup(t, { blank: true })
  await assert.rejects(apply(d.root, d.grant.operation, d.input.recipe, null, d.runtime), /independent-approval-required/)
  assert.equal(d.driver.launches, 1)
  const other = d.figma.createFrame()
  await assert.rejects(d.execute(), /index-changed/)
  assert(!existsSync(join(d.dir, 'issued.json')))
  assert.deepEqual(d.figma.currentPage.children, [other])
  assert.equal(d.stats.pages, 0)
})

test('the empty page is checked again between permission and creation', async t => {
  const d = await setup(t, { blank: true, fetch(url, opts, state) {
    if (url.endsWith('/authorize')) state.document.createFrame()
  } })
  await assert.rejects(d.execute(), /write-unresolved/)
  assert.equal(inspect(d.root, d.grant.operation).reason, 'stale-baseline')
  assert.equal(d.stats.pages, 0)
  assert.equal(d.figma.currentPage.children.length, 1)
})

test('recovery rechecks the original blank page and observes the draft without replay', async t => {
  let drop = true
  const d = await setup(t, { blank: true, fetch(url, opts, state) {
    if (drop && url.endsWith('/complete')) {
      drop = false
      state.takeover()
      throw Error('lost confirmation')
    }
  } })
  const operation = d.grant.operation
  await assert.rejects(d.execute(), /write-unresolved/)
  const page = d.figma.currentPage
  assert.deepEqual(page.children, [])
  const name = page.name
  page.name = 'Changed'
  const recover = () => reconcileOperation(d.root, operation, d.runtime)
  assert.equal((await recover()).reason, 'index-changed')
  page.name = name
  const result = await recover()
  assert.equal(result.status, 'verified')
  assert.equal(result.acknowledged, false)
  assert.deepEqual(result.frames.map(frame => frame.name), ['One', 'Two'])
  assert.equal(inspect(d.root, operation).status, 'verified')
  d.figma.createFrame()
  await assert.rejects(d.inspect(), /index-changed/)
  await assert.rejects(d.execute(), /operation-already-used/)
  assert.equal(d.driver.endpoints.filter(p => p === '/authorize').length, 1)
  assert.equal(d.stats.pages, 1)
})
