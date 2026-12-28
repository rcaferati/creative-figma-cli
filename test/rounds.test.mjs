import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { observe } from '../bridge/observe.mjs'
import { roundStamps } from '../bridge/rounds.mjs'
import { apply, prepareExplore, review } from '../src/explore.mjs'
import { loadPlan, once } from '../src/plan.mjs'
import { applyPromotion, previewPromotion } from '../src/promote.mjs'
import { applyRevision, previewRevision } from '../src/revise.mjs'
import { extendRounds, roundBases } from '../src/rounds.mjs'
import { reconcileOperation } from '../src/recovery.mjs'
import { inspect as journal, needsAttention } from '../src/journal.mjs'
import { setup } from './support/drawing.mjs'

// Use the same offline editor and independently saved receipts as explore.
// A fresh index is taken for each round, never patched together in the test.
async function rounds(t, switchPage = false) {
  const env = await setup(t)
  const { figma, runtime, root, input } = env
  const a = await env.execute()
  if (switchPage) figma.currentPage = figma.root.children[1]
  const next = async (page, values) => {
    const { plan, digest } = await prepareExplore(root, { 'native-only': true, title: input.title, page, ...values }, runtime)
    return apply(root, plan.operation, values.recipe, () => ({ operation: plan.operation, approve: digest }), runtime)
  }
  const b = await next('Draft 02', { recipe: input.recipe, sources: '1:3,2:3' })
  const ctx = loadPlan(root, a.operation)
  const expected = structuredClone(ctx.index)
  expected.pages.push({ id: a.pageId, name: a.page })
  const state = async () => ({ index: await observe(figma, { kind: 'index' }), rounds: roundStamps(figma) })
  return { ...env, a, b, ctx, expected, state }
}

test('a different round base requires its own unchanged live children and original receipt', async t => {
  const { ctx, expected, inspect, figma, a } = await rounds(t, true)
  const [original, later, firstDraft] = figma.root.children
  assert.deepEqual(roundBases(ctx), [later.id])
  // A lookalike with the same title, index prefix and layer IDs cannot
  // enroll a historical receipt from outside a keyed document.
  assert.deepEqual(roundBases({ ...ctx, documentHash: 'c'.repeat(64) }), [])
  figma.currentPage = firstDraft
  firstDraft.selection = [firstDraft.children[0]]
  const before = JSON.stringify(figma)
  assert.deepEqual((await inspect()).files, a.files)
  assert.equal(JSON.stringify(figma), before)
  const index = await observe(figma, { kind: 'index', basePageId: original.id })
  const live = { index, rounds: roundStamps(figma) }
  assert.throws(() => extendRounds(ctx, live, expected, a.pageId), /index-changed/)
  later.children[0].name += '!'
  await assert.rejects(inspect(), /index-changed/)
  assert.equal(figma.currentPage.id, a.pageId)
})

test('a lost completion is recovered on the visible draft without switching pages or replaying', async t => {
  let drop = true
  const d = await setup(t, { fetch(url, options, driver) {
    if (drop && url.endsWith('/complete')) {
      drop = false
      driver.takeover()
      throw Error('lost confirmation')
    }
  } })
  await assert.rejects(d.execute(), /write-unresolved/)
  const { figma } = d
  const [base, other, draft] = figma.root.children
  figma.currentPage = draft
  draft.selection = [draft.children[0]]
  figma.viewport.zoom *= 2
  const before = JSON.stringify(figma)
  const result = await reconcileOperation(d.root, d.grant.operation, d.runtime)
  assert.equal(result.status, 'verified')
  assert.equal(result.pageId, draft.id)
  assert.equal(JSON.stringify(figma), before)
  figma.currentPage = other
  assert.deepEqual((await d.inspect()).files, result.files)
  base.children[1].name += '!'
  await assert.rejects(d.inspect(), /index-changed/)
  assert.equal(figma.currentPage, other)
  assert.equal(d.driver.endpoints.filter(path => path === '/authorize').length, 1)
  assert.equal(d.stats.pages, 1)
})

test('a recipe prepared from another page cannot leave an extra root on the visible page', async t => {
  const d = await setup(t)
  const visible = d.figma.root.children[1]
  d.figma.currentPage = visible
  const frame = d.figma.createFrame
  d.figma.createFrame = () => {
    const node = frame()
    visible.children.push({ id: '91:2', type: 'FRAME', name: 'Unexpected' })
    return node
  }
  await assert.rejects(d.execute(), error => error.message === 'write-unresolved' &&
    error.operationFailure.reason === 'index-changed' && error.operationFailure.stage === 'validate-draft')
  assert.equal(d.figma.currentPage, visible)
  assert.equal(d.stats.pages, 1)
})

test('an edit to the already captured reference during a hidden index load stops drawing', async t => {
  const d = await setup(t)
  const [base, visible] = d.figma.root.children
  d.figma.currentPage = visible
  let reads = 0
  base.loadAsync = async () => {
    // Each capture loads the reference and then its page index.
    if (++reads === 2) base.children[0].children[0].characters += '!'
  }
  await assert.rejects(d.execute(), /reference-changed/)
  assert.equal(d.figma.currentPage, visible)
  assert.equal(d.driver.endpoints.filter(path => path === '/authorize').length, 0)
  assert.equal(d.stats.pages, 0)
})

test('the final base load cannot hide an edit after exporting the visible draft', async t => {
  const d = await setup(t)
  await d.execute()
  const [base, , draft] = d.figma.root.children
  d.figma.currentPage = draft
  base.loadAsync = async () => { draft.children[0].children[0].characters += '!' }
  await assert.rejects(d.inspect(), /draft-changed/)
  assert.equal(d.figma.currentPage, draft)
  assert.equal(d.driver.endpoints.filter(path => path === '/authorize').length, 1)
})

test('a verified later round permits an earlier review without issuing another grant', async t => {
  const { inspect, a, b, figma, driver } = await rounds(t)
  const before = JSON.stringify(figma.root)
  const review = await inspect()
  assert.deepEqual(review.frames, a.frames)
  assert.equal(review.pageId, a.pageId)
  assert.notEqual(review.pageId, b.pageId)
  assert.equal(JSON.stringify(figma.root), before)
  assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 2)
})

// Give the in-memory editor cloneable frames and one pixel whose opacity
// follows the editable label. All receipts still come from the real observers.
async function promotedRound(t, { intervening = false, held = false } = {}) {
  const env = await setup(t)
  const { root, runtime, figma, input: { recipe, title } } = env
  const { createFrame, createText } = figma
  const box = { x: 0, y: 0, width: 12, height: 8 }
  figma.createText = () => Object.assign(createText(), { opacity: 1, absoluteBoundingBox: box })
  figma.createFrame = () => {
    const frame = createFrame()
    const { exportAsync } = frame
    const tags = new Map()
    return Object.assign(frame, {
      layoutMode: 'NONE', absoluteBoundingBox: box,
      getPluginData: key => tags.get(key) ?? '',
      setPluginData: (key, value) => tags.set(key, value),
      clone() {
        const copy = figma.createFrame()
        copy.name = this.name
        const { characters, opacity } = this.children[0]
        copy.appendChild(Object.assign(figma.createText(), { characters, opacity }))
        this.parent.appendChild(copy)
        return copy
      },
      async exportAsync(options) {
        const blank = await exportAsync.call(this, options)
        const data = Buffer.alloc(49 * 8)
        data[4] = held && this.parent.name === 'Selected' ? 192 : Math.round(255 * this.children[0].opacity)
        const body = Buffer.concat([Buffer.from('IDAT'), deflateSync(data)])
        const chunk = Buffer.alloc(body.length + 8)
        chunk.writeUInt32BE(body.length - 4)
        body.copy(chunk, 4)
        chunk.writeUInt32BE(crc32(body), chunk.length - 4)
        return Buffer.concat([blank.subarray(0, 33), chunk, blank.subarray(-12)])
      }
    })
  }
  const original = await env.execute()
  const grant = ({ plan, digest }) => ({ operation: plan.operation, approve: digest })
  writeFileSync(recipe, 'export async function derive(api, page) { return [api.cloneIn(page, api.sourceIds[0])] }')
  const derive = async (page, sources) => {
    const draft = await prepareExplore(root, { title, recipe, page, derive: true, sources }, runtime)
    return apply(root, draft.plan.operation, recipe, () => grant(draft), runtime)
  }
  const derived = await derive('Derived', original.frames[0].id)
  const frame = figma.root.children.at(-1).children[0]
  const edit = previewRevision(root, { from: derived.operation, baseline: basename(derived.directory),
    frame: frame.id, node: frame.children[0].id, property: 'opacity', value: 0.5 })
  const revision = await applyRevision(root, edit.plan.operation, () => grant(edit), runtime)
  const promote = async (newPage, hold = false) => {
    const proposal = await previewPromotion(root, { from: revision.operation, baseline: basename(revision.directory),
      frame: frame.id, newPage }, runtime)
    const result = applyPromotion(root, proposal.plan.operation, () => grant(proposal), runtime)
    if (!hold) return result
    await assert.rejects(result, /promoted-unverified/)
    return journal(root, proposal.plan.operation)
  }
  const extra = intervening && await derive('Extra', original.frames[1].id)
  const promoted = await promote('Selected', held)
  return { ...env, original, derived, extra, promoted, promote, derive }
}

test('promoting an earlier round preserves both adjacent reviews and their separate registries', async t => {
  const { root, original, derived, extra, promoted, runtime, driver, figma } =
    await promotedRound(t, { intervening: true })
  assert.equal(promoted.status, 'verified')
  const before = JSON.stringify(figma.root)
  for (const draft of [extra, original, derived]) {
    const checked = await reconcileOperation(root, draft.operation, runtime)
    assert.equal(checked.status, 'verified', checked.reason)
    assert.deepEqual(loadPlan(root, draft.operation).registered, draft === derived ? [promoted.destination] : [])
  }
  assert.equal(JSON.stringify(figma.root), before)
  assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 5)
  const stamp = figma.root.children.find(p => p.id === derived.pageId)
  stamp.setPluginData('creative-figma-operation', randomUUID())
  await assert.rejects(review(root, extra.operation, runtime), /index-changed/)
})

test('interleaved owners retain the verified prefix and cannot swap their new pages', async t => {
  const { root, original, derived, promoted, derive, promote, runtime, figma } = await promotedRound(t)
  const extra = await derive('Later', original.frames[1].id)
  const second = await promote('Second')
  const proposal = await previewPromotion(root, { from: original.operation, baseline: basename(original.directory),
    frame: original.frames[1].id, newPage: 'Third' }, runtime)
  const operation = proposal.plan.operation
  const third = await applyPromotion(root, operation, () => ({ operation, approve: proposal.digest }), runtime)
  assert.deepEqual(loadPlan(root, derived.operation).registered, [promoted.destination, second.destination])
  assert.deepEqual(loadPlan(root, original.operation).registered, [third.destination])
  for (const draft of [original, derived, extra]) {
    assert.equal((await review(root, draft.operation, runtime)).status, 'verified')
  }
  const pages = figma.root.children
  const key = 'creative-figma-promotion'
  pages.at(-1).setPluginData(key, '')
  await assert.rejects(review(root, original.operation, runtime), /index-changed/)
  pages.at(-1).setPluginData(key, operation)
  pages.splice(-2, 2, ...pages.slice(-2).reverse())
  for (const draft of [original, derived, extra]) {
    await assert.rejects(review(root, draft.operation, runtime), /index-changed/)
  }
})

test('a held copy proves the new page exists without authorizing it or blocking a sibling edit', async t => {
  const { root, original, derived, promoted, runtime, figma, driver, promote } =
    await promotedRound(t, { held: true })
  assert.equal(promoted.restriction, 'affected-designs')
  for (const draft of [derived, original]) {
    const checked = await reconcileOperation(root, draft.operation, runtime)
    assert.equal(checked.status, 'verified', checked.reason)
    assert(!needsAttention(journal(root, draft.operation)))
    assert.deepEqual(loadPlan(root, draft.operation).registered, [])
  }
  await assert.rejects(promote('Another selection'), /pending-promotion/)
  const target = figma.root.children.find(p => p.id === original.pageId).children[1]
  const edit = previewRevision(root, { from: original.operation, baseline: basename(original.directory),
    frame: target.id, node: target.children[0].id, property: 'opacity', value: 0.75 })
  const operation = edit.plan.operation
  const changed = await applyRevision(root, operation, () => ({ operation, approve: edit.digest }), runtime)
  assert.equal(changed.status, 'verified')
  assert.equal(target.children[0].opacity, 0.75)
  assert.equal(journal(root, promoted.operation).restriction, 'affected-designs')
  assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 5)
  const held = join(root, 'promotions', promoted.operation)
  const pair = promoted.interruption.renderCheck
  appendFileSync(join(held, pair[0].receipt, 'scope.json'), ' ')
  await assert.rejects(review(root, original.operation, runtime), /index-changed/)
})

test('review the original two frames after deriving, revising and promoting a later frame', async t => {
  const { root, original, promoted, inspect, driver, figma } = await promotedRound(t)
  assert.equal(promoted.status, 'verified')
  const before = JSON.stringify(figma.root)
  const checked = await inspect()
  assert.deepEqual(checked.frames, original.frames)
  assert.deepEqual(checked.files, original.files)
  assert.deepEqual(loadPlan(root, original.operation).registered, [])
  assert.equal(JSON.stringify(figma.root), before)
  assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 4)
})

test('an older promotion stamp remains valid when a further verified draft follows it', async t => {
  const { root, runtime, original, derived, derive, inspect } = await promotedRound(t)
  await derive('Next draft', original.frames[1].id)
  assert.equal((await review(root, derived.operation, runtime)).status, 'verified')
  assert.deepEqual((await inspect()).files, original.files)
})

test('only a verified sibling destination with the original tag, owner and exact prefix extends review', async t => {
  const { root, original, promoted, promote, figma, inspect } = await promotedRound(t)
  const second = await promote('Another selection')
  const ctx = loadPlan(root, original.operation)
  const expected = structuredClone(ctx.index)
  expected.pages.push({ id: original.pageId, name: original.page })
  const snapshot = { index: await observe(figma, { kind: 'index' }), rounds: roundStamps(figma) }
  const refuse = (live = snapshot) => {
    const target = structuredClone(expected)
    assert.throws(() => extendRounds(ctx, live, target, original.pageId), /index-changed/)
    assert.deepEqual(target, expected)
  }
  assert.deepEqual((await inspect()).frames, original.frames)
  for (const alter of [
    s => { s.index.pages.splice(-2, 2, ...s.index.pages.slice(-2).reverse()) },
    s => { s.index.pages.at(-1).name += '!' },
    s => { s.index.pages.splice(-2, 1); s.rounds.splice(-2, 1) },
    s => { s.rounds.at(-1).operation = promoted.operation },
    s => { s.rounds.at(-1).operation = randomUUID() },
    s => { s.rounds.push({ ...s.rounds.at(-1), pageId: '1:1' }) },
    s => { s.rounds.at(-3).operation = randomUUID() }
  ]) {
    const bad = structuredClone(snapshot)
    alter(bad)
    refuse(bad)
  }
  const page = figma.root.children.at(-1)
  const key = 'creative-figma-promotion'
  page.setPluginData(key, '')
  await assert.rejects(inspect(), /index-changed/)
  page.setPluginData(key, second.operation)
  const dir = join(root, 'promotions', second.operation)
  renameSync(join(dir, 'verified.json'), join(dir, 'pending'))
  refuse()
  renameSync(join(dir, 'pending'), join(dir, 'verified.json'))
  assert.deepEqual((await inspect()).frames, original.frames)
  once(dir, 'reconcile-' + randomUUID() + '.json', {
    operation: second.operation, status: 'promoted-unverified', at: new Date().toISOString(), reason: 'index-changed'
  })
  refuse()
})

test('an initial exploration cannot expand its approved page index on confirmation', async t => {
  const { state, a, ctx, expected, dir } = await rounds(t)
  const live = await state()
  // Recreate the private journal at the two instants before verification.
  // Neither a completed marker nor an acknowledgement suffices.
  renameSync(join(a.directory, 'verified.json'), join(a.directory, 'pending'))
  assert.throws(() => extendRounds(ctx, live, expected, a.pageId), /index-changed/)
  renameSync(join(dir, 'created.json'), join(dir, 'pending'))
  assert.throws(() => extendRounds(ctx, live, expected, a.pageId), /index-changed/)
})

test('an active revision or promotion is bound to the original operation, checkpoint and request', async t => {
  const { state, a, ctx, expected } = await rounds(t)
  const live = await state()
  for (const action of ['revise', 'promote']) {
    const plan = { action, operation: randomUUID(), parentOperation: a.operation, parentDigest: ctx.digest,
      title: ctx.plan.title, pageId: a.pageId, page: a.page }
    const request = { pageId: a.pageId, frameIds: a.frames.map(f => f.id) }
    const context = { ...ctx, plan, request }
    const target = structuredClone(expected)
    extendRounds(context, live, target, a.pageId)
    assert.deepEqual(target, live.index)
    for (const mismatch of [{ parentOperation: randomUUID() }, { parentDigest: 'changed' }, { pageId: '99:1' }]) {
      assert.throws(() => extendRounds({ ...context, plan: { ...plan, ...mismatch } }, live, expected, a.pageId),
        /index-changed/)
    }
    request.frameIds.reverse()
    assert.throws(() => extendRounds(context, live, expected, a.pageId), /index-changed/)
  }
  const promoted = { id: '99:1', name: 'Selected' }
  live.index.pages.push(promoted)
  expected.pages.push(promoted)
  const wrong = structuredClone(live)
  wrong.index.pages.splice(3, 2, ...wrong.index.pages.slice(3).reverse())
  assert.throws(() => extendRounds(ctx, wrong, expected, a.pageId), /index-changed/)
  extendRounds(ctx, live, expected, a.pageId)
  assert.deepEqual(expected, live.index)
})

test('prefix drift, unidentified pages and incomplete or copied stamps fail without changing expectations', async t => {
  const { ctx, state, expected, a, figma, inspect } = await rounds(t)
  const original = structuredClone(expected)
  const live = await state()
  for (const alter of [
    s => { s.index.pages[0].name += '!' },
    s => { s.index.children.pop() },
    s => { s.index.pages.at(-1).name += '!' },
    s => { s.index.pages.push({ id: '99:3', name: 'Unrelated' }) },
    s => { s.index.pages.reverse() },
    s => { s.rounds[0].checkpoint = randomUUID() },
    s => { s.rounds[0].frameIds.reverse() },
    s => { s.rounds[1].checkpoint = randomUUID() },
    s => { s.rounds[1].operation = randomUUID() },
    s => { s.rounds[1].frameIds.reverse() },
    s => { s.rounds.push({ ...s.rounds[1], pageId: '1:1' }) },
    s => { s.rounds.pop() }
  ]) {
    const bad = structuredClone(live)
    alter(bad)
    assert.throws(() => extendRounds(ctx, bad, expected, a.pageId), /index-changed/, String(alter))
    assert.deepEqual(expected, original)
  }
  const page = figma.root.children.at(-1)
  const key = 'creative-figma-completed'
  const marker = JSON.parse(page.getPluginData(key))
  for (const bad of ['{', JSON.stringify({ ...marker, pageId: a.pageId }), JSON.stringify({ ...marker, frameIds: [] })]) {
    page.setPluginData(key, bad)
    await assert.rejects(inspect(), /index-changed/)
  }
})

test('a failed recheck or damaged receipt disqualifies the appended round, even with matching markers', async t => {
  const { ctx, state, expected, a, b, root } = await rounds(t)
  const live = await state()
  const refuse = () => assert.throws(() => extendRounds(ctx, live, expected, a.pageId), /index-changed/)
  const second = loadPlan(root, b.operation)
  const index = join(root, 'reads', second.plan.index, 'receipt.json')
  const bytes = readFileSync(index)
  writeFileSync(index, JSON.stringify({ ...JSON.parse(bytes), titleHash: 'wrong document' }))
  refuse()
  writeFileSync(index, bytes)
  const image = join(b.directory, 'frame-2.png')
  const png = readFileSync(image)
  appendFileSync(image, 'damaged')
  refuse()
  writeFileSync(image, png)
  extendRounds(ctx, live, structuredClone(expected), a.pageId)
  once(second.dir, 'reconcile-' + randomUUID() + '.json', {
    operation: b.operation, status: 'created-unverified', at: new Date().toISOString(), reason: 'index-changed'
  })
  refuse()
})
