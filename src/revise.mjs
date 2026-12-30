import { randomUUID } from 'node:crypto'
import { browserObservation } from './browser-proof.mjs'
import { existsSync, mkdirSync } from 'node:fs'
import { readPrivate } from './private-platform.mjs'
import { basename, join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { checkScope } from './evidence-limits.mjs'
import { check } from './commands.mjs'
import { checkBinding, readiness } from './browser-home.mjs'
import { digest, privateDir, ready } from './local.mjs'
import { loadPlan, once, read, sourceSummary, stamp, uuid } from './plan.mjs'
import { derivationSummary } from './derive-proof.mjs'
import { derivationReview } from './derivation-history.mjs'
import { resolveReturned } from './non-execution.mjs'
import { dispatch } from './one-shot.mjs'
import { inspect, viewportBaseline, prepareHistory, observedHistory } from './journal.mjs'
import { creation } from './drafts.mjs'
import { checkPrepared, writeAttempt } from './write-attempt.mjs'
import { verifyDrafts } from './verify-drafts.mjs'
import { describeLayout, layoutEligibility, layoutProperties } from './layout-plan.mjs'
import { comparisonHTML, assignmentStates } from './layout-report.mjs'
import { assertDecodable } from './pixel-diff.mjs'
import { protectedInk } from './verify-copy.mjs'
import { compare, compareObservation, evidence, restore, save } from './revision-evidence.mjs'

const hash = data => digest(JSON.stringify(data))

export function baseline(root, from, name, resolvePaths = ready) {
  check(typeof name === 'string' && name.startsWith('review-') && uuid(name.slice(7)), 'invalid-review')
  const ctx = loadPlan(root, from, resolvePaths)
  const directory = privateDir(join(ctx.dir, name))
  const receipt = read(join(directory, 'verified.json'))
  checkBinding(receipt.binding, ctx.plan.binding)
  const draft = creation(ctx)
  const { pageId, frameIds, order } = draft
  const request = { pageId, frameIds }
  check(receipt.status === 'verified' && receipt.operation === from && receipt.referenceUnchanged === true &&
    equal(receipt.sources, sourceSummary(ctx.plan)) &&
    receipt.pageId === pageId && receipt.page === ctx.plan.page && equal(receipt.order, order) &&
    equal(receipt.frames.map(f => f.id), frameIds), 'invalid-review')
  function get(file) {
    const bytes = readPrivate(join(directory, file))
    check(digest(bytes) === receipt.files[file]?.sha256 && bytes.length === receipt.files[file].bytes,
      'review-changed')
    return bytes
  }
  const result = JSON.parse(get('layers.json'))
  result.frames.forEach((f, i) => { f.png = get('frame-' + (i + 1) + '.png').toString('base64') })
  const { data, pngs } = verifyDrafts(request, result)
  check(data.pageName === ctx.plan.page && equal(data.order, order), 'invalid-review')
  if (ctx.plan.derive) {
    const { proof } = derivationReview(ctx, draft, data, { derivedAfter: receipt.derivedAfter, pngs })
    check(equal(JSON.parse(get('derivation.json')), proof) &&
      equal(receipt.derivations, derivationSummary(proof)), 'review-changed')
  }
  return { ctx, request, data, pngs, reviewHash: hash(receipt) }
}

// Dependencies are the branch that owns the property, not every sibling on
// the page. Preflight records the actual siblings to preserve across the edit.
function dependencies(data, frame, node) {
  const layers = data.frames.find(f => f.id === frame)?.layers
  check(layers && node !== frame, 'wrong-frame')
  return branch(new Map(layers.map(n => [n.id, n])), frame, node)
}

function branch(byId, frame, node) {
  const path = []
  let layer = byId.get(node)
  while (layer) {
    check(path.length < byId.size, 'wrong-frame')
    check(!layer.locked, 'locked-target')
    check(layer.visible !== false && !layer.isMask && !layer.rotation && layer.opacity !== 0 &&
      (!layer.relativeTransform || layer.relativeTransform[0][0] === 1 && layer.relativeTransform[1][1] === 1),
    'unsafe-target')
    if (path.length) check(layer.type === 'FRAME' && layer.layoutMode === 'NONE', 'unsafe-parent')
    path.push(layer)
    layer = byId.get(layer.parentId)
  }
  check(path.at(-1)?.id === frame, 'wrong-frame')
  return path
}

function eligible(path, property) {
  const target = path[0]
  const box = target.absoluteBoundingBox
  const bounds = path.at(-1).absoluteBoundingBox
  check(box && bounds && box.x >= bounds.x && box.y >= bounds.y &&
    box.x + box.width <= bounds.x + bounds.width && box.y + box.height <= bounds.y + bounds.height,
  'target-exceeds-frame')
  const type = target.type
  check(['TEXT', 'RECTANGLE', 'ELLIPSE', 'POLYGON', 'STAR', 'VECTOR'].includes(type) &&
    target.width > 0 && target.height > 0 && !target.boundVariables?.[property], 'unsafe-target')
  if (property === 'characters') {
    const run = target.segments?.[0]
    check(type === 'TEXT' && !target.autoRename && !target.hasMissingFont && target.fontName?.family && target.fontName.style &&
      target.textAutoResize === 'WIDTH_AND_HEIGHT' && target.textAlignHorizontal === 'LEFT' &&
      target.segments?.length === 1 && run.start === 0 && run.end === target.characters.length &&
      run.characters === target.characters && !/[\r\n\u2028\u2029]/.test(target.characters), 'unsafe-text')
  } else {
    check(property === 'opacity', 'unsupported-edit')
    check(Number.isFinite(target.opacity), 'invalid-edit-value')
  }
}

// Use the same branch and property checks as previewRevision, without
// inventing a replacement value or preparing a write.
export function editEligibility(frame, index, node) {
  const editable = [], blocked = {}
  const properties = node.type === 'TEXT' ? ['characters', 'opacity'] : ['opacity']
  for (const property of properties) {
    try {
      check(node.id !== frame, 'frame-root')
      eligible(branch(index, frame, node.id), property)
      editable.push(property)
    } catch (error) {
      blocked[property] = error.message
    }
  }
  return { editable, blocked }
}

export function editable({ id: frame, layers }) {
  const index = new Map(layers.map(n => [n.id, n]))
  const result = []
  for (const layer of layers) {
    const { id, name, type } = layer
    if (id === frame) continue
    const { editable: properties } = editEligibility(frame, index, layer)
    const { editable: layout } = layoutEligibility(frame, index, layer)
    if (properties.length || layout.length) result.push({ id, name, properties, layout })
  }
  return result
}

function describe(base, input) {
  const { frame, node, property } = input
  let { value } = input
  const path = dependencies(base.data, frame, node)
  const target = path[0]
  const type = target.type
  eligible(path, property)
  if (property === 'characters') {
    check(typeof value === 'string' && value.trim() && value.length <= 4096 &&
      value.isWellFormed() && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value), 'invalid-edit-value')
  } else {
    check(Number.isFinite(value) && value <= 1 && Math.fround(value) > 0,
      'invalid-edit-value')
    value = Math.fround(value)
  }
  check(target[property] !== value, 'unchanged-value')
  return { frame, node, name: target.name, type, property, before: target[property], value,
    path: path.map(n => n.id), dependencies: hash(path) }
}

export function previewRevision(root, input) {
  const { from, baseline: name } = input
  const base = baseline(root, from, name)
  if (input.binding !== undefined) checkBinding(input.binding, base.ctx.plan.binding)
  const batch = Object.hasOwn(input, 'edits')
  if (batch) check(Object.keys(input).every(k => ['from','baseline','edits'].includes(k)), 'unexpected-options')
  const { frame, node, property, value } = input
  const edit = batch ? describeLayout(base, input.edits, describe) :
    layoutProperties.includes(property) ? describeLayout(base, [{ frame, node, property, value }], describe) :
      describe(base, input)
  const { title, page, referenceId, binding } = base.ctx.plan
  const plan = { action: 'revise', version: 1, operation: randomUUID(), parentOperation: from,
    ...(binding && { binding }),
    parentDigest: base.ctx.digest, baseline: name, reviewHash: base.reviewHash, title, page, referenceId,
    ...(base.ctx.plan.appendTo && { appendTo: base.ctx.plan.appendTo }),
    ...(base.ctx.plan.independentPage && { independentIndexHash: base.ctx.plan.indexHash }),
    ...(base.ctx.plan.derive && { derive: true }),
    ...(base.ctx.plan.sources && { sources: base.ctx.plan.sources }),
    pageId: base.request.pageId, order: base.data.order,
    effect: Array.isArray(edit) ? 'set-coordinated-properties' : 'set-one-property', edit,
    expiresAt: new Date(Date.now() + 15 * 60000).toISOString() }
  const dir = join(privateDir(join(base.ctx.paths.base, 'revisions'), true), plan.operation)
  mkdirSync(dir, { mode: 0o700 })
  const result = { plan, digest: hash(plan) }
  once(dir, 'plan.json', result)
  return result
}

export function loadRevision(root, operation, resolvePaths = ready) {
  check(uuid(operation), 'invalid-operation')
  const paths = resolvePaths(root)
  const dir = privateDir(join(privateDir(join(paths.base, 'revisions')), operation))
  const { plan, digest } = read(join(dir, 'plan.json'))
  check(plan.action === 'revise' && plan.operation === operation && plan.version === 1 &&
    hash(plan) === digest, 'plan-changed')
  checkBinding(plan.binding, paths.binding)
  const base = baseline(root, plan.parentOperation, plan.baseline, resolvePaths)
  const parent = base.ctx.plan
  checkBinding(plan.binding, parent.binding)
  const batch = Array.isArray(plan.edit)
  const described = batch ? describeLayout(base,
    plan.edit.map(({ frame, node, property, value }) => ({ frame, node, property, value })), describe)
    : describe(base, plan.edit)
  check(plan.parentDigest === base.ctx.digest && plan.reviewHash === base.reviewHash &&
    parent.title === plan.title && parent.page === plan.page && parent.referenceId === plan.referenceId &&
    plan.independentIndexHash === (parent.independentPage ? parent.indexHash : undefined) &&
    parent.appendTo === plan.appendTo && parent.derive === plan.derive && equal(parent.sources, plan.sources) &&
    plan.pageId === base.request.pageId && equal(base.data.order, plan.order) &&
    plan.effect === (batch ? 'set-coordinated-properties' : 'set-one-property') &&
    equal(plan.edit, described), 'plan-changed')
  return { ...base.ctx, dir, plan, digest, request: base.request, reviewed: base.data,
    reviewedPngs: base.pngs }
}

function prepare(ctx, result, persist = true) {
  const sample = evidence(ctx, result)
  checkScope(sample.scope)
  const { edit } = ctx.plan
  const targets = new Set()
  if (Array.isArray(edit)) {
    protectedInk(ctx.reviewed, sample.data, ctx.reviewedPngs, sample.pngs, 'stale-target')
    for (const item of edit) targets.add(item.frame)
  } else {
    const { frame, node } = edit
    if (!equal(dependencies(sample.data, frame, node), dependencies(ctx.reviewed, frame, node))) {
      protectedInk(ctx.reviewed, sample.data, ctx.reviewedPngs, sample.pngs, 'stale-target')
    }
    targets.add(frame)
  }
  try { for (const id of targets) assertDecodable(sample.pngs[ctx.request.frameIds.indexOf(id)]) }
  catch (error) {
    if (error.code === 'render-limit' || error.code === 'render-unavailable') throw error
    throw new Error('unsupported-before-render')
  }
  if (persist) return save(join(ctx.dir, 'before'), sample)
}

// Reuse only the bound observer. Its task contains neither proposed edits
// nor picks. No permit or before-capture survives this check.
export async function preflightPrepared(ctx, runtime, validate) {
  check(runtime?.link, 'author-session-unavailable')
  const { operation, action } = ctx.plan
  checkPrepared(ctx, runtime)
  const result = await dispatch(ctx, { link: runtime.link, signal: runtime.signal, request: ctx.request })
  await runtime.link.confirmPreflight?.()
  validate(ctx, result, false)
  // A proposal can be replaced, spent or expire while the plugin exports.
  const current = read(join(ctx.dir, 'plan.json'))
  check(current.digest === ctx.digest && equal(current.plan, ctx.plan), 'plan-changed')
  checkPrepared(ctx, runtime)
  if (ctx.plan.binding) checkBinding(ready(ctx.paths.base).binding, ctx.plan.binding)
  return { operation, action, digest: ctx.digest, verifiedAt: stamp(), writeAuthority: false,
    ...readiness(ctx.plan.binding) }
}

export async function preflightRevision(root, operation, runtime) {
  return preflightPrepared(loadRevision(root, operation), runtime, prepare)
}

export async function verifyRevision(root, operation, runtime, prior = viewportBaseline(inspect(root, operation))) {
  const ctx = loadRevision(root, operation)
  check(existsSync(join(ctx.dir, 'issued.json')), 'revision-not-issued')
  const before = restore(ctx)
  prepareHistory(ctx, prior)
  const result = await dispatch(ctx, { ...runtime, request: ctx.request,
    grant: undefined, prepare: undefined, source: undefined })
  if (ctx.plan.binding) checkBinding(ready(root).binding, ctx.plan.binding)
  const after = observedHistory(ctx, evidence(ctx, result))
  const directory = join(ctx.dir, 'after-' + randomUUID())
  const afterHash = save(directory, after)
  if (existsSync(join(ctx.dir, 'refusal.json'))) return resolveReturned(ctx, basename(directory))
  const { edit } = ctx.plan
  let changes
  try {
    changes = compareObservation(ctx, before, after, prior, (a, b) => compare(edit, a, b))
  } catch (error) {
    if (prior && ['edit-mismatch', 'unexpected-layer-change', 'unexpected-pixel-change', 'no-visible-change'].includes(error.message)) {
      error.recheckCapture = { receipt: basename(directory), afterHash }
    }
    if (Array.isArray(edit)) {
      error.assignments = assignmentStates(edit, after.data)
      once(directory, 'observed.json', { operation, afterHash, assignments: error.assignments })
    }
    throw error
  }
  if (Array.isArray(edit)) {
    const html = comparisonHTML(edit, after.data, changes.comparisons)
    once(directory, 'comparison.html', Buffer.from(html))
    changes.comparisonHash = digest(html)
  }
  const matched = equal(before.data, ctx.reviewed)
  let roundedReviewInk
  if (!matched && (Array.isArray(edit) || !equal(dependencies(before.data, edit.frame, edit.node),
    dependencies(ctx.reviewed, edit.frame, edit.node)))) {
    roundedReviewInk = protectedInk(ctx.reviewed, before.data, ctx.reviewedPngs, before.pngs, 'stale-target')
  }
  const visible = changes.comparisons?.map(c => c.pixels.changedPixels) ?? [changes.pixels.changedPixels]
  const rendering = visible.every(Boolean) ? 'changed' : visible.some(Boolean) ? 'partly-unchanged' : 'unchanged'
  const report = { status: 'verified', operation, at: stamp(), directory, afterHash,
    execution: 'confirmed', rendering,
    ...(after.history && { verifiedHistory:after.history.steps }),
    ...(ctx.plan.binding && { binding: ctx.plan.binding, browserObservation: browserObservation(ctx) }),
    parentOperation: ctx.plan.parentOperation, pageId: ctx.plan.pageId,
    ...(Array.isArray(edit) ? { digest: ctx.digest } : { frame: edit.frame }),
    beforeDirectory: join(ctx.dir, 'before'), acknowledged: existsSync(join(ctx.dir, 'changed.json')),
    matchedOriginalReview: matched || !!roundedReviewInk, ...(roundedReviewInk && { roundedReviewInk }), ...changes }
  once(directory, 'verified.json', report)
  return report
}

export async function applyRevision(root, operation, grant, runtime) {
  const ctx = loadRevision(root, operation)
  return writeAttempt(ctx, grant, () => loadRevision(root, operation), async permission => {
    await dispatch(ctx, { ...runtime, grant: permission, request: ctx.request, source: undefined,
      prepare: (result, persist) => prepare(ctx, result, persist) })
    return await verifyRevision(root, operation, runtime, null)
  }, runtime)
}
