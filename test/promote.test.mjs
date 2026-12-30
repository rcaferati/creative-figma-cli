import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { preview, appendDependencies, verifiedRead } from '../src/plan.mjs'
import { setup, multiDraft, pinRead } from './support/drawing.mjs'
import { prepareExplore, apply, review as refresh } from '../src/explore.mjs'
import { context } from '../src/context.mjs'
import { applyRevision, previewRevision } from '../src/revise.mjs'
import { applyPromotion, previewPromotion, promotionStatus, reconcile } from '../src/promote.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { reconcileOperation } from '../src/recovery.mjs'
import { checkDesktopWrites, inspect, needsAttention, pendingProposal, status as journalStatus } from '../src/journal.mjs'
import { handoffCheck } from '../src/author.mjs'
import { ready, record, paths, digest, stageEntry } from '../src/local.mjs'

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
    const origin = ['TEXT','ELLIPSE','RECTANGLE','VECTOR'].includes(node.type) ? node.parent : { x: 0, y: 0 }
    return { x: node.x + origin.x, y: node.y + origin.y, width: node.width, height: node.height }
  }
  Object.defineProperties(node, {
    relativeTransform: { get: () => [[1, 0, node.x], [0, 1, node.y]] },
    absoluteBoundingBox: { get: bounds },
    absoluteRenderBounds: { get() {
      const box = bounds()
      if (node.inkOffset) box.width += node.inkOffset
      return box
    } }
  })
  return node
}

async function draft(t, { reverse = false, blank = false, multi = false, marker, documentHash } = {}) {
  let mark = 0
  function addMarker(frame) {
    const child = geometry({ type: marker, name: 'mark', id: '29:' + ++mark, x: 1, y: 7, width: 1, height: 1,
      children: [], ...(marker === 'VECTOR' && { vectorPaths: [{ data: 'M0 0L1 1', windingRule: 'NONZERO' }] }) })
    if (marker === 'RECTANGLE') Object.assign(child, {
      layoutSizingVertical:'FIXED', layoutSizingHorizontal:'FIXED', cornerRadius:0,
      strokes:[{ type:'SOLID', color:{ r:0, g:0, b:0 } }], strokeAlign:'INSIDE', strokeWeight:1,
      fills:[{ type:'SOLID', color:{ r:1, g:0, b:0 }, opacity:0.7 }],
      resizeWithoutConstraints(width, height) { this.width = width; this.height = height }
    })
    Object.defineProperty(child, 'parent', { writable: true, value: frame })
    frame.children.push(child)
  }
  const hooks = {}
  const ctx = await setup(t, { reverse, blank, documentHash, fetch: (...args) => hooks.fetch?.(...args) })
  const { root, driver, figma, runtime } = ctx
  const [, approved] = figma.root.children
  const previous = approved?.children[0]
  if (!blank) {
    approved.appendChild = appendChild
    metadata(approved)
    metadata(previous)
    if (marker) addMarker(previous)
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
    if (marker) {
      const append = node.appendChild
      node.appendChild = child => {
        append(child)
        if (node.children.length === 1) addMarker(node)
      }
    }
    node.exportAsync = async function (options) {
      const [caption, shape] = this.children
      const styles = marker === 'RECTANGLE' ? JSON.stringify([caption.fontSize, shape.height, shape.fills,
        shape.cornerRadius, shape.strokeWeight]) : ''
      return render(await blank.call(this, options), caption.characters + styles)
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
  return { ...ctx, documentHash, approved, previous, page, cover, chart, clones, roles, propose, hooks, review,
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

test('a reference page accepts new copies while every existing source and sibling is protected', async t => {
  const d = await draft(t, { multi: true })
  const before = d.protectedState()
  const promotion = await d.propose(existing)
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

test('a full destination refuses a 65th entry without moving prior work', async t => {
  const d = await draft(t)
  while (d.approved.children.length < 64) {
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

// These are full isolated CLI workflows. A getter on the mock shape
// changes only its measured painted width, never the exported pixels.
const oneStep = 2 ** -22
for (const marker of ['ELLIPSE', 'RECTANGLE', 'VECTOR']) {
  for (const lost of [false, true]) {
    test(`same-position ${marker} remeasurement survives recovery, lost reply=${lost}`, async t => {
      const d = await draft(t, { marker })
      const op = await d.propose(fresh)
      const mark = d.cover.children[1]
      mark.inkOffset = oneStep
      const prepareObservation = () => {
        d.clones[0].children[1].inkOffset = 0
        mark.inkOffset = 0
      }
      let result
      if (lost) {
        d.hooks.fetch = (url, options, driver) => {
          if (url.endsWith('/complete')) { driver.takeover(); throw Error('lost response') }
        }
        await assert.rejects(op.apply(), /write-unresolved/)
        d.hooks.fetch = null
        prepareObservation()
        result = await reconcileOperation(d.root, op.id, d.runtime)
      } else {
        d.hooks.observer = prepareObservation
        result = await op.apply()
      }
      assert.equal(result.status, 'verified')
      assert.equal(result.acknowledged, !lost)
      assert.equal(result.renderCheck.length, 2)
      assert.deepEqual(result.roundedSourceInk, [mark.id])
      const copy = result.copies[0]
      assert.deepEqual(copy.roundedShapeInk ?? copy.roundedVectorInk, [mark.id])
      assert.equal(copy.pixelChanges, 0)
      assert.equal(inspect(d.root, op.id).status, 'verified')
      assert.equal((await op.recover()).status, 'verified')
      assert.equal(d.permits(), 1)
      assert.equal(d.clones.length, 1)
      const witness = join(op.dir, result.renderCheck[0].receipt, 'layers.json')
      appendFileSync(witness, ' ')
      assert.equal(inspect(d.root, op.id).status, 'damaged')
    })
  }
}

test('prior entry drift is pinned to the proposal and the before capture', async t => {
  const d = await draft(t, { marker: 'ELLIPSE' })
  const op = await d.propose(existing)
  const prior = d.previous.children[1]
  prior.inkOffset = 2 ** -18
  const result = await op.apply()
  assert.deepEqual(result.roundedPriorInk, [prior.id])
  assert.equal(result.renderCheck.length, 2)
  assert.equal(inspect(d.root, op.id).status, 'verified')
  prior.inkOffset *= 2
  await assert.rejects(op.recover(), /prior-entries-changed/)
  prior.inkOffset = 0
  prior.opacity = .99
  await assert.rejects(op.recover(), /prior-entries-changed/)
  assert.equal(d.permits(), 1)
  assert.equal(d.clones.length, 1)
})

test('revision checks the reviewed draft, unedited control, saved receipt and subsequent promotion', async t => {
  const d = await draft(t, { marker: 'RECTANGLE' })
  const { plan, digest } = previewRevision(d.root, {
    from: d.review.operation, baseline: basename(d.review.directory),
    edits: [{ frame: d.cover.id, node: d.cover.children[0].id, property: 'characters', value: '20:00' }]
  })
  const mark = d.chart.children[1]
  mark.inkOffset = oneStep
  d.hooks.observer = () => { mark.inkOffset = 0 }
  const report = await applyRevision(d.root, plan.operation, () => ({ operation: plan.operation, approve: digest }), d.runtime)
  assert.deepEqual(report.roundedReviewInk, [mark.id])
  assert.deepEqual(report.roundedControlInk, [mark.id])
  assert.equal(inspect(d.root, plan.operation).status, 'verified')
  const op = await d.propose(fresh, d.cover.id, report)
  assert.equal((await op.apply()).status, 'verified')
  assert.equal(d.permits(), 2)
  assert.equal(d.clones.length, 1)
})


async function extend(d, page, options = {}) {
  const { root, runtime, input } = d
  const { recipe, title } = input
  const original = await prepareExplore(root, {
    'native-only': true, title, destination:page.id, recipe, options:JSON.stringify(input.options), ...options
  }, runtime)
  const { index, reference } = original.plan
  const { plan, digest } = !d.documentHash ? original : preview(root, {
    title, appendTo:page.id, recipe, options:input.options, index:pinRead(root, index, d.documentHash),
    ...(reference ? { reference:pinRead(root, reference, d.documentHash) } : { blank:true })
  })
  assert.equal(plan.effect, 'append-draft-frames')
  assert.equal(plan.appendTo, page.id)
  assert.equal(plan.blank, undefined)
  const operation = plan.operation
  return { operation, plan, run:() => apply(root, operation, recipe, () => ({ operation, approve:digest }), runtime) }
}

test('extend the visible page twice, revise earlier additions and promote without creating pages', async t => {
  const d = await draft(t)
  const { root, runtime, figma } = d
  const page = figma.currentPage
  metadata(page)
  page.appendChild = appendChild
  const original = JSON.stringify(page.children)
  const view = () => JSON.stringify([page.id, page.selection, figma.viewport])
  const before = view()
  const first = await (await extend(d, page)).run()
  assert.equal(first.pageId, page.id)
  assert.equal((await refresh(root, d.review.operation, runtime)).status, 'verified')
  const second = await (await extend(d, page, { sources:'1:2,2:2' })).run()
  assert.equal(second.pageId, page.id)
  assert.equal((await refresh(root, d.review.operation, runtime)).status, 'verified')
  assert.deepEqual(page.children.slice(2).map(n => n.id), [...first.order, ...second.order])
  assert.ok(page.children[2].x >= 1080)
  assert.ok(page.children[4].x > page.children[2].x + 12)
  const frame = page.children[2]
  const current = await refresh(root, first.operation, runtime)
  const { plan, digest } = previewRevision(root, { from:first.operation, baseline:basename(current.directory),
    frame:frame.id, node:frame.children[0].id, property:'characters', value:'Updated' })
  const revised = await applyRevision(root, plan.operation, () => ({operation:plan.operation, approve:digest}), runtime)
  assert.equal(revised.after, 'Updated')
  assert.equal(context(root, plan.operation).parentOperation, first.operation)
  const promotion = await d.propose(existing, frame.id, revised)
  assert.equal((await promotion.apply()).status, 'verified')
  assert.equal((await refresh(root, second.operation, runtime)).status, 'verified')
  assert.equal(d.stats.pages, 1)
  assert.equal(d.permits(), 4)
  assert.equal(view(), before)
  assert.equal(JSON.stringify(page.children.slice(0,2)), original)
  assert.equal(inspect(root, first.operation).status, 'verified')
})

test('an interrupted append recovers by operation marker without replaying or replacing the original draft', async t => {
  const d = await draft(t)
  const op = await extend(d, d.page)
  let lost = false
  d.hooks.fetch = (url, opts) => {
    if (!lost && url.endsWith('/complete') && JSON.parse(opts.body).result?.frameIds) {
      lost = true
      throw Error('lost reply')
    }
  }
  await assert.rejects(op.run())
  assert.ok(lost)
  assert.equal((await reconcileOperation(d.root, op.operation, d.runtime)).status, 'verified')
  assert.equal((await d.inspect()).status, 'verified')
  await assert.rejects(op.run())
  assert.equal(d.permits(), 1)
  assert.equal(d.page.children.length, 4)
  assert.equal(d.stats.pages, 1)
})

test('one shared page supports consecutive in-place design changes from refreshed evidence', async t => {
  const d = await draft(t, { marker:'RECTANGLE' })
  const { root, runtime, page } = d
  const original = JSON.stringify(page.children)
  const first = await (await extend(d, page)).run()
  const frame = page.children[2]
  const [label, mark] = frame.children
  const change = (n, property, value) => ({ frame:frame.id, node:n.id, property, value })
  const edits = [change(label,'fontSize',3), change(mark,'fill','#00FF80'), change(mark,'height',0.75),
    change(mark,'cornerRadius',0.25), change(mark,'strokeWeight',0.5)]
  const revise = async (baseline, values) => {
    const { plan,digest } = previewRevision(root, { from:first.operation, baseline, ...values })
    const operation = plan.operation
    const result = await applyRevision(root, operation, () => ({operation,approve:digest}), runtime)
    assert.equal(result.status,'verified')
    assert.equal(inspect(root, operation).status,'verified')
    return context(root, operation)
  }
  const revised = await revise(basename(first.directory), { edits })
  assert.equal(revised.parentOperation, first.operation)
  assert.deepEqual(structuredClone(mark.fills),[{type:'SOLID',color:{r:0,g:1,b:Math.fround(128/255)},opacity:0.7}])
  assert.equal(label.fontSize,3)
  assert.equal(mark.height,0.75)
  assert.equal(mark.strokeWeight,0.5)
  assert.equal(mark.cornerRadius,0.25)
  const current = await refresh(root,revised.parentOperation,runtime)
  await revise(basename(current.directory), change(mark,'name','Rule'))
  assert.equal(mark.name,'Rule')
  assert.equal(JSON.stringify(page.children.slice(0,2)),original)
  assert.equal(d.stats.pages,1)
  assert.equal(d.permits(),3)
})

test('a selected frame-only reference page can receive a copy of a batch on another page', async t => {
  const d = await draft(t)
  d.figma.currentPage = d.approved
  const old = JSON.stringify(d.previous)
  const batch = await (await extend(d, d.page,{ sources:d.previous.id })).run()
  const promotion = await d.propose({ destination:d.approved.id },batch.frames[0].id,batch)
  assert.equal((await promotion.apply()).status,'verified')
  assert.equal((await promotion.recover()).status,'verified')
  assert.equal((await refresh(d.root,batch.operation,d.runtime)).status,'verified')
  assert.equal(JSON.stringify(d.previous),old)
  assert.equal(d.approved.children.length,2)
  d.approved.children[1].name = 'Unverified change'
  await assert.rejects(refresh(d.root, batch.operation, d.runtime), /index-changed/)
  assert.equal(d.permits(),2)
})

test('an append never silently changes destination, expands its scope or hides a changed sibling', async t => {
  const d = await draft(t)
  for (const options of [{page:'Fallback'}, {blank:true}, {destination:'9:777'}, {destination:'Draft 01'}]) {
    await assert.rejects(extend(d,d.page,options), /invalid-destination/)
  }
  const op = await extend(d,d.page)
  d.hooks.observer = () => { d.cover.children[0].characters = 'Edited elsewhere' }
  await assert.rejects(op.run(),/created-unverified/)
  assert.equal(inspect(d.root,op.operation).interruption.reason, 'destination-changed')
  await assert.rejects(op.run())
  assert.equal(d.stats.pages,1)
  assert.equal(d.permits(),1)
  assert.equal(d.cover.children[0].characters,'Edited elsewhere')
})

const boundDoc = 'a'.repeat(64)
const more = async (d, options) => (await extend(d, d.page, options)).run()
async function promoteBatch(d, batch, destination) {
  const op = await d.propose(destination, batch.frames[0].id, batch)
  assert.equal((await op.apply()).status, 'verified')
  return op
}

for (const change of ['unchanged','rounding','name','pixels','missing image','reused ID']) {
  test('append protects the original trees, IDs and independent pixels across ' + change, async t => {
    const d = await draft(t, { documentHash:boundDoc, marker:'RECTANGLE' })
    const op = await extend(d,d.page)
    const shape = d.cover.children[1]
    d.hooks.observer = () => {
      if (change === 'unchanged') return
      shape.inkOffset = oneStep
      if (change === 'name') shape.name = 'new name'
      if (change === 'pixels') d.cover.exportAsync = () => d.chart.exportAsync()
      if (change === 'missing image') d.cover.exportAsync = () => { throw Error('unavailable') }
      if (change === 'reused ID') shape.id = d.chart.children[1].id
    }
    if (change === 'rounding' || change === 'unchanged') {
      assert.equal((await op.run()).status,'verified')
      assert.equal((await reconcileOperation(d.root,op.operation,d.runtime)).status,'verified')
    } else {
      await assert.rejects(op.run(), /created-unverified/)
      assert.equal(inspect(d.root,op.operation).status,'created-unverified')
      await assert.rejects(op.run())
    }
    assert.equal(d.permits(),1)
  })
}

test('two independent owners can extend a verified shared destination by ID in one file', async t => {
  const d = await draft(t, { documentHash:boundDoc })
  const b = await more(d), c = await more(d)
  await promoteBatch(d,d.review,fresh)
  const page = d.figma.root.children.at(-1)
  const first = page.children[0]
  const target = { destination:page.id }
  const live = await refresh(d.root,b.operation,d.runtime)
  const old = first.children[0].characters
  first.children[0].characters = 'Unexpected'
  await assert.rejects(d.propose(target, live.frames[0].id, live), /prior-entries-changed|index-changed/)
  first.children[0].characters = old
  assert.equal(d.permits(),3)
  await promoteBatch(d,live,target)
  await promoteBatch(d,await refresh(d.root,c.operation,d.runtime),target)
  assert.equal(page.children.length,3)
  assert.equal(d.permits(),5)
})

test('matching titles and IDs cannot import an approval from another file', async t => {
  const d = await draft(t,{ documentHash:boundDoc })
  d.documentHash = 'b'.repeat(64)
  const b = await more(d)
  await promoteBatch(d,d.review,fresh)
  const page = d.figma.root.children.at(-1)
  await assert.rejects(d.propose({destination:page.id}, b.frames[0].id,b),/invalid-destination/)
  assert.equal(d.permits(),2)
})

for (const destination of [existing,fresh]) {
  test('an earlier batch can be promoted before editing its sibling on ' + (destination.newPage ?? destination.destination), async t => {
    const d = await draft(t,{ documentHash:boundDoc })
    const b = await more(d), c = await more(d)
    await promoteBatch(d,b,destination)
    const frame = d.page.children.find(n => n.id === c.frames[0].id)
    const {plan,digest} = previewRevision(d.root,{from:c.operation,baseline:basename(c.directory),
      frame:frame.id,node:frame.children[0].id,property:'characters',value:'updated'})
    const result = await applyRevision(d.root,plan.operation,()=>({operation:plan.operation,approve:digest}),d.runtime)
    assert.equal(result.status,'verified')
    assert.equal(d.permits(),4)
  })
}

test('a copied completion marker cannot establish the ownership of another appended batch', async t => {
  const d = await draft(t,{ documentHash:boundDoc })
  const b = await more(d), c = await more(d)
  await promoteBatch(d,b,fresh)
  const key = 'creative-figma-completed-'
  d.page.setPluginData(key + b.operation,d.page.getPluginData(key + c.operation))
  await assert.rejects(refresh(d.root,c.operation,d.runtime),/index-changed/)
  assert.equal(d.permits(),3)
})

test('verified promotion history extends a pinned reference in exact order across batches', async t => {
  const d = await draft(t,{ documentHash:boundDoc })
  d.figma.currentPage = d.approved
  const options = {sources:d.previous.id}
  const b = await more(d,options)
  const pending = await extend(d,d.page,options)
  assert.ok(appendDependencies(d.root,pending.plan).includes(d.previous.id))
  assert.throws(() => appendDependencies(d.root,{...pending.plan,referenceHash:'0'.repeat(64)}))
  assert.throws(() => appendDependencies(d.root,{...pending.plan,appendTo:'55:1'}))
  const c = await pending.run()
  const op = await promoteBatch(d,b,existing)
  await promoteBatch(d,await refresh(d.root,c.operation,d.runtime),existing)
  assert.equal(d.approved.children.length,3)
  const children = d.approved.children
  ;[children[1],children[2]] = [children[2],children[1]]
  await assert.rejects(refresh(d.root,c.operation,d.runtime),/index-changed/)
  ;[children[1],children[2]] = [children[2],children[1]]
  appendFileSync(join(op.dir,'verified.json'),'broken')
  await assert.rejects(refresh(d.root,c.operation,d.runtime),/index-changed/)
  assert.equal(d.permits(),4)
})

test('a confirmed visual hold permits a disjoint append and still protects the disputed pages and input', async t => {
  const d = await draft(t,{ documentHash:boundDoc })
  const unrelated = d.figma.currentPage
  metadata(unrelated)
  unrelated.appendChild = appendChild
  const op = await d.propose(existing)
  d.hooks.observer = () => { d.clones[0].exportAsync = unrelated.children[0].exportAsync }
  await assert.rejects(op.apply(), /promoted-unverified/)
  d.hooks.observer = undefined
  assert.equal(inspect(d.root, op.id).restriction,'affected-designs')
  for (const [page, options] of [[d.page,{}],[d.approved,{}],[unrelated,{sources:d.cover.id}]]) {
    const pending = await extend(d,page,options)
    await assert.rejects(pending.run(),/write-unresolved/)
    assert.equal(d.permits(),1)
  }
  const next = await extend(d,unrelated,{ sources:unrelated.children[0].id })
  assert.equal((await next.run()).status,'verified')
  assert.equal(inspect(d.root, op.id).restriction,'affected-designs')
  assert.equal(d.clones.length,1)
  assert.equal(d.permits(),2)
})

async function editBatch(d, review, value = 'revised') {
  const frame = d.page.children.find(n => n.id === review.frames[0].id)
  const { plan, digest } = previewRevision(d.root, { from:review.operation, baseline:basename(review.directory),
    frame:frame.id, node:frame.children[0].id, property:'characters', value })
  const result = await applyRevision(d.root, plan.operation,
    () => ({ operation:plan.operation, approve:digest }), d.runtime)
  assert.equal(result.status,'verified')
  return result
}

async function checkAgain(d, operation, expected = 'verified') {
  const n = d.permits()
  const result = await reconcileOperation(d.root,operation,d.runtime)
  assert.equal(d.permits(),n)
  assert.equal(result.status,expected,result.reason)
  return result
}

for (const view of ['source','draft','destination','navigate away','navigate to']) {
  test('promotion of a source-free append preserves the current view on ' + view, async t => {
    const d = await draft(t,{ documentHash:boundDoc })
    const home = d.figma.currentPage
    if (view === 'draft') d.figma.currentPage = d.page
    if (view === 'destination' || view === 'navigate away') d.figma.currentPage = d.approved
    const batch = await more(d)
    if (view === 'navigate away') d.figma.currentPage = home
    if (view === 'navigate to') d.figma.currentPage = d.approved
    const selected = d.figma.currentPage
    const promotion = await promoteBatch(d,batch,existing)
    await checkAgain(d,promotion.id)
    assert.equal(d.figma.currentPage,selected)
    assert.equal(d.permits(),2)
  })
}

for (const first of ['revise','promote','destination']) {
  test('later verified appends preserve a historical ' + first + ' without blocking the next edit', async t => {
    const d = await draft(t,{ documentHash:boundDoc })
    const id = first === 'revise' ? (await editBatch(d,d.review)).operation : (await promoteBatch(d,d.review,fresh)).id
    const page = first === 'destination' ? d.figma.root.children.at(-1) : d.page
    const a = await (await extend(d,page)).run()
    const b = await (await extend(d,page)).run()
    const report = await checkAgain(d,id)
    assert.deepEqual(report.verifiedHistory.map(s => s.operation),[a.operation,b.operation])
    const evidence = JSON.parse(readFileSync(join(report.directory,'history.json')))
    assert.deepEqual(evidence.steps,report.verifiedHistory)
    assert.equal(journalStatus(d.root).attention.length,0)
    const before = d.permits()
    const next = await editBatch(d,await refresh(d.root,d.review.operation,d.runtime),'again')
    assert.equal(d.permits(),before+1)
    if (first === 'revise') assert.equal((await checkAgain(d,id,'superseded')).supersededBy,next.operation)
    await checkAgain(d,next.operation)
    appendFileSync(join(report.directory,'history.json'),' ')
    assert.equal(inspect(d.root,id).status,'damaged')
  })
}

test('a later revision to a separate verified batch can explain only that batch', async t => {
  const d = await draft(t,{ documentHash:boundDoc })
  const other = await more(d)
  const first = await editBatch(d,d.review)
  const second = await editBatch(d,other,'different')
  const proof = await checkAgain(d,first.operation)
  assert.deepEqual(proof.verifiedHistory.map(s => s.operation),[second.operation])
  d.page.children.at(-1).name = 'unexpected'
  await checkAgain(d,first.operation,'revised-unverified')
  assert.equal(inspect(d.root,first.operation).outcomes.restriction,'document')
})

for (const change of ['marker','order','layer','receipt','unbound','removed batch']) {
  test('history requires continuous authenticated evidence for ' + change, async t => {
    const d = await draft(t,{ documentHash:change === 'unbound' ? undefined : boundDoc })
    const a = await editBatch(d,d.review)
    const b = await more(d)
    const key = 'creative-figma-completed-' + b.operation
    const stamp = d.page.getPluginData(key)
    if (change === 'marker') d.page.setPluginData(key,'')
    if (change === 'removed batch') d.page.children.splice(-2)
    if (change === 'order') d.page.children.push(...d.page.children.splice(-2).reverse())
    if (change === 'layer') d.page.children.at(-1).name = 'unverified'
    if (change === 'receipt') appendFileSync(join(b.directory,'layers.json'),' ')
    await checkAgain(d,a.operation,'revised-unverified')
    assert.equal(inspect(d.root,a.operation).outcomes.restriction,'document')
    if (change === 'marker') {
      const follow = await extend(d,d.approved)
      const count = d.permits()
      const attempt = () => runReadyWrite(d.root,{ operation:follow.operation, recipe:d.input.recipe },
        d.runtime,() => { throw Error('reached-approval') })
      await assert.rejects(attempt(),/write-unresolved/)
      d.page.setPluginData(key,stamp)
      await checkAgain(d,a.operation)
      assert.equal(inspect(d.root,a.operation).outcomes.restriction,'none')
      await assert.rejects(attempt(),/reached-approval/)
      assert.equal(d.permits(),count)
    }
  })
}

for (const change of ['rounding','name','pixels','missing export','pin']) {
  test('reference remeasurement needs the pinned native export and unchanged editable data for ' + change, async t => {
    const d = await draft(t,{ documentHash:boundDoc, marker:'RECTANGLE' })
    const batch = await more(d,{ sources:d.cover.id })
    const node = d.cover.children[1]
    node.inkOffset = oneStep
    if (change === 'name') node.name = 'changed'
    if (change === 'pixels') d.cover.exportAsync = () => d.chart.exportAsync()
    if (change === 'missing export') d.cover.exportAsync = () => { throw Error('unavailable') }
    if (change === 'pin') {
      appendFileSync(join(d.root,'operations',batch.operation,'reference-ink.json'),' ')
      assert.equal(inspect(d.root,batch.operation).status,'damaged')
      return
    }
    if (change !== 'rounding') {
      await checkAgain(d,batch.operation,'created-unverified')
      return
    }
    const report = await checkAgain(d,batch.operation)
    assert.deepEqual(report.roundedReferenceInk,[node.id])
    const edit = await editBatch(d,batch)
    await checkAgain(d,edit.operation)
    assert.equal(d.permits(),2)
    appendFileSync(join(report.directory,'reference-changes.json'),' ')
    assert.equal(inspect(d.root,batch.operation).status,'damaged')
  })
}

test('a verified addition between two promotions connects only their recorded destination prefixes', async t => {
  const d = await draft(t,{ documentHash:boundDoc })
  const first = await promoteBatch(d,d.review,existing)
  await (await extend(d,d.approved)).run()
  const second = await promoteBatch(d,await refresh(d.root,d.review.operation,d.runtime),existing)
  assert.equal((await checkAgain(d,first.id,'superseded')).supersededBy,second.id)
  await checkAgain(d,second.id)
  assert.equal(d.permits(),3)
})

test('streaming a populated page retains every guard and a complete observation without repeating a permit', async t => {
  const d = await draft(t)
  for (let i=0; i<15; i++) {
    const entry = d.cover.clone()
    d.approved.appendChild(entry)
    entry.x = 100 * d.approved.children.length
  }
  const ids = d.approved.children.map(n=>n.id)
  const op = await d.propose(existing)
  assert.deepEqual(op.plan.destination.order,ids)
  assert.equal(d.permits(),0)
  const report = await op.apply()
  assert.equal(report.status,'verified')
  assert.equal(report.previousEntries,ids.length)
  assert.deepEqual(d.approved.children.slice(0,-1).map(n=>n.id),ids)
  assert.equal(d.driver.endpoints.filter(p=>p==='/entry').length,ids.length*4+1)
  assert.equal(d.permits(),1)
  assert.equal((await op.recover()).status,'verified')
  assert.equal(d.permits(),1)
  assert.equal(inspect(d.root,op.id).status,'verified')
})

async function failedAppend(t, otherPage = false) {
  const documentHash = digest('appendTest')
  const d = await draft(t, { documentHash })
  const { root, figma, runtime } = d
  const page = otherPage ? d.page : figma.currentPage
  metadata(page)
  page.appendChild = appendChild
  const op = await extend(d, page)
  const { record:original, data } = verifiedRead(root, op.plan.index, ['index'])
  const before = page.children.length
  const create = figma.createText
  figma.createText = () => { throw Error('interrupted') }
  await assert.rejects(op.run())
  figma.createText = create
  assert.equal(page.children.length, before + 1)
  const failure = inspect(root, op.operation)
  assert.equal(failure.reason, 'plugin-task-failed')
  assert.equal(failure.stage, 'run-recipe')
  const read = await reconcileOperation(root, op.operation, runtime)
  assert.equal(read.reason, 'draft-checkpoint-missing')
  assert.equal(read.appendPageId, page.id)
  assert.equal(read.restriction, 'document')
  assert.equal(inspect(root, op.operation).outcomes.restriction, 'document')
  const children = page.children.map(({id, type, name}) => ({id, type, name}))
  const capture = (data, extras = {}) => record(paths(root), { ...original, id:randomUUID(), session:randomUUID(),
    observedAt:new Date(Date.parse(read.at) + (data.kind === 'index' ? 2 : 1)).toISOString(),
    request:data.kind === 'index' ? {kind:'index'} : {kind:'children',target:page.id}, ...extras }, {data})
  const listing = (nodes = children, fields) => capture({kind:'children',target:page.id,children:nodes}, fields)
  const newIndex = () => capture(otherPage ? data : {...data, children}).id
  const recipe = join(root, 'unrelated.mjs')
  writeFileSync(recipe, readFileSync(d.input.recipe,'utf8').replace("'One', 'Two'", "'Three', 'Four'"))
  const proposal = (index, fields) => preview(root, { index, title:op.plan.title, page:'Separate page',
    independentPage:true, blank:true, recipe, ...fields })
  return { ...d, op, listing, newIndex, children, before, proposal, recipe, original }
}

test('a runtime failure during wait-for-result protects its page while a different existing page verifies', async t => {
  const d = await failedAppend(t)
  const { root, op, approved, runtime, recipe } = d
  // Reproduce the host's diagnostic with the same simulated partial write.
  const file = join(root, 'operations', op.operation, 'interruption.json')
  const original = JSON.parse(readFileSync(file))
  const incident = JSON.stringify({...original, reason:'recipe-runtime-failed', stage:'wait-for-result'})
  writeFileSync(file, incident)
  const inspectFailure = () => inspect(root, op.operation)
  assert.equal(inspectFailure().outcomes.restriction, 'document')
  assert.equal(inspectFailure().appendPageId, op.plan.appendTo)
  assert.throws(() => checkDesktopWrites(root, op.plan), error =>
    error.message === 'write-unresolved' && error.blocker.operation === op.operation &&
    error.blocker.restriction === 'document' && error.blocker.appendPageId === op.plan.appendTo)
  d.listing()
  const row = inspectFailure()
  assert.equal(row.outcomes.restriction, 'affected-designs')
  assert.equal(row.heldAppend.pageId, op.plan.appendTo)
  const before = JSON.stringify(d.figma.currentPage.children)
  const index = d.newIndex()
  const prepare = fields => preview(root, { title:op.plan.title, appendTo:approved.id, recipe,
    blank:true, index, options:d.input.options, ...fields })
  const {plan, digest} = prepare()
  const deny = target => assert.throws(() => checkDesktopWrites(root, target), /write-unresolved/)
  deny(op.plan)
  deny(prepare({index:op.plan.index}).plan)
  const conflict = prepare({appendTo:op.plan.appendTo}).plan
  assert.throws(() => checkDesktopWrites(root, conflict), error =>
    error.message === 'write-unresolved' && error.blocker.operation === op.operation &&
    error.blocker.restriction === 'affected-designs' && error.blocker.heldAppend.pageId === op.plan.appendTo)
  assert.equal(inspect(root, conflict.operation).status, 'prepared')
  deny(prepare({recipe:d.input.recipe}).plan)
  deny({...plan, options:{changed:true}})
  assert.equal(d.permits(), 1)
  const {operation} = plan
  const result = await runReadyWrite(root, {operation,recipe}, runtime, () => ({operation,approve:digest}))
  assert.equal(result.status, 'verified')
  assert.equal(result.pageId, approved.id)
  assert.equal(d.permits(), 2)
  assert.equal(JSON.stringify(d.figma.currentPage.children), before)
  assert.equal(readFileSync(file, 'utf8'), incident)
  assert.equal(inspectFailure().acknowledged, false)
  assert.equal(inspectFailure().status, 'write-unresolved')
  assert.deepEqual(inspectFailure().heldAppend, row.heldAppend)
  deny(op.plan)
})

async function separateDraft(t, newPage = false) {
  const d = await failedAppend(t)
  const { root, runtime, recipe, approved, op } = d
  d.listing()
  const held = inspect(root, op.operation).heldAppend
  const original = JSON.stringify(d.figma.currentPage)
  const submit = ({ plan, digest }) => runReadyWrite(root, { operation:plan.operation,
    ...(plan.action === 'explore' && { recipe }) }, runtime, () => ({ operation:plan.operation, approve:digest }))
  const input = { index:d.newIndex(), title:op.plan.title, recipe, blank:true, options:d.input.options }
  const result = await submit(newPage ? d.proposal(input.index, { options:input.options }) :
    preview(root, { ...input, appendTo:approved.id }))
  assert.equal(result.status, 'verified')
  const page = d.figma.root.children.find(p => p.id === result.pageId)
  const frame = page.children.find(f => f.id === result.frames[0].id)
  const edit = () => previewRevision(root, { from:result.operation, baseline:basename(result.directory),
    frame:frame.id, node:frame.children[0].id, property:'characters', value:'Updated' })
  const copy = (dest, source = result) => d.propose(dest, frame.id, source)
  function unchanged(permits) {
    assert.equal(d.permits(), permits)
    assert.equal(JSON.stringify(d.figma.currentPage), original)
    const prior = inspect(root, op.operation)
    assert.equal(prior.status, 'write-unresolved')
    assert.deepEqual(prior.heldAppend, held)
    assert.throws(() => checkDesktopWrites(root, op.plan), /write-unresolved/)
  }
  return { ...d, result, edit, copy, submit, unchanged }
}

test('an isolated append permits a verified revision and promotion of another batch without replay', async t => {
  const d = await separateDraft(t)
  const changed = await d.submit(d.edit())
  assert.equal(changed.status, 'verified')
  assert.equal(changed.after, 'Updated')
  const promoted = await d.submit(await d.copy({newPage:'Delivery'}, changed))
  assert.equal(promoted.status, 'verified')
  assert.equal(promoted.copies.length, 1)
  d.unchanged(4)
})

test('an isolated append permits a direct promotion from a separate new page to a verified existing page', async t => {
  const d = await separateDraft(t, true)
  const copy = await d.copy({destination:d.approved.id})
  const promoted = await d.submit(copy)
  assert.equal(promoted.status, 'verified')
  assert.equal(promoted.destination.id, d.approved.id)
  d.unchanged(3)
})

test('reviewed follow-ups check receipts while another worker owns the bridge', async t => {
  const d = await separateDraft(t)
  const edit = d.edit()
  const copy = await d.copy({newPage:'Delivery'})
  const linked = await d.propose({newPage:'From original reference'})
  const release = stageEntry(ready(d.root), '// Another worker owns the bridge\n')
  try {
    assert.throws(() => ready(d.root), /bridge-not-idle/)
    checkDesktopWrites(d.root, edit.plan)
    checkDesktopWrites(d.root, copy.plan)
    assert.throws(() => checkDesktopWrites(d.root, linked.plan), /write-unresolved/)
    assert.throws(() => ready(d.root), /bridge-not-idle/)
    d.unchanged(2)
  } finally { release() }
})

test('an isolated append still rejects a held destination or damaged follow-up evidence before pairing', async t => {
  const d = await separateDraft(t)
  const { root, op, result } = d
  const revision = d.edit()
  const promotion = await d.copy({newPage:'Delivery'})
  const launches = d.driver.launches
  const deny = plan => assert.throws(() => checkDesktopWrites(root, plan), e =>
    e.message === 'write-unresolved' && e.blocker?.operation === op.operation)
  // A correctly hashed request is still ineligible when its destination is held.
  const path = join(promotion.dir,'plan.json')
  const plan = { ...promotion.plan, destination:{ ...promotion.plan.destination, create:false,
    id:op.plan.appendTo, name:op.plan.page } }
  const saved = readFileSync(path)
  writeFileSync(path, JSON.stringify({plan, digest:digest(JSON.stringify(plan))}))
  await assert.rejects(runReadyWrite(root, {operation:plan.operation}, d.runtime,
    () => assert.fail('asked for an unsafe copy')), /write-unresolved/)
  writeFileSync(path, saved)
  const layers = join(result.directory, 'layers.json')
  const bytes = readFileSync(layers)
  for (const {plan} of [revision, promotion]) {
    checkDesktopWrites(root, plan)
    deny({...plan, pageId:op.plan.appendTo})
    deny({...plan, reviewHash:'0'.repeat(64)})
    appendFileSync(layers, ' ')
    // Either the damaged drawing or the held append can be visited first.
    assert.throws(() => checkDesktopWrites(root, plan), e => e.message === 'write-unresolved' &&
      [op.operation, result.operation].includes(e.blocker?.operation))
    writeFileSync(layers, bytes)
    checkDesktopWrites(root, plan)
  }
  d.listing(d.children.slice(0,-1))
  deny(revision.plan)
  deny(promotion.plan)
  assert.equal(d.driver.launches, launches)
  assert.equal(d.permits(), 2)
})

test('an interactive append cannot bypass a keyed hold by supplying or omitting the launch key', async t => {
  const d = await failedAppend(t)
  const { root, runtime, input, op } = d
  const { plan } = await prepareExplore(root, { 'native-only':true, title:input.title, destination:op.plan.appendTo,
    recipe:input.recipe, options:JSON.stringify(input.options) }, runtime)
  assert.equal(plan.documentHash, undefined)
  assert.equal(plan.recipeHash, op.plan.recipeHash)
  const launches = d.driver.launches
  for (const restriction of ['document', 'affected-designs']) {
    if (restriction === 'affected-designs') d.listing()
    assert.equal(inspect(root, op.operation).outcomes.restriction, restriction)
    for (const backgroundKey of [undefined, 'appendTest']) {
      await assert.rejects(runReadyWrite(root, { operation:plan.operation, recipe:input.recipe, backgroundKey },
        runtime, () => assert.fail('approval requested')), /write-unresolved/)
      assert.equal(inspect(root, plan.operation).status, 'prepared')
    }
    assert.throws(() => checkDesktopWrites(root, plan, 'anotherFile'), /write-unresolved/)
    const independent = { ...plan, documentHash:digest('anotherFile') }
    assert.doesNotThrow(() => checkDesktopWrites(root, independent, 'anotherFile'))
    assert.equal(d.driver.launches, launches)
    assert.equal(d.permits(), 1)
  }
})

test('a missing checkpoint isolates an interrupted append and a separate page can verify normally', async t => {
  const d = await failedAppend(t)
  const { root, op, listing, before, proposal, newIndex, recipe, runtime } = d
  const receipt = listing()
  // A directory allocated before the first byte of a read has no evidence.
  mkdirSync(join(root, 'reads', randomUUID()), { mode:0o700 })
  const row = inspect(root, op.operation)
  assert.equal(row.status, 'write-unresolved')
  assert(needsAttention(row))
  assert.equal(row.outcomes.execution, 'unknown')
  assert.equal(row.outcomes.restriction, 'affected-designs')
  assert.deepEqual(row.heldAppend, {pageId:op.plan.appendTo, before, observedAdditions:1, childrenReceipt:receipt.id})
  assert.doesNotThrow(() => handoffCheck(root, op.operation))
  const again = await reconcileOperation(root, op.operation, runtime)
  assert.deepEqual(again.heldAppend, row.heldAppend)
  assert.equal(again.replayed, false)
  const index = newIndex()
  const deny = target => assert.throws(() => checkDesktopWrites(root,target), /write-unresolved/)
  const { plan, digest } = proposal(index)
  deny(op.plan)
  deny(proposal(op.plan.index).plan)
  deny(proposal(index, { recipe:d.input.recipe }).plan)
  deny({...plan, page:op.plan.page})
  deny({...plan, reference:randomUUID(), referenceId:d.children.at(-1).id})
  deny({...plan, independentPage:undefined, effect:'append-draft-frames', appendTo:d.approved.id, page:d.approved.name})
  await assert.rejects(op.run())
  assert.equal(d.permits(), 1)
  const { operation } = plan
  const result = await runReadyWrite(root, { operation, recipe }, runtime, () => ({operation,approve:digest}))
  assert.equal(result.status, 'verified')
  assert.equal(d.permits(), 2)
  assert.equal(d.figma.currentPage.children.length, before + 1)
  assert.equal(inspect(root, op.operation).status, 'write-unresolved')
  // A conflicting or damaged observation must revoke the exception even
  // if a previous call in this process allowed the same independent work.
  const conflict = listing(d.children.slice(0, before))
  deny(plan)
  const receiptPath = join(conflict.directory, 'receipt.json')
  renameSync(receiptPath, receiptPath + '.missing')
  assert.equal(inspect(root, op.operation).outcomes.restriction, 'document')
  deny(plan)
  writeFileSync(receiptPath, '{}', { mode:0o600 })
  deny(plan)
  assert.throws(() => handoffCheck(root, op.operation), /write-unresolved/)
})

test('a different file, old observation, same reader, corrupt data or reordered siblings cannot narrow a hold', async t => {
  const {root, listing, op, children, original, proposal, newIndex} = await failedAppend(t)
  const deny = () => assert.equal(inspect(root, op.operation).outcomes.restriction, 'document')
  listing(children, {documentHash:digest('other file')})
  listing(children, {observedAt:original.observedAt})
  listing(children, {session:original.session})
  deny()
  const receipt = listing()
  const plan = proposal(newIndex()).plan
  assert.doesNotThrow(() => checkDesktopWrites(root, plan))
  const file = join(receipt.directory,'data.json')
  const bytes = readFileSync(file)
  appendFileSync(file,' ')
  deny()
  assert.throws(() => checkDesktopWrites(root, plan), /write-unresolved/)
  writeFileSync(file,bytes)
  listing([...children].reverse())
  deny()
})

test('a held append off the current page needs no navigation and cannot tolerate a conflicting recheck', async t => {
  const {root, figma, op, listing, newIndex, proposal, runtime} = await failedAppend(t, true)
  const selected = figma.currentPage.id
  assert.notEqual(selected, op.plan.appendTo)
  listing()
  const {plan} = proposal(newIndex())
  assert.doesNotThrow(() => checkDesktopWrites(root, plan))
  const page = figma.root.children.find(p => p.id === op.plan.appendTo)
  page.name += ' renamed'
  const recheck = await reconcileOperation(root, op.operation, runtime)
  assert.equal(recheck.reason, 'wrong-draft')
  assert.equal(inspect(root, op.operation).outcomes.restriction, 'document')
  assert.throws(() => checkDesktopWrites(root, plan), /write-unresolved/)
  assert.equal(figma.currentPage.id, selected)
})
