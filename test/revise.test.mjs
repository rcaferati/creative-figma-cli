import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { setup, multiDraft } from './support/drawing.mjs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { context } from '../src/context.mjs'
import { focus } from '../src/focus.mjs'
import { applyRevision, previewRevision, verifyRevision } from '../src/revise.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { reconcileOperation, recheck } from '../src/recovery.mjs'
import { previewPromotion } from '../src/promote.mjs'
import { inspect } from '../src/journal.mjs'

// Model a one-pixel glyph in the otherwise blank RGBA fixture. A second
// pixel in the far corner can signal a render-only change outside the label.
function rendered(blank, spill) {
  const data = Buffer.alloc((12 * 4 + 1) * 8)
  data[2 * 49 + 1 + 2 * 4 + 3] = 255
  if (spill) data[data.length - 1] = 255
  const body = Buffer.concat([Buffer.from('IDAT'), deflateSync(data)])
  const size = Buffer.alloc(4)
  const crc = Buffer.alloc(4)
  size.writeUInt32BE(body.length - 4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([blank.subarray(0, 33), size, body, crc, blank.subarray(-12)])
}

async function draft(t, { multi = false } = {}) {
  const hooks = {}
  const ctx = await setup(t, { fetch: (...args) => hooks.fetch?.(...args) })
  const { figma, root, runtime, driver } = ctx
  const text = figma.createText
  const frame = figma.createFrame
  const fontName = { family: 'Inter', style: 'Medium' }
  const common = { locked: false, visible: true, opacity: 1, rotation: 0 }
  figma.createFrame = () => Object.assign(frame(), common, {
    layoutMode: 'NONE', absoluteBoundingBox: { x: 0, y: 0, width: 12, height: 8 }
  })
  figma.createText = () => {
    const node = Object.assign(text(), common, {
      fontName, autoRename: false, fontSize: 2, textAutoResize: 'WIDTH_AND_HEIGHT',
      textAlignHorizontal: 'LEFT', x: 2, y: 2, height: 3,
      getStyledTextSegments() {
        return [{ start: 0, end: this.characters.length, characters: this.characters, fontName: this.fontName }]
      }
    })
    const bounds = () => ({ x: node.x, y: node.y, width: node.width, height: node.height })
    return Object.defineProperties(node, {
      width: { get: () => node.characters.length / 2 },
      absoluteBoundingBox: { get: bounds }, absoluteRenderBounds: { get: bounds }
    })
  }
  const review = multi ? await multiDraft(ctx) : await ctx.execute()
  const page = figma.root.children.at(-1)
  const [cover, chart] = page.children
  const target = cover.children[0]
  const input = { from: review.operation, baseline: basename(review.directory), frame: cover.id,
    node: target.id, property: 'characters', value: 'Revised' }
  const { plan, digest } = previewRevision(root, input)
  const id = plan.operation
  const dir = join(root, 'revisions', id)
  const grant = { operation: id, approve: digest }
  const writes = [], roles = [], fonts = []
  const initial = target.characters
  let characters = initial
  Object.defineProperty(target, 'characters', {
    get: () => characters,
    set(value) { writes.push(value); characters = value }
  })
  const render = cover.exportAsync
  cover.exportAsync = async options => {
    const blank = await render.call(cover, options)
    return hooks.staleRender || (characters === initial && target.opacity === 1) ? blank : rendered(blank, hooks.spill)
  }
  figma.loadFontAsync = async font => {
    fonts.push([font.family, font.style])
    hooks.font?.()
  }
  runtime.codeFromEditor = async role => {
    roles.push(role)
    if (role === 'observer') {
      const code = readFileSync(join(root, 'bridge', 'code.js'), 'utf8')
      assert.doesNotMatch(code, /post\('authorize'|Revised|node\.characters = edit|node\.opacity = edit/)
      hooks.observer?.()
    }
    return driver.code
  }
  const prior = driver.endpoints.length
  return { ...ctx, page, cover, chart, target, input, id, dir, grant, hooks, writes, roles, fonts,
    permits: () => driver.endpoints.slice(prior).filter(path => path === '/authorize').length,
    has: file => existsSync(join(dir, file + '.json')),
    record: file => JSON.parse(readFileSync(join(dir, file + '.json'))),
    apply: (approval = grant) => applyRevision(root, id, () => approval, runtime),
    verify: () => verifyRevision(root, id, runtime) }
}

test('a native sub-quantum opacity revision records unchanged pixels without repeating the edit', async t => {
  const d = await draft(t)
  d.hooks.staleRender = true
  const { plan, digest } = previewRevision(d.root, { ...d.input, property: 'opacity', value: .9999 })
  const { operation } = plan
  const report = await applyRevision(d.root, operation, () => ({ operation, approve: digest }), d.runtime)
  assert.equal(report.rendering, 'unchanged')
  assert.equal(inspect(d.root, operation).outcomes.rendering, 'unchanged')
  assert.equal(d.permits(), 1)
})

test('standalone revision checks the live target before asking and verifies one approved edit', async t => {
  const d = await draft(t)
  const start = d.driver.endpoints.length
  let asked = 0
  const result = await runReadyWrite(d.root, { operation: d.id }, d.runtime, async ready => {
    asked++
    assert.deepEqual(ready, { operation: d.id, action: 'revise', digest: d.grant.approve,
      verifiedAt: new Date(ready.verifiedAt).toISOString(), desktopReleased: true, writeAuthority: false })
    assert.deepEqual(d.driver.endpoints.slice(start), ['/claim', '/bind', '/preflight', '/decision'])
    assert.deepEqual(d.fonts, [['Inter', 'Medium']])
    assert.deepEqual(d.writes, [])
    assert.equal(inspect(d.root, d.id).status, 'prepared')
    assert(!existsSync(join(d.dir, 'before')))
    return d.grant
  })
  assert.equal(asked, 1)
  assert.equal(result.status, 'verified')
  assert.deepEqual(d.roles, ['writer', 'observer'])
  assert.equal(d.permits(), 1)
  assert.deepEqual(d.writes, [d.input.value])
})

test('a declined standalone revision leaves the proposal prepared with no before capture', async t => {
  const d = await draft(t)
  await assert.rejects(runReadyWrite(d.root, { operation: d.id }, d.runtime, async () => {
    throw Error('approval-declined')
  }), /approval-declined/)
  assert.equal(inspect(d.root, d.id).status, 'prepared')
  assert(!existsSync(join(d.dir, 'before')))
  assert.equal(d.permits(), 0)
  assert.deepEqual(d.writes, [])
})

test('a changed owning frame blocks a standalone revision before the approval question', async t => {
  const d = await draft(t)
  d.cover.name += ' changed'
  await assert.rejects(runReadyWrite(d.root, { operation: d.id }, d.runtime, () => assert.fail('asked')),
    /stale-target/)
  assert.equal(inspect(d.root, d.id).status, 'prepared')
  assert(!existsSync(join(d.dir, 'before')))
  assert.equal(d.permits(), 0)
  assert.deepEqual(d.writes, [])
})

test('CLI list, file and one-coordinate proposals agree and cannot mix with a single assignment', async t => {
  const d = await draft(t)
  const { from, baseline, frame, node } = d.input
  const args = ['revise', '--from', from, '--baseline', baseline]
  const cli = fileURLToPath(new URL('../bin/creative-figma', import.meta.url))
  const run = (...extra) => JSON.parse(execFileSync(process.execPath, [cli, ...args, ...extra], {
    env: { ...process.env, CREATIVE_FIGMA_HOME: d.root }, stdio: 'pipe', encoding: 'utf8'
  }))
  const file = join(d.root, 'ordered.json')
  const json = JSON.stringify([{ frame, node, property: 'y', value: 5 }])
  writeFileSync(file, json)
  const { plan } = run('--edits', json)
  const coords = ['--frame', frame, '--node', node, '--property', 'y', '--value', '5']
  assert.equal(plan.edit[0].before, 2)
  assert.equal(plan.edit[0].value, 5)
  assert.deepEqual(run(...coords).plan.edit, plan.edit)
  assert.deepEqual(run('--edits-file', file).plan.edit, plan.edit)
  const target = focus(d.root, { operation: from, node }).target
  assert.deepEqual(target.layout.editable, ['x','y','name','fontSize'])
  for (const flags of [['--edits', json, ...coords], ['--edits', json, '--edits-file', file],
    ['--edits', json, '--edits', json], ['--edits', '['], ['--edits', '[]'], ['--edits', 'null']]) {
    assert.throws(() => run(...flags), e => ['unexpected-options','invalid-edits'].includes(JSON.parse(e.stderr).error))
  }
  writeFileSync(file, ' '.repeat(49153))
  assert.throws(() => run('--edits-file', file), e => JSON.parse(e.stderr).error === 'invalid-edits')
  assert.equal(d.permits(), 0)
})

test('coordinated preflight rejects a changed sibling or export before issuing any permit', async t => {
  const d = await draft(t)
  const { from, baseline, frame, node } = d.input
  const input = { from, baseline, edits: [{ frame, node, property: 'y', value: 5 }] }
  const original = d.chart.name, png = d.cover.exportAsync
  for (const kind of ['sibling','render']) {
    const { plan, digest } = previewRevision(d.root, input)
    const operation = plan.operation
    if (kind === 'sibling') d.chart.name += ' drift'
    else d.cover.exportAsync = async opts => rendered(await png(opts), true)
    await assert.rejects(applyRevision(d.root, operation, () => ({ operation, approve: digest }), d.runtime), /stale-target/)
    const row = inspect(d.root, operation)
    assert.equal(row.issued, false)
    assert.equal(row.status, 'prepared')
    assert.equal(d.target.y, 2)
    d.chart.name = original
  }
})

test('verified context lists eligible properties, then offers a revised frame for promotion only', async t => {
  const d = await draft(t)
  const first = context(d.root, d.input.from)
  const target = first.frames.find(f => f.id === d.input.frame).editable.find(n => n.id === d.input.node)
  assert.deepEqual(target.properties, ['characters', 'opacity'])
  assert.equal(first.baseline, d.input.baseline)
  const original = focus(d.root, { operation: d.input.from, node: d.input.node })
  assert.deepEqual(original.target.editable, target.properties)
  assert.deepEqual(original.target.blocked, {})
  const result = await d.apply()
  const summary = focus(d.root, { operation: d.id })
  assert.deepEqual(summary.change, { parentOperation: d.input.from, frame: d.input.frame,
    node: d.input.node, property: 'characters' })
  const other = focus(d.root, { operation: d.id, frame: d.chart.id })
  assert.deepEqual(other.change, summary.change)
  assert.doesNotMatch(JSON.stringify(other), /Hello One|Revised/)
  const changed = focus(d.root, { operation: d.id, changed: true })
  assert.equal(changed.baseline, basename(result.directory))
  assert.deepEqual(changed.change, { parentOperation: d.input.from, frame: d.input.frame, node: d.input.node,
    property: 'characters', before: original.target.characters, after: d.input.value })
  assert.equal(changed.target.characters, d.input.value)
  assert.deepEqual(changed.target.editable, [])
  assert.equal(changed.target.blocked.characters, 'fresh-review-required')
  assert.throws(() => focus(d.root, { operation: d.id, node: d.input.node, changed: true }), /conflicting-focus/)
  const after = context(d.root, d.id)
  assert.equal(after.baseline, basename(result.directory))
  assert.ok(after.frames.some(f => f.id === d.input.frame))
  assert.ok(after.frames.every(f => f.editable.length === 0))
  assert.equal(after.parentOperation, d.input.from)
  assert.equal(after.refresh, 'creative-figma review --operation ' + d.input.from)
  assert.ok(after.next.includes('revise --from ' + d.input.from))
  assert.ok(after.next.includes('promote --from ' + d.id))
})

test('a cross-page revision checks both references again after a changed viewport', async t => {
  const d = await draft(t, { multi: true })
  const pins = d.record('plan').plan.sources
  assert.deepEqual(pins.map(pin => pin.target), ['1:2', '2:2'])
  const result = await d.apply()
  assert.equal(result.referenceLayers, pins[0].layerCount + pins[1].layerCount)
  d.figma.viewport.center.x += 10
  const later = await recheck(d.root, d.id, d.runtime, 'revise')
  assert.equal(later.viewportChangedSinceWrite, true)
  assert.equal(inspect(d.root, d.id).status, 'verified')
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
  appendFileSync(join(later.directory, 'reference-2.png'), 'drift')
  assert.equal(inspect(d.root, d.id).status, 'damaged')
})

test('a changed secondary reference render blocks verification until a fresh read proves it', async t => {
  const d = await draft(t, { multi: true })
  const second = d.figma.root.children[1].children[0]
  const original = second.exportAsync.bind(second)
  d.hooks.observer = () => { second.exportAsync = async opts => rendered(await original(opts), false) }
  await assert.rejects(d.apply(), /revised-unverified/)
  assert.equal(d.record('interruption').reason, 'reference-render-changed')
  d.hooks.observer = () => { second.exportAsync = original }
  const observed = await reconcileOperation(d.root, d.id, d.runtime)
  assert.equal(observed.status, 'verified')
  assert.deepEqual(d.roles, ['writer', 'observer', 'observer'])
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
})

test('a drifted secondary source is refused before issuing a revision', async t => {
  const d = await draft(t, { multi: true })
  d.figma.root.children[1].children[0].children[0].characters = 'Changed'
  await assert.rejects(d.apply(), /reference-changed/)
  assert(!d.has('started') && !d.has('interruption'))
  assert.equal(d.has('issued'), false)
  assert.deepEqual(d.writes, [])
})

test('a later revision check accepts a new camera and the resulting receipt can be promoted', async t => {
  const d = await draft(t)
  const original = await d.apply()
  assert.equal(original.viewUnchanged, true)
  d.figma.viewport.center.x += 72
  const moved = structuredClone(d.figma.viewport)
  const result = await recheck(d.root, d.id, d.runtime, 'revise')
  assert.equal(result.status, 'verified')
  assert.equal(result.viewUnchanged, false)
  assert.equal(result.viewportChangedSinceWrite, true)
  assert.deepEqual(d.figma.viewport, moved)
  assert.notEqual(result.directory, original.directory)
  assert.deepEqual(JSON.parse(readFileSync(join(original.directory, 'verified.json'))), original)
  const { baseline } = context(d.root, d.id)
  assert.equal(baseline, basename(result.directory))
  const proposal = await previewPromotion(d.root, {
    from: d.id, baseline, frame: d.cover.id, newPage: 'Reviewed'
  }, d.runtime)
  assert.equal(proposal.plan.baseline, baseline)
  assert.deepEqual(d.roles, ['writer', 'observer', 'observer'])
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
})

test('new selection and zoom between tasks preserve evidence, movement during a read and changed layers still fail', async t => {
  const d = await draft(t)
  await d.apply()
  const check = () => reconcileOperation(d.root, d.id, d.runtime)
  d.figma.viewport.zoom *= 2
  const selection = d.figma.currentPage.selection
  d.figma.currentPage.selection = []
  const moved = await check()
  assert.equal(moved.status, 'verified')
  assert.equal(moved.selectionChangedSinceWrite, true)
  assert.equal(moved.viewportChangedSinceWrite, true)
  assert.equal(inspect(d.root, d.id).latestAttempt.selectionChangedSinceWrite, true)
  assert.deepEqual(d.figma.currentPage.selection, [])
  d.figma.currentPage.selection = selection
  d.hooks.observer = () => { d.figma.viewport.center.y += 20 }
  assert.equal((await check()).reason, 'context-changed')
  d.hooks.observer = null
  d.chart.children[0].name = 'External edit'
  const mismatch = await check()
  assert.equal(mismatch.status, 'revised-unverified')
  assert.notEqual(mismatch.reason, 'context-changed')
  assert.equal(context(d.root, d.id).baseline, null)
  const stale = focus(d.root, { operation: d.id, changed: true })
  assert.equal(stale.baseline, null)
  assert.equal(stale.change, undefined)
  assert.equal(stale.target, undefined)
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
})

test('repeated camera changes stay anchored to a strict revision and cannot outlive its evidence', async t => {
  const d = await draft(t)
  const original = await d.apply()
  const anchor = basename(original.directory)
  d.figma.viewport.zoom *= 2
  const first = await d.verify()
  assert.equal(first.viewportBaseline, anchor)
  d.figma.viewport.center.y -= 27
  const next = await reconcileOperation(d.root, d.id, d.runtime)
  assert.equal(next.viewportBaseline, anchor)
  assert.equal(inspect(d.root, d.id).latestAttempt.viewportChangedSinceWrite, true)
  assert.deepEqual(JSON.parse(readFileSync(join(next.directory, 'scope.json'))).view.center, d.figma.viewport.center)
  unlinkSync(join(original.directory, 'verified.json'))
  assert.equal(inspect(d.root, d.id).status, 'damaged')
  await assert.rejects(reconcileOperation(d.root, d.id, d.runtime), /invalid-journal/)
  assert.equal(d.permits(), 1)
})

for (const intact of [true, false]) test('first same-page recovery after navigation ' +
  (intact ? 'verifies the writer measurement' : 'blocks without a writer measurement'), async t => {
  const d = await draft(t)
  d.figma.currentPage = d.page
  d.page.selection = [d.target]
  d.hooks.observer = () => { d.stats.failRender = true }
  await assert.rejects(d.apply(), /revised-unverified/)
  d.hooks.observer = null
  d.stats.failRender = false
  d.figma.viewport.zoom += 0.25
  d.page.selection = [d.cover]
  if (!intact) unlinkSync(join(d.dir, 'writer-view.json'))
  const attempt = await reconcileOperation(d.root, d.id, d.runtime)
  if (intact) {
    assert.equal(attempt.status, 'verified')
    assert.equal(attempt.viewUnchanged, false)
    assert.equal(attempt.pageChangedSinceWrite, undefined)
    assert.equal(attempt.selectionChangedSinceWrite, true)
    assert.equal(attempt.viewportChangedSinceWrite, true)
    assert.match(attempt.writerViewHash, /^[a-f0-9]{64}$/)
    const row = inspect(d.root, d.id)
    assert.equal(row.status, 'verified')
    assert.equal(row.verification.selectionChangedSinceWrite, true)
    assert.equal(row.verification.viewportChangedSinceWrite, true)
    d.figma.viewport.zoom -= 0.25
    const later = await d.verify()
    assert.equal(later.viewportBaseline, basename(attempt.directory))
    assert.equal(later.selectionChangedSinceWrite, true)
    assert.equal(later.viewportChangedSinceWrite, undefined)
    assert.equal(inspect(d.root, d.id).status, 'verified')
  } else {
    assert.equal(attempt.status, 'revised-unverified')
    assert.equal(attempt.reason, 'context-changed')
    assert.equal(attempt.previouslyVerified, false)
  }
  assert.deepEqual(d.page.selection, [d.cover])
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
})

test('a revision can run from another page, then be rechecked while viewing the draft', async t => {
  const d = await draft(t)
  const [base, visible] = d.figma.root.children
  d.figma.currentPage = visible
  visible.selection = [visible.children[0]]
  const first = await d.apply()
  const saved = JSON.parse(readFileSync(join(first.directory, 'scope.json')))
  assert.equal(first.viewUnchanged, true)
  assert.equal(saved.view.page, visible.id)
  assert.equal(saved.index.pageId, base.id)
  d.figma.currentPage = d.page
  d.page.selection = [d.target]
  d.figma.viewport.center.x += 24
  const prior = JSON.stringify(d.figma)
  const observed = await d.verify()
  assert.equal(observed.viewportBaseline, basename(first.directory))
  assert.equal(observed.pageChangedSinceWrite, true)
  assert.equal(observed.viewUnchanged, false)
  assert.equal(JSON.stringify(d.figma), prior)
  base.children[1].name += '!'
  await assert.rejects(d.verify(), /index-changed/)
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
})

test('a selected layer on the active draft can be revised and independently verified in place', async t => {
  const d = await draft(t)
  d.figma.currentPage = d.page
  d.page.selection = [d.target]
  d.figma.viewport.zoom = 1.25
  const viewport = structuredClone(d.figma.viewport)
  const result = await d.apply()
  assert.equal(result.status, 'verified')
  assert.equal(result.viewUnchanged, true)
  const scope = JSON.parse(readFileSync(join(result.directory, 'scope.json')))
  assert.equal(scope.index.pageId, d.figma.root.children[0].id)
  assert.equal(scope.view.page, d.page.id)
  assert.deepEqual(scope.view.selection, [d.target.id])
  assert.equal(d.figma.currentPage, d.page)
  assert.deepEqual(d.page.selection, [d.target])
  assert.deepEqual(d.figma.viewport, viewport)
  assert.deepEqual(d.roles, ['writer', 'observer'])
  assert.equal(d.permits(), 1)
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(result.pixels.outsidePixels, 0)
})

test('a concurrent edit to the selected text after authorization is preserved without replay', async t => {
  const d = await draft(t)
  d.figma.currentPage = d.page
  d.page.selection = [d.target]
  d.hooks.fetch = url => {
    if (url.endsWith('/authorize')) d.target.characters = 'Operator'
  }
  await assert.rejects(d.apply(), /write-unresolved/)
  assert.equal(d.record('interruption').reason, 'stale-target')
  assert.equal(d.has('changed'), false)
  await assert.rejects(d.apply(), /operation-already-used/)
  assert.equal(d.permits(), 1)
  assert.deepEqual(d.writes, ['Operator'])
  assert.equal(d.figma.currentPage, d.page)
  assert.deepEqual(d.page.selection, [d.target])
})

for (const intact of [true, false]) {
  test('first revision recovery on another page ' + (intact ? 'checks writer evidence' : 'requires writer evidence'), async t => {
    const d = await draft(t)
    d.hooks.observer = () => { d.stats.failRender = true }
    await assert.rejects(d.apply(), /revised-unverified/)
    d.hooks.observer = null
    d.stats.failRender = false
    d.figma.currentPage = d.page
    d.page.selection = [d.cover]
    d.figma.viewport.zoom += 0.25
    const file = join(d.dir, 'writer-view.json')
    if (!intact) unlinkSync(file)
    const result = await reconcileOperation(d.root, d.id, d.runtime)
    if (intact) {
      assert.equal(result.status, 'verified')
      assert.equal(result.pageChangedSinceWrite, true)
      assert.equal(result.viewUnchanged, false)
      assert.match(result.writerViewHash, /^[0-9a-f]{64}$/)
      assert.equal(inspect(d.root, d.id).status, 'verified')
      d.figma.currentPage = d.figma.root.children[1]
      const next = await d.verify()
      assert.equal(next.viewportBaseline, basename(result.directory))
      assert.equal(next.pageChangedSinceWrite, true)
      unlinkSync(file)
      assert.equal(inspect(d.root, d.id).status, 'damaged')
    } else {
      assert.equal(result.status, 'revised-unverified')
      assert.equal(result.reason, 'context-changed')
    }
    assert.equal(d.permits(), 1)
    assert.deepEqual(d.writes, [d.input.value])
  })
}

test('auto-named text permits opacity only and refuses a text proposal before approval', async t => {
  const d = await draft(t)
  d.target.autoRename = true
  const review = await d.inspect()
  const info = context(d.root, d.input.from)
  assert.equal(info.baseline, basename(review.directory))
  const find = frame => info.frames.find(f => f.id === frame.id).editable[0]
  assert.deepEqual(find(d.cover).properties, ['opacity'])
  assert.deepEqual(find(d.chart).properties, ['characters', 'opacity'])
  const input = { ...d.input, baseline: info.baseline }
  assert.throws(() => previewRevision(d.root, input), /unsafe-text/)
  const { plan } = previewRevision(d.root, { ...input, property: 'opacity', value: 0.5 })
  assert.equal(plan.edit.node, d.target.id)
  assert.deepEqual(d.roles, ['observer'])
  assert.equal(d.permits(), 0)
})

test('one native assignment preserves an unrelated edit made while loading the font', async t => {
  const d = await draft(t)
  const stamp = () => d.page.getPluginData('creative-figma-operation')
  const view = () => JSON.stringify([d.figma.currentPage, d.figma.viewport])
  const before = view()
  d.hooks.font = () => { d.chart.children[0].characters = 'Operator' }
  const result = await d.apply()
  assert.equal(result.status, 'verified')
  assert.equal(result.matchedOriginalReview, false)
  assert.equal(result.acknowledged, true)
  assert.equal(result.unchangedDraftLayers, 3)
  assert.deepEqual(result.controls, [d.chart.id])
  assert.equal(result.pixels.changedPixels, 1)
  assert.equal(result.pixels.outsidePixels, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(result.directory, 'verified.json'))), result)
  assert.equal(d.target.characters, d.input.value)
  assert.equal(d.chart.children[0].characters, 'Operator')
  assert.equal(stamp(), d.input.from)
  assert.equal(view(), before)
  assert.equal(d.stats.pages, 1)
  // Both the initial verification and the recapture load the exact font.
  assert.deepEqual(d.fonts, [['Inter', 'Medium'], ['Inter', 'Medium']])
  assert.deepEqual(d.writes, [d.input.value])
  assert.deepEqual(d.roles, ['writer', 'observer'])
  assert.equal(d.permits(), 1)
  assert.ok(d.has('issued') && d.has('changed'))
  await assert.rejects(d.apply(), /operation-already-used/)
  assert.equal(d.permits(), 1)
  assert.equal(d.roles.length, 2)
})

test('opacity uses the same one-shot path without loading fonts or changing text', async t => {
  const d = await draft(t)
  const input = { ...d.input, property: 'opacity', value: 0.5 }
  for (const value of [-0.1, 1.1, Infinity, '0.5']) {
    assert.throws(() => previewRevision(d.root, { ...input, value }))
  }
  const { plan, digest } = previewRevision(d.root, input)
  const grant = { operation: plan.operation, approve: digest }
  const report = await applyRevision(d.root, plan.operation, () => grant, d.runtime)
  assert.equal(report.status, 'verified')
  assert.equal(d.target.opacity, 0.5)
  assert.deepEqual(d.writes, [])
  assert.deepEqual(d.fonts, [])
  assert.deepEqual(d.roles, ['writer', 'observer'])
  assert.equal(d.permits(), 1)
})

test('revision plan binds a specific review, frame, node and typed value before dispatch', async t => {
  const d = await draft(t)
  for (const change of [
    { frame: d.chart.id }, { node: d.chart.children[0].id }, { node: d.cover.id },
    { baseline: '../' + d.input.baseline }, { value: d.target.characters },
    { value: 123 }, { property: 'parent' }
  ]) assert.throws(() => previewRevision(d.root, { ...d.input, ...change }))
  await assert.rejects(d.apply({ ...d.grant, approve: 'wrong' }), /independent-approval-required/)
  await assert.rejects(d.apply({ ...d.grant, operation: d.input.from }), /independent-approval-required/)
  assert.equal(d.has('started'), false)
  assert.deepEqual(d.roles, ['writer', 'writer'])
  assert.equal(d.permits(), 0)
  assert.deepEqual(d.writes, [])
})

for (const [reason, drift] of [
  ['locked text', d => { d.target.locked = true }],
  ['locked frame', d => { d.cover.locked = true }],
  ['wrong ownership', d => { d.page.setPluginData('creative-figma-operation', 'foreign') }],
  ['automatic renaming', d => { d.target.autoRename = true }],
  ['changed font after loading', d => {
    d.hooks.font = () => { d.target.fontName = { family: 'Inter', style: 'Bold' } }
  }]
]) {
  test('refuse ' + reason + ' before issuing the revision', async t => {
    const d = await draft(t)
    drift(d)
    await assert.rejects(d.apply())
    assert(!d.has('started') && !d.has('interruption'))
    assert.equal(d.has('issued'), false)
    assert.deepEqual(d.writes, [])
    if (d.hooks.font) assert.equal(d.fonts.length, 1)
  })
}

test('a dependency race at authorization blocks the setter even after the permit is sent', async t => {
  const d = await draft(t)
  d.hooks.fetch = url => {
    if (url.endsWith('/authorize')) d.target.x++
  }
  await assert.rejects(d.apply(), /write-unresolved/)
  assert.ok(d.has('issued'))
  assert.equal(d.has('changed'), false)
  assert.deepEqual(d.writes, [])
  await assert.rejects(d.apply(), /operation-already-used/)
  assert.equal(d.permits(), 1)
})

test('a failed export after confirmation permits a fresh observer, never another writer', async t => {
  const d = await draft(t)
  d.hooks.observer = () => { d.stats.failRender = true }
  await assert.rejects(d.apply(), /revised-unverified/)
  assert.ok(d.has('changed'))
  assert.equal(d.record('interruption').status, 'revised-unverified')
  await assert.rejects(d.apply(), /operation-already-used/)
  d.hooks.observer = () => { d.stats.failRender = false }
  assert.equal((await d.verify()).status, 'verified')
  assert.deepEqual(d.roles, ['writer', 'observer', 'observer'])
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
})

test('a changed local before image invalidates recovery without authorizing another edit', async t => {
  const d = await draft(t)
  d.hooks.observer = () => { d.stats.failRender = true }
  await assert.rejects(d.apply(), /revised-unverified/)
  d.hooks.observer = () => { d.stats.failRender = false }
  appendFileSync(join(d.dir, 'before', 'frame-1.png'), 'tampered')
  await assert.rejects(d.verify(), /before-evidence-changed/)
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
})

test('a lost confirmation cannot silently replay the assignment', async t => {
  const d = await draft(t)
  d.hooks.fetch = (url, opts, driver) => {
    if (url.endsWith('/complete')) {
      driver.takeover()
      throw Error('lost confirmation')
    }
  }
  await assert.rejects(d.apply(), /write-unresolved/)
  assert.equal(d.has('changed'), false)
  assert.equal(d.record('interruption').status, 'write-unresolved')
  await assert.rejects(d.apply(), /operation-already-used/)
  assert.deepEqual(d.writes, [d.input.value])
  assert.deepEqual(d.roles, ['writer'])
  assert.equal(d.permits(), 1)
  d.hooks.fetch = undefined
  const observed = await reconcileOperation(d.root, d.id, d.runtime)
  assert.equal(observed.status, 'verified')
  assert.equal(inspect(d.root, d.id).latestAttempt.status, 'verified')
  assert.equal(inspect(d.root, d.id).status, 'verified')
  assert.equal(observed.acknowledged, false)
  assert.equal(d.has('changed'), false)
  assert.equal(d.record('interruption').status, 'write-unresolved')
  assert.deepEqual(d.roles, ['writer', 'observer'])
  assert.deepEqual(d.writes, [d.input.value])
  assert.equal(d.permits(), 1)
})

for (const [reason, expected, drift] of [
  ['another layer', 'unexpected-layer-change', d => { d.chart.children[0].name = 'External edit' }],
  ['a second property of the target', 'unexpected-layer-change', d => { d.target.opacity = 0.75 }],
  ['the viewport during observer pairing', 'context-changed', d => { d.figma.viewport.zoom += 0.5 }],
  ['the selection during observer pairing', 'context-changed', d => { d.figma.currentPage.selection = [] }],
  ['the text with a stale, unchanged image', 'no-visible-change', d => { d.hooks.staleRender = true }],
  ['a shared component outside both posters', 'scope-changed', d => { d.page.children.at(-1).name = 'New' }],
  ['a control pixel only', 'control-render-changed', d => {
    const render = d.chart.exportAsync.bind(d.chart)
    d.chart.exportAsync = async opts => rendered(await render(opts), false)
  }],
  ['a pixel outside the text with no metadata drift', 'unexpected-pixel-change', d => { d.hooks.spill = true }]
]) {
  test('independent verification catches a change to ' + reason, async t => {
    const d = await draft(t)
    d.page.children.push({ id: '3:99', type: 'COMPONENT', name: 'Shared', parent: d.page, children: [] })
    d.hooks.observer = () => drift(d)
    await assert.rejects(d.apply(), /revised-unverified/)
    assert.equal(d.record('interruption').status, 'revised-unverified')
    assert.equal(d.record('interruption').reason, expected)
    assert.deepEqual(d.writes, [d.input.value])
    assert.equal(d.permits(), 1)
  })
}
