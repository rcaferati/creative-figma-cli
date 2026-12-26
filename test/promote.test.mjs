import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { setup, multiDraft } from './support/drawing.mjs'
import { applyRevision, previewRevision } from '../src/revise.mjs'
import { applyPromotion, previewPromotion, promotionStatus, reconcile } from '../src/promote.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { reconcileOperation } from '../src/recovery.mjs'
import { inspect, pendingProposal, status as journalStatus } from '../src/journal.mjs'
import { ready, stageEntry } from '../src/local.mjs'

// A text-dependent pixel exercises the real revision and PNG comparison paths.
// The synthetic editor uses 12 × 8 frames with one editable text child.
function render(blank, text) {
  const data = Buffer.alloc(49 * 8)
  const pixel = 2 * 49 + 1 + 2 * 4
  data.writeUInt32BE((crc32(text) | 255) >>> 0, pixel)
  const body = Buffer.concat([Buffer.from('IDAT'), deflateSync(data)])
  const size = Buffer.alloc(4)
  const crc = Buffer.alloc(4)
  size.writeUInt32BE(body.length - 4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([blank.subarray(0, 33), size, body, crc, blank.subarray(-12)])
}

function metadata(node) {
  const map = new Map()
  node.getPluginData = key => map.get(key) || ''
  node.setPluginData = (key, value) => map.set(key, value)
}

function appendChild(child) {
  const from = child.parent.children
  const index = from.indexOf(child)
  assert.notEqual(index, -1)
  from.splice(index, 1)
  child.parent = this
  this.children.push(child)
}

function geometry(node) {
  Object.assign(node, { visible: true, locked: false, rotation: 0, opacity: 1 })
  function bounds() {
    const origin = node.type === 'TEXT' ? node.parent : { x: 0, y: 0 }
    return { x: node.x + origin.x, y: node.y + origin.y, width: node.width, height: node.height }
  }
  Object.defineProperties(node, {
    relativeTransform: { get: () => [[1, 0, node.x], [0, 1, node.y]] },
    absoluteBoundingBox: { get: bounds }, absoluteRenderBounds: { get: bounds }
  })
  return node
}

async function draft(t, { reverse = false, blank = false, multi = false } = {}) {
  const hooks = {}
  const ctx = await setup(t, { reverse, blank, fetch: (...args) => hooks.fetch?.(...args) })
  const { root, driver, figma, runtime } = ctx
  const [, approved] = figma.root.children
  const previous = approved?.children[0]
  if (!blank) {
    approved.appendChild = appendChild
    metadata(approved)
    metadata(previous)
    previous.exportAsync = figma.currentPage.children[0].exportAsync
    geometry(Object.assign(previous, { x: 30, y: 40, width: 12, height: 8 }))
    geometry(Object.assign(previous.children[0], { x: 2, y: 2, width: 8, height: 3, hasMissingFont: false }))
  }

  const clones = []
  let nextId = 0
  function copyNode(source, parent) {
    const node = { ...source, id: '4:' + ++nextId }
    Object.defineProperty(node, 'parent', { writable: true, value: parent })
    node.children = source.children.map(child => copyNode(child, node))
    metadata(node)
    return geometry(node)
  }
  const frame = figma.createFrame
  const text = figma.createText
  figma.createFrame = () => {
    const node = geometry(frame())
    metadata(node)
    const blank = node.exportAsync
    node.layoutMode = 'NONE'
    node.exportAsync = async function (options) {
      return render(await blank.call(this, options), this.children[0].characters)
    }
    node.clone = function () {
      const copy = copyNode(this, this.parent)
      this.parent.children.push(copy) // Figma initially attaches a clone beside the original.
      clones.push(copy)
      return copy
    }
    return node
  }
  figma.createText = () => geometry(Object.assign(text(), {
    x: 2, y: 2, width: 8, height: 3, autoRename: false,
    fontName: { family: 'Inter', style: 'Medium' }, fontSize: 2,
    textAutoResize: 'WIDTH_AND_HEIGHT', textAlignHorizontal: 'LEFT',
    getStyledTextSegments() {
      return [{ characters: this.characters, start: 0, end: this.characters.length, fontName: this.fontName }]
    }
  }))
  figma.loadFontAsync = async () => {}
  const review = multi ? await multiDraft(ctx) : await ctx.execute()
  const page = figma.root.children.at(-1)
  // Logical identities come from the review even when the layer stack is reversed.
  const [cover, chart] = review.frames.map(f => page.children.find(node => node.id === f.id))
  const roles = []
  runtime.codeFromEditor = async role => {
    roles.push(role)
    if (role === 'observer') {
      const script = readFileSync(join(root, 'bridge', 'code.js'), 'utf8')
      assert.doesNotMatch(script, /post\('authorize'|\.clone\(|\.setPluginData\(|figma\.createPage\(/)
      hooks.observer?.()
    }
    return driver.code
  }
  const initial = driver.endpoints.length
  const propose = async (options, frame = cover.id, source = review) => {
    const result = await previewPromotion(root, {
      from: source.operation, baseline: basename(source.directory), frame, ...options
    }, runtime)
    const id = result.plan.operation
    const grant = { operation: id, approve: result.digest }
    const dir = join(root, 'promotions', id)
    return { ...result, id, grant, dir,
      apply: (approval = grant) => applyPromotion(root, id, () => approval, runtime),
      recover: () => reconcile(root, id, runtime),
      status: () => promotionStatus(root, id),
      has: file => existsSync(join(dir, file + '.json')),
      record: file => JSON.parse(readFileSync(join(dir, file + '.json'))) }
  }
  return { ...ctx, approved, previous, page, cover, chart, clones, roles, propose, hooks, review,
    permits: () => driver.endpoints.slice(initial).filter(path => path === '/authorize').length,
    protectedState: () => JSON.stringify([figma.currentPage, figma.viewport, page, previous]) }
}

const fresh = { newPage: 'New approvals' }
const existing = { destination: '2:1' }

test('rechecks pin copied text layer IDs at the original zoom and after navigation', async t => {
  const d = await draft(t)
  const op = await d.propose(existing)
  const original = await op.apply()
  const text = d.clones[0].children[0]
  const id = text.id
  text.id = '953:94156'
  for (const zoom of [d.figma.viewport.zoom, d.figma.viewport.zoom + 1]) {
    d.figma.viewport.zoom = zoom
    const mismatch = await reconcileOperation(d.root, op.id, d.runtime)
    assert.equal(mismatch.status, 'promoted-unverified')
    assert.equal(mismatch.reason, 'protected-state-changed')
    assert.equal(op.status().attention, true)
  }
  text.id = id
  const restored = await reconcileOperation(d.root, op.id, d.runtime)
  assert.equal(restored.status, 'verified')
  assert.deepEqual(restored.copies, original.copies)
  assert.equal(op.status().attention, false)
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 1)
})

for (const target of [fresh, existing]) {
  test('only a verified duplicate promotion releases the hold for ' + (target.newPage || target.destination), async t => {
    const d = await draft(t)
    const old = await d.propose(target)
    const newer = await d.propose(target)
    const pending = () => pendingProposal(d.root, d.review.operation)
    assert.equal(pending(), true)
    assert.equal((await newer.apply()).status, 'verified')
    assert.equal(pending(), false)
    assert.equal(old.has('issued'), false)
    assert.equal(d.permits(), 1)
    assert.equal(d.clones.length, 1)
  })
}

for (const difference of ['destination', 'source']) {
  test('a different promotion ' + difference + ' remains protected', async t => {
    const d = await draft(t)
    if (difference === 'destination') await d.propose(fresh)
    else await d.propose(existing, d.chart.id)
    const replacement = await d.propose(existing)
    await replacement.apply()
    assert.equal(pendingProposal(d.root, d.review.operation), true)
    assert.equal(d.permits(), 1)
  })
}

test('a verified promotion can be read on the destination or the source draft without another copy', async t => {
  const d = await draft(t)
  const op = await d.propose(existing)
  const original = await op.apply()
  for (const visible of [d.approved, d.page]) {
    d.figma.currentPage = visible
    visible.selection = [visible.children.at(-1)]
    d.figma.viewport.zoom += 0.5
    const before = d.protectedState()
    const check = await op.recover()
    assert.equal(check.pageChangedSinceWrite, true)
    assert.equal(check.viewportBaseline, basename(original.directory))
    assert.deepEqual(check.copies, original.copies)
    assert.equal(d.protectedState(), before)
  }
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 1)
})

for (const [view, target] of [['source', fresh], ['source', existing], ['destination', existing]]) {
  test('promote to a ' + (target === fresh ? 'new' : 'reviewed') +
    ' page while viewing the ' + view + ' without changing selection or camera', async t => {
    const d = await draft(t)
    const visible = view === 'source' ? d.page : d.approved
    const selected = view === 'source' ? d.cover : d.previous
    d.figma.currentPage = visible
    visible.selection = [selected]
    visible.loadAsync = async () => assert.fail('the visible page is already loaded')
    d.figma.viewport.zoom = 1.5
    const camera = structuredClone(d.figma.viewport)
    const protectedContent = () => JSON.stringify([d.page.children, d.previous])
    const before = protectedContent()
    const op = await d.propose(target, d.chart.id + ',' + d.cover.id)
    const receipt = await op.apply()
    assert.equal(receipt.status, 'verified')
    assert.equal(receipt.viewUnchanged, true)
    assert.deepEqual(receipt.copies.map(c => c.source), [d.chart.id, d.cover.id])
    assert.equal(receipt.previousEntries, target === fresh ? 0 : 1)
    assert.deepEqual(d.roles.slice(-2), ['writer', 'observer'])
    assert.equal(d.figma.currentPage, visible)
    assert.deepEqual(visible.selection, [selected])
    assert.deepEqual(d.figma.viewport, camera)
    assert.equal(protectedContent(), before)
    assert.equal(d.clones.length, 2)
    assert.equal(d.permits(), 1)
  })
}

test('promotion from the active draft never reparents an existing frame returned by clone', async t => {
  const d = await draft(t)
  d.figma.currentPage = d.page
  d.page.selection = [d.chart]
  d.cover.clone = () => d.chart
  const before = d.protectedState()
  const op = await d.propose(existing)
  await assert.rejects(op.apply(), /write-unresolved/)
  assert.equal(d.protectedState(), before)
  assert.deepEqual(d.approved.children, [d.previous])
  assert.equal(d.clones.length, 0)
  assert.equal(d.permits(), 1)
  await assert.rejects(op.apply(), /operation-already-used/)
})

test('a change of selection during placement stops the next copy without moving the view back', async t => {
  const d = await draft(t)
  d.figma.currentPage = d.approved
  d.approved.selection = [d.previous]
  const op = await d.propose(existing, d.chart.id + ',' + d.cover.id)
  d.approved.appendChild = function (copy) {
    appendChild.call(this, copy)
    this.selection = []
  }
  await assert.rejects(op.apply(), /write-unresolved/)
  assert.deepEqual(d.approved.selection, [])
  assert.deepEqual(d.approved.children, [d.previous, d.clones[0]])
  await assert.rejects(op.apply(), /operation-already-used/)
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 1)
})

for (const target of [fresh, existing]) {
  test('standalone promotion checks the ' + (target === fresh ? 'new' : 'existing') +
    ' destination before asking and verifies one approved copy', async t => {
    const d = await draft(t)
    const op = await d.propose(target)
    let asked = 0
    const result = await runReadyWrite(d.root, { operation: op.id }, d.runtime, async ready => {
      asked++
      assert.deepEqual(ready, { operation: op.id, action: 'promote', digest: op.digest,
        verifiedAt: new Date(ready.verifiedAt).toISOString(), desktopReleased: true, writeAuthority: false })
      assert.equal(op.status().status, 'prepared')
      assert(!existsSync(join(op.dir, 'before')))
      assert.equal(d.permits(), 0)
      assert.equal(d.stats.pages, 1)
      assert.equal(d.clones.length, 0)
      return op.grant
    })
    assert.equal(asked, 1)
    assert.equal(result.status, 'verified')
    assert.deepEqual(d.roles.slice(-2), ['writer', 'observer'])
    assert.equal(d.permits(), 1)
    assert.equal(d.stats.pages, target === fresh ? 2 : 1)
    assert.equal(d.clones.length, 1)
  })
}

test('declining a standalone promotion creates no page, copy or before capture', async t => {
  const d = await draft(t)
  const op = await d.propose(fresh)
  await assert.rejects(runReadyWrite(d.root, { operation: op.id }, d.runtime, async () => {
    throw Error('approval-declined')
  }), /approval-declined/)
  assert.equal(op.status().status, 'prepared')
  assert(!existsSync(join(op.dir, 'before')))
  assert.equal(d.permits(), 0)
  assert.equal(d.stats.pages, 1)
  assert.equal(d.clones.length, 0)
})

for (const [target, reason, change] of [
  [fresh, 'stale-source', d => { d.cover.children[0].characters = 'Edited' }],
  [fresh, 'destination-exists', d => { d.figma.createPage().name = fresh.newPage }],
  [existing, 'destination-changed', d => { d.previous.x++ }]
]) {
  test('standalone promotion stops before asking on ' + reason, async t => {
    const d = await draft(t)
    const op = await d.propose(target)
    change(d)
    const { pages } = d.stats
    await assert.rejects(runReadyWrite(d.root, { operation: op.id }, d.runtime, () => assert.fail('asked')),
      { message: reason })
    assert.equal(op.status().status, 'prepared')
    assert(!existsSync(join(op.dir, 'before')))
    assert.equal(d.permits(), 0)
    assert.equal(d.stats.pages, pages)
    assert.equal(d.clones.length, 0)
  })
}

test('a cross-page source set protects every source page while a new destination remains available', async t => {
  const d = await draft(t, { multi: true })
  const before = d.protectedState()
  await assert.rejects(d.propose(existing), /invalid-destination/)
  const promotion = await d.propose(fresh)
  assert.deepEqual(promotion.plan.sources.map(p => p.target), ['1:2', '2:2'])
  const result = await promotion.apply()
  assert.equal(result.status, 'verified')
  assert.equal(d.protectedState(), before)
  assert.equal(d.permits(), 1)
  assert.equal(inspect(d.root, promotion.id).status, 'verified')
  assert.equal((await reconcileOperation(d.root, promotion.id, d.runtime)).status, 'verified')
  assert.equal(d.permits(), 1)
})

test('a verified promotion can be rechecked from a different viewport after a lost acknowledgment', async t => {
  const d = await draft(t, { blank: true })
  const camera = d.figma.viewport
  camera.bounds = { x: -200, y: -100, width: 1120, height: 1160 }
  const op = await d.propose(fresh)
  d.hooks.fetch = (url, opts, driver) => {
    if (url.endsWith('/complete')) {
      driver.takeover()
      throw Error('lost confirmation')
    }
  }
  await assert.rejects(op.apply(), /write-unresolved/)
  d.hooks.fetch = null
  const check = () => reconcileOperation(d.root, op.id, d.runtime)
  camera.zoom = 1
  const unresolved = await check()
  assert.equal(unresolved.status, 'write-unresolved')
  assert.equal(unresolved.reason, 'context-changed')
  assert.equal(unresolved.previouslyVerified, false)
  camera.zoom = 0.5
  const original = await check()
  assert.equal(original.status, 'verified')
  assert.equal(original.acknowledged, false)
  assert.equal(original.viewUnchanged, true)

  camera.center = { x: -800, y: 140 }
  camera.zoom = 2
  camera.bounds = { x: -940, y: -5, width: 280, height: 290 }
  const moved = structuredClone(camera)
  const result = await check()
  assert.equal(result.status, 'verified')
  assert.equal(result.acknowledged, false)
  assert.equal(result.viewUnchanged, false)
  assert.equal(result.viewportChangedSinceWrite, true)
  assert.notEqual(result.directory, original.directory)
  assert.deepEqual(result.copies, original.copies)
  assert.deepEqual(op.status().verified, original)
  assert.deepEqual(camera, moved)
  assert.equal(inspect(d.root, op.id).latestAttempt.status, 'verified')
  assert.equal(inspect(d.root, op.id).latestAttempt.viewportChangedSinceWrite, true)
  camera.bounds.width += 64
  const again = await op.recover()
  assert.equal(again.viewportBaseline, basename(original.directory))
  camera.bounds.width = -10
  assert.equal((await check()).reason, 'invalid-view')
  delete camera.bounds
  assert.equal((await check()).reason, 'invalid-view')
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 1)
})

test('local promotion status flags the newest failed observation until a read confirms the original copy', async t => {
  const d = await draft(t)
  const op = await d.propose(fresh)
  const original = await op.apply()
  const check = () => reconcileOperation(d.root, op.id, d.runtime)
  assert.equal(op.status().attention, false)
  d.clones[0].setPluginData('creative-figma-source', d.chart.id)
  assert.equal((await check()).reason, 'unexpected-copy')

  const release = stageEntry(ready(d.root), '// Another worker owns the bridge\n')
  try {
    const row = inspect(d.root, op.id)
    const failed = op.status()
    assert.equal(failed.status, 'verified')
    assert.deepEqual(failed.verified, original)
    assert.equal(failed.attention, true)
    assert.deepEqual(journalStatus(d.root).attention.map(item => item.operation), [op.id])
    assert.deepEqual(failed.latestAttempt, row.latestAttempt)
    assert.equal(failed.latestAttempt.reason, 'unexpected-copy')
    assert.equal(failed.next, 'creative-figma reconcile --operation ' + op.id)
    assert.equal(failed.next, row.next)
    assert.throws(() => ready(d.root), /bridge-not-idle/)
  } finally { release() }

  d.clones[0].setPluginData('creative-figma-source', d.cover.id)
  assert.equal((await check()).status, 'verified')
  const recovered = op.status()
  assert.equal(recovered.latestAttempt.status, 'verified')
  assert.equal(recovered.attention, false)
  assert.equal(recovered.next, inspect(d.root, op.id).next)
  assert.deepEqual(recovered.verified, original)
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 1)
})

test('selection between checks is independent of movement during observation or edits to a copy', async t => {
  const d = await draft(t)
  const op = await d.propose(existing)
  const original = await op.apply()
  const check = () => reconcileOperation(d.root, op.id, d.runtime)
  d.figma.viewport.center.y += 150
  const selection = d.figma.currentPage.selection
  d.figma.currentPage.selection = []
  const moved = await check()
  assert.equal(moved.status, 'verified')
  assert.equal(moved.selectionChangedSinceWrite, true)
  assert.deepEqual(d.figma.currentPage.selection, [])
  d.figma.currentPage.selection = selection
  d.hooks.observer = () => { d.figma.viewport.zoom *= 2 }
  assert.equal((await check()).reason, 'context-changed')
  d.hooks.observer = null
  d.clones[0].children[0].characters = 'Changed outside the CLI'
  const mismatch = await check()
  assert.equal(mismatch.status, 'promoted-unverified')
  assert.notEqual(mismatch.reason, 'context-changed')
  assert.deepEqual(op.status().verified, original)
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 1)
})

test('a blank start protects the empty page through revision, promotion and independent rechecks', async t => {
  const d = await draft(t, { blank: true })
  const { root, runtime, review, cover } = d
  const page = d.figma.currentPage
  assert.deepEqual(page.children, [])
  const { plan, digest } = previewRevision(root, {
    from: review.operation, baseline: basename(review.directory), frame: cover.id,
    node: cover.children[0].id, property: 'characters', value: '20:00'
  })
  assert.equal(plan.referenceId, null)
  await assert.rejects(applyRevision(root, plan.operation, () => d.grant, runtime), /independent-approval-required/)
  const revised = await applyRevision(root, plan.operation, () => ({ operation: plan.operation, approve: digest }), runtime)
  assert.equal(revised.referenceLayers, 0)
  assert.equal(revised.after, '20:00')
  await assert.rejects(d.propose({ destination: page.id }, cover.id, revised), /invalid-destination/)
  const proposal = await d.propose(fresh, cover.id, revised)
  assert.equal(proposal.plan.referenceId, null)
  await assert.rejects(proposal.apply(d.grant), /independent-approval-required/)
  const published = await proposal.apply()
  assert.equal(published.copies[0].pixelChanges, 0)
  assert.equal(d.clones[0].children[0].characters, '20:00')
  for (const result of [revised, published]) {
    for (const dir of [result.beforeDirectory, result.directory]) {
      assert(!existsSync(join(dir, 'reference.png')))
      const scope = JSON.parse(readFileSync(join(dir, 'scope.json')))
      assert.equal(scope.reference, null)
      assert.deepEqual(scope.index.children, [])
      assert.deepEqual(scope.index.pages, [{ id: page.id, name: page.name }])
    }
    assert.equal(inspect(root, result.operation).status, 'verified')
    assert.equal((await reconcileOperation(root, result.operation, runtime)).status, 'verified')
  }
  assert.equal((await d.inspect()).status, 'verified')
  assert.equal(d.driver.endpoints.filter(path => path === '/authorize').length, 3)
  assert.deepEqual(page.children, [])
  assert.deepEqual(page.selection, [])
  writeFileSync(join(revised.beforeDirectory, 'reference.png'), 'unexpected', { mode: 0o600 })
  assert.equal(inspect(root, revised.operation).status, 'damaged')
})

for (const reverse of [false, true]) {
  test('release rehearsal preserves the occupied page and ' + (reverse ? 'reversed' : 'normal') +
    ' draft stack through read-only reconciliation', async t => {
    const d = await draft(t, { reverse })
    const order = reverse ? [d.chart.id, d.cover.id] : [d.cover.id, d.chart.id]
    const immutable = () => JSON.stringify([d.figma.currentPage, d.figma.viewport, d.previous, d.chart])
    const protectedBefore = immutable()
    const inspect = await d.inspect()
    assert.notEqual(inspect.directory, d.review.directory)
    assert.deepEqual(inspect.files, d.review.files)
    assert.deepEqual(inspect.order, order)
    assert.deepEqual(inspect.frames.map(f => f.name), ['One', 'Two'])

    const { plan, digest } = previewRevision(d.root, {
      from: inspect.operation, baseline: basename(inspect.directory), frame: d.cover.id,
      node: d.cover.children[0].id, property: 'characters', value: '20:00'
    })
    const revised = await applyRevision(d.root, plan.operation,
      () => ({ operation: plan.operation, approve: digest }), d.runtime)
    assert.equal(revised.status, 'verified')
    assert.equal(revised.before, 'Hello One')
    assert.equal(revised.after, '20:00')
    assert.equal(immutable(), protectedBefore)
    const revisedState = d.protectedState()
    const promotion = await d.propose(existing, d.cover.id, revised)
    assert.deepEqual(promotion.plan.destination.order, [d.previous.id])
    assert.equal(promotion.status().status, 'prepared')
    const published = await promotion.apply()
    assert.equal(published.previousEntries, 1)
    assert.equal(published.from, revised.operation)
    assert.equal(published.baseline, basename(revised.directory))
    assert.equal(published.copies[0].source, d.cover.id)
    assert.equal(published.copies[0].pixelChanges, 0)
    assert.deepEqual(promotion.status().verified, published)
    const recovered = await promotion.recover()
    assert.notEqual(recovered.directory, published.directory)
    assert.deepEqual(recovered.copies, published.copies)
    assert.deepEqual(promotion.status().verified, published)

    const final = await d.inspect()
    assert.deepEqual(final.order, order)
    for (const file of ['layers.json', 'frame-1.png', 'frame-2.png']) {
      assert.deepEqual(readFileSync(join(final.directory, file)), readFileSync(join(revised.directory, file)))
    }
    assert.deepEqual(final.files['frame-2.png'], inspect.files['frame-2.png'])
    assert.notDeepEqual(final.files['frame-1.png'], inspect.files['frame-1.png'])
    assert.equal(immutable(), protectedBefore)
    assert.equal(d.protectedState(), revisedState)
    assert.equal(d.clones.length, 1)
    assert.deepEqual(d.approved.children, [d.previous, d.clones[0]])
    assert.equal(d.clones[0].children[0].characters, '20:00')
    assert.equal(d.driver.endpoints.filter(path => path === '/authorize').length, 3)
    assert.deepEqual(d.roles, ['observer', 'writer', 'observer', 'observer',
      'writer', 'observer', 'observer', 'observer'])
  })
}

test('local inspection rejects a promotion acknowledgment with a different copy ID', async t => {
  const d = await draft(t)
  const op = await d.propose(existing)
  await op.apply()
  assert.equal(inspect(d.root, op.id).status, 'verified')
  const ack = op.record('promoted')
  ack.copies[0].copy = '83:41'
  writeFileSync(join(op.dir, 'promoted.json'), JSON.stringify(ack))
  assert.equal(inspect(d.root, op.id).status, 'damaged')
  assert.throws(() => op.status(), /invalid-journal/)
  await assert.rejects(reconcileOperation(d.root, op.id, d.runtime), /invalid-journal/)
  assert.equal(d.clones.length, 1)
})

test('a mismatch between a destination receipt and its observer cannot clear the journal', async t => {
  const d = await draft(t)
  const op = await d.propose(existing)
  const report = await op.apply()
  writeFileSync(join(op.dir, 'verified.json'), JSON.stringify({ ...report, acknowledged: false }))
  assert.throws(() => op.status(), /invalid-promotion-history/)
  await assert.rejects(d.propose(fresh), /invalid-promotion-history/)
  assert.equal(d.clones.length, 1)
})

test('a changed reference during new page loading prevents cloning or replay', async t => {
  const d = await draft(t)
  const op = await d.propose(fresh)
  const create = d.figma.createPage
  d.figma.createPage = () => {
    const page = create()
    page.loadAsync = async () => { d.figma.currentPage.children[0].name = 'Concurrent edit' }
    return page
  }
  await assert.rejects(op.apply(), /write-unresolved/)
  assert.equal(d.figma.root.children.at(-1).children.length, 0)
  assert.equal(d.clones.length, 0)
  assert.equal(op.status().status, 'write-unresolved')
  await assert.rejects(op.apply(), /operation-already-used/)
  assert.equal(d.stats.pages, 2)
})

for (const [name, target] of [['new', fresh], ['existing', existing]]) {
  for (const choice of ['cover', 'chart']) {
    test('independently approve the ' + choice + ' on the ' + name + ' page', async t => {
      const d = await draft(t)
      const source = d[choice]
      const before = d.protectedState()
      const op = await d.propose(target, source.id)
      assert.equal(op.status().status, 'prepared')
      assert.deepEqual(d.roles, target === existing ? ['observer'] : [])
      const report = await op.apply()
      const destination = target === existing ? d.approved : d.figma.root.children.at(-1)
      const [copy] = d.clones
      assert.equal(report.status, 'verified')
      assert.equal(report.acknowledged, true)
      assert.equal(report.destination.id, destination.id)
      assert.deepEqual(op.status().destination, report.destination)
      assert.equal(report.destination.name, target.newPage ?? 'Approved')
      assert.equal(report.copies[0].source, source.id)
      assert.equal(report.copies[0].copy, copy.id)
      assert.equal(report.copies[0].pixelChanges, 0)
      assert.deepEqual(JSON.parse(readFileSync(join(report.directory, report.copies[0].map))), [
        { source: source.id, copy: copy.id },
        { source: source.children[0].id, copy: copy.children[0].id }
      ])
      assert.equal(report.previousEntries, target === existing ? 1 : 0)
      assert.deepEqual(report.unchangedSources, [d.cover.id, d.chart.id])
      assert.equal(d.protectedState(), before)
      assert.equal(d.stats.pages, target === existing ? 1 : 2)
      assert.deepEqual(destination.children, target === existing ? [d.previous, copy] : [copy])
      assert.equal(copy.parent, destination)
      assert.equal(copy.name, source.name)
      assert.notEqual(copy.id, source.id)
      assert.notEqual(copy.children[0].id, source.children[0].id)
      assert.equal(copy.children[0].type, 'TEXT')
      assert.equal(copy.children[0].characters, source.children[0].characters)
      assert.equal(copy.y, 0)
      assert.equal(copy.x, target === existing ? d.previous.x + d.previous.width + 80 : 0)
      assert.deepEqual(d.roles.slice(-2), ['writer', 'observer'])
      assert(op.has('issued') && op.has('promoted'))
      assert.deepEqual(op.status().verified, report)
      await assert.rejects(op.apply(), /operation-already-used/)
      assert.equal(d.permits(), 1)
      assert.equal(d.clones.length, 1)
    })
  }

  test(name + ' page refuses a stale approval and accepts the independently reviewed change', async t => {
    const d = await draft(t)
    const old = await d.propose(target)
    d.cover.children[0].characters = '32 places'
    await assert.rejects(old.apply())
    assert(!old.has('started') && !old.has('interruption'))
    assert.equal(old.status().status, 'prepared')
    assert(!old.has('issued'))
    assert.equal(d.clones.length, 0)
    assert.equal(d.stats.pages, 1)
    assert.equal(d.cover.children[0].characters, '32 places')
    const op = await d.propose(target, d.cover.id, await d.inspect())
    await assert.rejects(op.apply(old.grant), /independent-approval-required/)
    assert.equal((await op.apply()).status, 'verified')
    assert.equal(d.clones.length, 1)
    assert.equal(d.clones[0].children[0].characters, '32 places')
  })

  test(name + ' page rechecks the visible source after authorization and before cloning', async t => {
    const d = await draft(t)
    d.figma.currentPage = d.page
    d.page.selection = [d.cover]
    const op = await d.propose(target)
    d.hooks.fetch = url => {
      if (url.endsWith('/authorize')) d.cover.children[0].characters = 'Late edit'
    }
    await assert.rejects(op.apply(), /write-unresolved/)
    assert.equal(d.stats.pages, 1)
    assert.equal(d.clones.length, 0)
    assert.equal(d.cover.children[0].characters, 'Late edit')
    assert(op.has('issued') && !op.has('promoted'))
    await assert.rejects(op.apply(), /operation-already-used/)
    assert.equal(d.permits(), 1)
  })
}

test('promote the verified revision by its own receipt, preserving the original chart and the previous event', async t => {
  const d = await draft(t)
  const { plan, digest } = previewRevision(d.root, {
    from: d.review.operation, baseline: basename(d.review.directory), frame: d.cover.id,
    node: d.cover.children[0].id, property: 'characters', value: '20:00'
  })
  const approval = { operation: plan.operation, approve: digest }
  const revised = await applyRevision(d.root, plan.operation, () => approval, d.runtime)
  const before = d.protectedState()
  const op = await d.propose(existing, d.cover.id, revised)
  await assert.rejects(op.apply(approval), /independent-approval-required/)
  assert.equal((await op.apply()).status, 'verified')
  assert.equal(d.clones.length, 1)
  assert.equal(d.clones[0].children[0].characters, '20:00')
  assert.equal(d.cover.children[0].characters, '20:00')
  assert.equal(d.chart.children[0].characters, 'Hello Two')
  assert.equal(d.protectedState(), before)
})

test('append copies in explicit approval order without moving the previous entry', async t => {
  const d = await draft(t)
  const before = d.protectedState()
  const op = await d.propose(existing, [d.chart.id, d.cover.id].join(','))
  const result = await op.apply()
  const [previous, first, second] = d.approved.children
  assert.equal(previous, d.previous)
  assert.deepEqual(result.copies.map(entry => entry.source), [d.chart.id, d.cover.id])
  assert.deepEqual(result.copies.map(entry => entry.copy), [first.id, second.id])
  assert.deepEqual([first.name, second.name], [d.chart.name, d.cover.name])
  assert(first.x >= previous.x + previous.width && second.x >= first.x + first.width)
  assert.equal(d.protectedState(), before)
  assert.equal(d.permits(), 1)
})

test('a verified page can receive a later approval while retaining its first copy', async t => {
  const d = await draft(t)
  const first = await d.propose(fresh)
  const result = await first.apply()
  const page = d.figma.root.children.at(-1)
  const prior = JSON.stringify(page.children[0])
  const op = await d.propose({ destination: result.destination.id }, d.chart.id, await d.inspect())
  const next = await op.apply()
  assert.equal(next.previousEntries, 1)
  assert.equal(next.copies[0].source, d.chart.id)
  const priorCheck = await reconcileOperation(d.root, first.id, d.runtime)
  assert.equal(priorCheck.status, 'superseded')
  assert.equal(priorCheck.supersededBy, op.id)
  // A mismatch recorded before the redirect was introduced remains
  // pending until a fresh read verifies the destination and prior entries.
  writeFileSync(join(first.dir, 'reconcile-' + randomUUID() + '.json'), JSON.stringify({
    operation: first.id, at: new Date().toISOString(), status: 'promoted-unverified', reason: 'unexpected-copy-count'
  }), { mode: 0o600 })
  assert.equal(first.status().attention, true)
  assert.equal((await reconcileOperation(d.root, op.id, d.runtime)).status, 'verified')
  assert.equal(first.status().attention, false)
  assert.equal(inspect(d.root, first.id).resolvedBy, op.id)
  assert.equal(JSON.stringify(page.children[0]), prior)
  assert.equal(page.children.length, 2)
  assert.equal(d.stats.pages, 2)
  assert.equal(d.permits(), 2)
})

test('a later approved append cannot explain a gap in the destination history', async t => {
  const d = await draft(t)
  const first = await d.propose(fresh)
  const result = await first.apply()
  d.clones[0].name = 'Changed outside the approved operation'
  const op = await d.propose({ destination: result.destination.id }, d.chart.id, await d.inspect())
  await op.apply()
  const earlier = await reconcileOperation(d.root, first.id, d.runtime)
  assert.equal(earlier.reason, 'unexpected-copy-count')
  assert.equal((await reconcileOperation(d.root, op.id, d.runtime)).status, 'verified')
  assert.equal(first.status().attention, true)
  assert.equal(inspect(d.root, first.id).supersededBy, undefined)
  assert.equal(d.permits(), 2)
})

test('incorrect grants, a tampered proposal and a premature reconciliation cannot write', async t => {
  const d = await draft(t)
  const op = await d.propose(fresh)
  await assert.rejects(op.recover())
  await assert.rejects(op.apply(d.grant), /independent-approval-required/)
  await assert.rejects(op.apply({ ...op.grant, approve: 'bad' }), /independent-approval-required/)
  appendFileSync(join(op.dir, 'plan.json'), 'tampered')
  await assert.rejects(op.apply())
  assert(!op.has('started'))
  assert.deepEqual(d.roles, ['writer', 'writer'])
  assert.equal(d.permits(), 0)
  assert.equal(d.clones.length, 0)
})

test('locked source and conflicting destinations stop before a permit', async t => {
  const d = await draft(t)
  for (const input of [{ destination: d.page.id }, { destination: d.figma.currentPage.id },
    { ...existing, ...fresh }, { newPage: d.page.name }, { newPage: d.approved.name },
    { ...fresh, frame: d.cover.children[0].id }, { ...fresh, frame: d.cover.id + ',' + d.cover.id },
    { ...fresh, baseline: '../' + basename(d.review.directory) }]) {
    await assert.rejects(d.propose(input))
  }
  const op = await d.propose(fresh)
  d.cover.locked = true
  await assert.rejects(op.apply())
  assert(!op.has('issued'))
  assert.equal(d.clones.length, 0)
  assert.equal(d.stats.pages, 1)
})

test('a 9th destination entry is verified without relaxing the individual draft limit', async t => {
  const d = await draft(t)
  while (d.approved.children.length < 8) {
    const entry = d.cover.clone()
    d.approved.appendChild(entry)
    entry.x = 100 * d.approved.children.length
  }
  const op = await d.propose(existing)
  const result = await op.apply()
  assert.equal(result.previousEntries, 8)
  assert.equal(result.status, 'verified')
  assert.equal(d.permits(), 1)
})

test('a full destination refuses a 25th entry without moving prior work', async t => {
  const d = await draft(t)
  while (d.approved.children.length < 24) {
    const entry = d.cover.clone()
    d.approved.appendChild(entry)
    entry.x = 100 * d.approved.children.length
  }
  const before = JSON.stringify(d.approved)
  await assert.rejects(d.propose(existing))
  assert.equal(JSON.stringify(d.approved), before)
  assert.equal(d.permits(), 0)
})

test('operator takeover during pairing never reaches the write permit', async t => {
  const d = await draft(t)
  const op = await d.propose(fresh)
  d.runtime.codeFromEditor = async () => {
    d.driver.takeover()
    return d.driver.code
  }
  await assert.rejects(op.apply())
  assert(!op.has('started') && !op.has('interruption'))
  assert.equal(op.status().status, 'prepared')
  assert.equal(d.stats.pages, 1)
  assert.equal(d.clones.length, 0)
  assert.equal(d.permits(), 0)
})

test('changing a previous entry invalidates the destination approval until reviewed again', async t => {
  const d = await draft(t)
  const old = await d.propose(existing)
  d.previous.children[0].characters = 'Do not overwrite'
  await assert.rejects(old.apply())
  assert(!old.has('issued'))
  assert.equal(d.clones.length, 0)
  const op = await d.propose(existing)
  assert.equal((await op.apply()).status, 'verified')
  assert.equal(d.previous.children[0].characters, 'Do not overwrite')
})

test('a visible destination race at authorization leaves all prior entries in place', async t => {
  const d = await draft(t)
  d.figma.currentPage = d.approved
  d.approved.selection = [d.previous]
  const op = await d.propose(existing)
  d.hooks.fetch = url => {
    if (url.endsWith('/authorize')) d.previous.x++
  }
  await assert.rejects(op.apply(), /write-unresolved/)
  assert.equal(d.clones.length, 0)
  assert.equal(d.previous.x, 31)
  assert.deepEqual(d.approved.children, [d.previous])
})

for (const [name, change] of [
  ['copy content', d => { d.clones[0].children[0].characters = 'Other' }],
  ['copy provenance', d => { d.clones[0].setPluginData('creative-figma-source', d.chart.id) }],
  ['the copy pixels without layer drift', d => {
    d.clones[0].exportAsync = d.figma.currentPage.children[0].exportAsync
  }],
  ['the previous entry', d => { d.previous.x++ }],
  ['the unchosen alternative', d => { d.chart.children[0].characters = 'Other' }],
  ['the operator viewport', d => { d.figma.viewport.zoom *= 2 }]
]) {
  test('the independent observer detects a change to ' + name, async t => {
    const d = await draft(t)
    const op = await d.propose(existing)
    d.hooks.observer = () => change(d)
    await assert.rejects(op.apply(), /promoted-unverified/)
    assert.equal(op.record('interruption').status, 'promoted-unverified')
    assert(op.has('promoted'))
    assert.equal(d.permits(), 1)
    assert.equal(d.clones.length, 1)
  })
}

test('after a failed export a read-only observer verifies the single existing copy', async t => {
  const d = await draft(t)
  const op = await d.propose(fresh)
  d.hooks.observer = () => { d.stats.failRender = true }
  await assert.rejects(op.apply(), /promoted-unverified/)
  assert.equal(op.status().status, 'promoted-unverified')
  d.hooks.observer = null
  d.stats.failRender = false
  assert.equal((await op.recover()).status, 'verified')
  assert.deepEqual(d.roles, ['writer', 'observer', 'observer'])
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 1)
})

test('a lost reply followed by an empty read stays unresolved until the same copy appears', async t => {
  const d = await draft(t)
  const op = await d.propose(existing)
  const competing = await d.propose(fresh)
  d.hooks.fetch = (url, opts, driver) => {
    if (url.endsWith('/complete')) {
      driver.takeover()
      throw Error('lost confirmation')
    }
  }
  await assert.rejects(op.apply(), /write-unresolved/)
  assert.equal(d.clones.length, 1)
  const delayed = d.approved.children.pop()
  d.hooks.fetch = null
  await assert.rejects(op.recover())
  await assert.rejects(op.apply(), /operation-already-used/)
  assert.equal(op.status().status, 'write-unresolved')
  await assert.rejects(d.propose(fresh), /pending-promotion/)
  await assert.rejects(competing.apply(), /write-unresolved/)
  assert(!competing.has('started'))
  assert(!competing.has('issued'))
  assert.equal(op.record('interruption').status, 'write-unresolved')
  assert(!op.has('promoted'))
  d.approved.children.push(delayed)
  const result = await reconcileOperation(d.root, op.id, d.runtime)
  assert.equal(result.status, 'verified')
  assert.equal(inspect(d.root, op.id).latestAttempt.status, 'verified')
  assert.equal(inspect(d.root, op.id).status, 'verified')
  assert.equal(result.acknowledged, false)
  const status = op.status()
  assert.equal(status.status, 'verified')
  assert.equal(status.acknowledged, false)
  assert.equal(status.interruption.status, 'write-unresolved')
  assert.deepEqual(status.verified, result)
  assert.equal(result.copies[0].copy, delayed.id)
  assert.deepEqual(d.approved.children, [d.previous, delayed])
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 1)
})

// Change only the copy's exported bytes on the first read. The second
// observer must see the same native clone without a second write permit.
async function observeDrift(t, second) {
  const d = await draft(t)
  const op = await d.propose(existing)
  const start = d.roles.length
  let original, observations = 0
  d.hooks.observer = () => {
    const copy = d.clones[0]
    if (++observations === 1) {
      original = copy.exportAsync
      copy.exportAsync = d.figma.currentPage.children[0].exportAsync
    } else {
      assert.equal(observations, 2)
      second?.({ d, op, copy, original })
    }
  }
  t.after(() => {
    assert.deepEqual(d.roles.slice(start), ['writer', 'observer', 'observer'])
    assert.equal(d.permits(), 1)
    assert.equal(d.clones.length, 1)
    assert.deepEqual(d.approved.children, [d.previous, d.clones[0]])
  })
  return { d, op }
}

test('stable large render drift confirms execution while retaining a scoped visual review', async t => {
  const { d, op } = await observeDrift(t)
  await assert.rejects(op.apply(), /promoted-unverified/)
  const row = inspect(d.root, op.id)
  assert.equal(row.status, 'promoted-unverified')
  assert.equal(row.reason, 'copy-pixels-mismatch')
  assert.equal(row.acknowledged, true)
  assert.equal(row.execution, 'confirmed')
  assert.equal(row.rendering, 'review-required')
  assert.equal(row.restriction, 'affected-designs')
  assert.equal(op.has('verified'), false)
  await assert.rejects(op.apply(), /operation-already-used/)
})

test('transient copy render drift recovers automatically through an exact second observation', async t => {
  const { d, op } = await observeDrift(t, ({ copy, original }) => { copy.exportAsync = original })
  const result = await op.apply()
  assert.equal(result.status, 'verified')
  assert.equal(result.execution, 'confirmed')
  assert.equal(result.rendering, 'exact')
  assert.deepEqual(result.recovery, { mode: 'read-only', observations: 2, replayed: false })
  assert.equal(result.copies[0].copy, d.clones[0].id)
  assert.equal(result.copies[0].pixelChanges, 0)
  assert.equal(result.copies[0].identicalPng, true)
  assert.equal(inspect(d.root, op.id).status, 'verified')
  assert.equal(op.status().attention, false)
})

test('two different incorrect renders cannot establish a stable scoped discrepancy', async t => {
  const { d, op } = await observeDrift(t, ({ copy, d }) => {
    copy.exportAsync = options => d.chart.exportAsync(options)
  })
  await assert.rejects(op.apply(), /promoted-unverified/)
  const row = inspect(d.root, op.id)
  assert.equal(row.status, 'promoted-unverified')
  assert.equal(row.reason, 'copy-pixels-mismatch')
  assert.notEqual(row.restriction, 'affected-designs')
  assert.equal(op.has('verified'), false)
})

test('a structural change on the second observation cannot be isolated as render drift', async t => {
  const { d, op } = await observeDrift(t, ({ copy }) => { copy.children[0].characters = 'Changed' })
  await assert.rejects(op.apply(), /promoted-unverified/)
  const row = inspect(d.root, op.id)
  assert.equal(row.status, 'promoted-unverified')
  assert.equal(row.reason, 'copy-layer-mismatch')
  assert.notEqual(row.restriction, 'affected-designs')
  assert.equal(op.has('verified'), false)
})

test('an inconsistent writer acknowledgment prevents scoped render recovery', async t => {
  const { d, op } = await observeDrift(t, ({ op }) => {
    const ack = op.record('promoted')
    ack.copies[0].copy = '4:9999'
    writeFileSync(join(op.dir, 'promoted.json'), JSON.stringify(ack))
  })
  await assert.rejects(op.apply(), /promoted-unverified/)
  assert.equal(op.record('interruption').reason, 'confirmation-mismatch')
  assert.notEqual(inspect(d.root, op.id).restriction, 'affected-designs')
  assert.equal(op.has('verified'), false)
})

test('tampered render observations cannot keep a promotion restricted to affected designs', async t => {
  const { readdir } = await import('node:fs/promises')
  const { d, op } = await observeDrift(t)
  await assert.rejects(op.apply(), /promoted-unverified/)
  assert.equal(inspect(d.root, op.id).restriction, 'affected-designs')
  const captures = (await readdir(op.dir)).filter(name => name.startsWith('after-'))
  assert.equal(captures.length, 2)
  for (const name of captures) {
    const file = join(op.dir, name, 'scope.json')
    const original = readFileSync(file)
    appendFileSync(file, ' ')
    const row = inspect(d.root, op.id)
    assert.notEqual(row.restriction, 'affected-designs')
    assert.notEqual(row.status, 'verified')
    writeFileSync(file, original)
  }
})

test('only an explicitly returned permit plus unchanged independent evidence retires an unused promotion', async t => {
  const d = await draft(t)
  const op = await d.propose(existing)
  d.hooks.fetch = url => {
    if (url.endsWith('/authorize')) d.previous.x++
    if (url.endsWith('/refuse')) d.previous.x--
  }
  await assert.rejects(op.apply(), /write-unresolved/)
  assert.equal(d.clones.length, 0)
  assert.equal(op.record('refusal').refusal, op.record('issued').refusal)
  assert.equal(op.status().status, 'write-unresolved')
  d.hooks.fetch = null
  const result = await reconcileOperation(d.root, op.id, d.runtime)
  assert.equal(result.status, 'not-executed')
  assert.equal(result.replayed, false)
  assert.equal(op.status().attention, false)
  assert(!op.has('promoted') && !op.has('verified'))
  const roles = d.roles.slice()
  assert.equal((await reconcileOperation(d.root, op.id, d.runtime)).status, 'not-executed')
  assert.deepEqual(d.roles, roles)
  await assert.rejects(op.apply(), /operation-already-used/)
  assert.equal(d.clones.length, 0)
  assert.equal(d.permits(), 1)
  const next = await d.propose(existing)
  assert.equal((await next.apply()).status, 'verified')
  assert.equal(d.clones.length, 1)
  assert.equal(d.permits(), 2)
  writeFileSync(join(op.dir, 'refusal.json'), JSON.stringify({ ...op.record('refusal'), refusal: randomUUID() }))
  assert.equal(inspect(d.root, op.id).status, 'damaged')
})

test('a post-permit race that changes evidence cannot resolve the promotion as unused', async t => {
  const d = await draft(t)
  const op = await d.propose(existing)
  d.hooks.fetch = url => {
    if (url.endsWith('/authorize')) d.previous.x++
  }
  await assert.rejects(op.apply(), /write-unresolved/)
  assert(op.has('refusal'))
  d.hooks.fetch = null
  assert.equal((await reconcileOperation(d.root, op.id, d.runtime)).status, 'write-unresolved')
  assert(!op.has('not-executed'))
  assert.equal(d.clones.length, 0)
  await assert.rejects(d.propose(fresh), /pending-promotion/)
})
