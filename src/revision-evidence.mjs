import { isDeepStrictEqual as equal } from 'node:util'
import { lstatSync, mkdirSync } from 'node:fs'
import { win32, join } from 'node:path'
import { readPrivate } from './private-platform.mjs'
import { checkReceipt, receiptLimit } from './evidence-limits.mjs'
import { check } from './commands.mjs'
import { digest, privateDir } from './local.mjs'
import { once, read, sourcePins, uuid } from './plan.mjs'
import { checkReference } from './reference-ink.mjs'
import { verify } from './verify.mjs'
import { verifyDrafts } from './verify-drafts.mjs'
import { compareScope, protectedInk, roundedSourceInk } from './verify-copy.mjs'
import { compareLayout } from './layout-proof.mjs'
import { sameDestination } from './destination.mjs'
import { sameRaster } from './pixel-diff.mjs'

function validCamera(view) {
  if (!view) return false
  const { center, zoom, bounds } = view
  return Number.isFinite(center?.x) && Number.isFinite(center?.y) && Object.keys(center).length === 2 &&
    Number.isFinite(zoom) && zoom > 0 && (bounds === undefined ||
      (bounds && Object.keys(bounds).length === 4 && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
        bounds.width > 0 && bounds.height > 0))
}

export function validView(view) {
  return validCamera(view) && typeof view.page === 'string' && /^\d+:\d+$/.test(view.page) &&
    Object.keys(view).every(k => ['page', 'selection', 'center', 'zoom', 'bounds'].includes(k)) &&
    Array.isArray(view.selection) && new Set(view.selection).size === view.selection.length &&
    view.selection.every(id => typeof id === 'string' && /^I?\d+:\d+(;\d+:\d+)*$/.test(id))
}

const hash = value => digest(JSON.stringify(value))

function writerView({ dir, plan }, result, view) {
  const issued = read(join(dir, 'issued.json'))
  check(issued.operation === plan.operation && validView(view), 'invalid-view')
  return { operation: plan.operation, planHash: hash(plan), before: issued.before, resultHash: hash(result), view,
    ...(issued.documentResident === true && !plan.binding && { documentResident: true }) }
}

// Bind the writer's actual final sample to the permit and acknowledgement.
// Only a Desktop document resident can accept drift during the operation.
export function recordWriterView(ctx, result, view) {
  const record = writerView(ctx, result, view)
  const dir = privateDir(join(ctx.dir, 'before'))
  const files = read(join(dir, 'files.json'))
  const scope = readPrivate(join(dir, 'scope.json'))
  check(hash(files) === record.before && digest(scope) === files['scope.json'], 'before-evidence-changed')
  if (!record.documentResident) check(equal(JSON.parse(scope).view, view), 'context-changed')
  once(ctx.dir, 'writer-view.json', record)
}

function writerReceipt(ctx, view, documentResident = false) {
  const { dir, plan } = ctx
  const ack = plan.action === 'revise' ? 'changed.json' : 'promoted.json'
  const file = join(dir, 'writer-view.json')
  check(lstatSync(file, { throwIfNoEntry: false }) && lstatSync(join(dir, ack), { throwIfNoEntry: false }),
    'context-changed')
  const record = read(file)
  check(equal(record, writerView(ctx, read(join(dir, ack)), documentResident ? record.view : view)) &&
    (record.documentResident === true) === documentResident, 'context-changed')
  return record
}

export function verifiedWriterView(ctx, view) {
  return hash(writerReceipt(ctx, view))
}

export const referenceFile = index => index ? 'reference-' + (index + 1) + '.png' : 'reference.png'
export const referenceTrees = ref => ref === null ? [] : ref.kind === 'sources' ? ref.sources : [ref]

function verifyReferences(ctx, observed) {
  const { plan, reference } = ctx
  const changes = []
  if (plan.sources !== undefined) {
    check(reference?.kind === 'sources' && equal(sourcePins(reference), plan.sources) &&
      reference.sources[0]?.target === plan.referenceId && Array.isArray(observed) &&
      observed.length === reference.sources.length, 'reference-changed')
    const actual = reference.sources.map((s,i) => ({ ...s, layers:observed[i]?.layers }))
    checkReference(ctx, { ...reference, sources:actual }, observed.map(r => r?.png), changes)
    const png = reference.sources.map(({ target }, i) => {
      const render = verify({ kind: 'render', target, ...(plan.derive && { native: true }) }, observed[i])
      return render.png
    })
    // The host independently checked the complete paths via checkState.
    // Keep those same pins with the exported pixel controls for recovery.
    return { data: reference, png, changes }
  }
  if (plan.referenceId === null) {
    check(reference === null && observed === null, 'reference-changed')
    return { data: null, png: null }
  }
  const render = verify({ kind: 'render', target: plan.referenceId }, observed)
  checkReference(ctx, { ...reference, layers:render.data.layers }, [observed.png], changes)
  return { data:reference, png:render.png, changes }
}

export function evidence(ctx, result) {
  const { request, plan } = ctx
  const { draft, view, roots, additional, additionalInk, reference } = result
  const { data, pngs } = verifyDrafts(request, draft)
  check(data.pageName === plan.page && equal(data.order, plan.order) &&
    Array.isArray(roots) && new Set(roots).size === roots.length &&
    equal(roots.filter(id => request.frameIds.includes(id)), plan.order) &&
    equal(roots.filter(id => !request.frameIds.includes(id)), additional.map(a => a.target)), 'draft-changed')
  for (const item of additional) verify({ kind: 'layers', target: item.target }, item)
  const ref = verifyReferences(ctx, reference)
  // The receiver checks membership against the live, verified page list.
  // The saved base index intentionally excludes later drafts and promotions.
  check(validView(view), 'invalid-view')
  const scope = { view, roots, additional, ...(additionalInk && { additionalInk }), reference: ref.data, index: ctx.index, parentOperation: plan.parentOperation }
  return { data, scope, pngs, reference: ref.png, ...(ref.changes?.length && { referenceChanges:ref.changes }) }
}

// Recover the approved data from the immutable review, independently of
// a later revision's captured baseline. Never replace either measurement.
export function reviewedSnapshot(root, plan) {
  check(uuid(plan.parentOperation) && plan.baseline.startsWith('review-') &&
    uuid(plan.baseline.slice(7)), 'invalid-review')
  const path = privateDir(join(root, 'operations', plan.parentOperation, plan.baseline))
  const prior = read(join(path, 'verified.json'))
  check(hash(prior) === plan.reviewHash && prior.status === 'verified' &&
    prior.operation === plan.parentOperation && prior.pageId === plan.pageId, 'review-changed')
  const bytes = name => {
    const b = readPrivate(join(path, name))
    check(digest(b) === prior.files[name]?.sha256 && b.length === prior.files[name]?.bytes, 'review-changed')
    return b
  }
  const data = JSON.parse(bytes('layers.json'))
  return { prior, data, pngs: data.frames.map((_, i) => bytes('frame-' + (i + 1) + '.png')) }
}

// Independent receipts. The digest of the before-manifest is pinned in the
// permit journal so recovery cannot silently use a newly generated baseline.
export function save(dir, sample) {
  mkdirSync(dir, { mode: 0o700 })
  const files = {}
  function saveFile(name, bytes) {
    checkReceipt(name, bytes)
    once(dir, name, bytes)
    files[name] = digest(bytes)
  }
  saveFile('layers.json', JSON.stringify(sample.data) + '\n')
  if (sample.referenceChanges) saveFile('reference-changes.json', JSON.stringify(sample.referenceChanges))
  if (sample.history) saveFile('history.json', JSON.stringify(sample.history) + '\n')
  saveFile('scope.json', JSON.stringify(sample.scope) + '\n')
  if (Array.isArray(sample.reference)) sample.reference.forEach((png, i) => saveFile(referenceFile(i), png))
  else if (sample.reference !== null) saveFile('reference.png', sample.reference)
  sample.pngs.forEach((bytes, i) => saveFile('frame-' + (i + 1) + '.png', bytes))
  once(dir, 'files.json', files)
  return digest(JSON.stringify(files))
}

export function restore(ctx) {
  const issued = read(join(ctx.dir, 'issued.json'))
  check(issued.operation === ctx.plan.operation, 'before-evidence-changed')
  return loadSample(ctx, 'before', issued.before)
}

export function loadSample(ctx, name, manifestHash) {
  const dir = privateDir(join(ctx.dir, name))
  const files = read(join(dir, 'files.json'))
  check(manifestHash === digest(JSON.stringify(files)), 'before-evidence-changed')
  function bytes(name) {
    const data = readPrivate(join(dir, name), 'before-evidence-changed', receiptLimit(name))
    check(files[name] === digest(data), 'before-evidence-changed')
    return data
  }
  const scope = JSON.parse(bytes('scope.json'))
  const blank = ctx.plan.referenceId === null
  if (blank) {
    check(scope.reference === null && equal(scope.index, ctx.index) && !Object.hasOwn(files, 'reference.png') &&
      !lstatSync(join(dir, 'reference.png'), { throwIfNoEntry: false }), 'before-evidence-changed')
  }
  let reference = null
  if (ctx.plan.sources !== undefined) {
    check(!blank && scope.reference?.kind === 'sources' && equal(scope.reference, ctx.reference) &&
      equal(sourcePins(scope.reference), ctx.plan.sources), 'before-evidence-changed')
    reference = ctx.plan.sources.map((_, i) => bytes(referenceFile(i)))
  } else if (!blank) reference = bytes('reference.png')
  return { data: JSON.parse(bytes('layers.json')), scope, reference,
    pngs: ctx.request.frameIds.map((_, i) => bytes('frame-' + (i + 1) + '.png')) }
}

// A person can navigate, select another layer or zoom between tasks. Keep
// both actual captures. Only a matching final writer measurement can establish
// that the view remained stable during the write itself.
export function viewChanges(initial, observed) {
  if (initial.page !== observed.page) return { pageChangedSinceWrite: true }
  const { selection, ...camera } = initial
  const { selection: next, ...current } = observed
  return { ...(!equal(selection, next) && { selectionChangedSinceWrite: true }),
    ...(!equal(camera, current) && { viewportChangedSinceWrite: true }) }
}

// In document mode the user may navigate at any point. Preserve all actual
// samples and report observable differences without ascribing them to the
// user or plugin. An interrupted write cannot attest anything about the view.
export function documentViews(ctx, initial, observed, acknowledged) {
  check(!ctx.plan.binding && validView(initial) && validView(observed), 'invalid-view')
  const delta = viewChanges(initial, observed)
  if (!acknowledged) return { viewUnchanged: false, viewDuringWriteUnknown: true, ...delta }
  const writer = writerReceipt(ctx, initial, true)
  const moved = !equal(initial, writer.view)
  return { viewUnchanged: !moved && equal(initial, observed), writerViewHash: hash(writer),
    ...(moved && { viewChangedDuringWrite: true }), ...delta }
}

function viewAtWrite(ctx, initial, observed) {
  if (equal(initial, observed)) return { viewUnchanged: true }
  const writer = writerReceipt(ctx, initial)
  return { viewUnchanged: false, ...viewChanges(initial, observed), writerViewHash: hash(writer) }
}

function originalObservation(ctx, baseline) {
  check(typeof baseline === 'string' && baseline.startsWith('after-') && uuid(baseline.slice(6)), 'invalid-review')
  const dir = privateDir(join(ctx.dir, baseline))
  const proof = read(join(dir, 'verified.json'))
  check(proof.operation === ctx.plan.operation && proof.parentOperation === ctx.plan.parentOperation &&
    proof.status === 'verified' && win32.basename(proof.directory) === baseline && !proof.viewportBaseline, 'invalid-review')
  const original = loadSample(ctx, baseline, proof.afterHash)
  check(validView(original.scope.view), 'invalid-view')
  return { proof, original }
}

function checkProtected(ctx, before, original, after) {
  function surroundings({ view, destination, ...rest }) { return rest }
  // The full destination (including every copied ID) lives in scope.
  compareScope(surroundings(original.scope), surroundings(after.scope))
  check(sameDestination(original.scope.destination, after.scope.destination) &&
    sameRaster(original.pngs, after.pngs) && sameRaster(original.reference, after.reference), 'protected-state-changed')
  if (!equal(original.data, after.data)) {
    // Anchor every protected frame independently to prevent gradual drift.
    if (ctx.plan.action === 'revise') {
      protectedInk(original.data, after.data, original.pngs, after.pngs, 'protected-state-changed')
      return
    }
    check(ctx.plan.action === 'promote', 'protected-state-changed')
    protectedInk(before.data, original.data, before.pngs, original.pngs, 'protected-state-changed')
    protectedInk(before.data, after.data, before.pngs, after.pngs, 'protected-state-changed')
  }
}

// Every later observation must reproduce all protected data and native
// renders from an independent verification. Never chain camera exceptions.
export function compareObservation(ctx, before, after, baseline, strict) {
  const initial = before.scope.view, observed = after.scope.view
  const resident = read(join(ctx.dir, 'issued.json')).documentResident === true
  const sameView = equal(initial, observed)
  if (!resident && !sameView) check(validView(initial) && validView(observed) &&
    (!initial.bounds || observed.bounds), 'invalid-view')
  const anchor = baseline && originalObservation(ctx, baseline)
  let views
  if (resident) {
    const ack = ctx.plan.action === 'revise' ? 'changed.json' : 'promoted.json'
    views = documentViews(ctx, initial, observed, !!lstatSync(join(ctx.dir, ack), { throwIfNoEntry: false }))
    if (baseline) views.viewportBaseline = baseline
  } else if (!anchor || sameView) {
    views = viewAtWrite(ctx, initial, observed)
  } else {
    const { proof, original } = anchor
    const changes = viewAtWrite(ctx, initial, original.scope.view)
    check(proof.viewUnchanged === changes.viewUnchanged && proof.writerViewHash === changes.writerViewHash &&
      proof.selectionChangedSinceWrite === changes.selectionChangedSinceWrite &&
      proof.viewportChangedSinceWrite === changes.viewportChangedSinceWrite &&
      proof.pageChangedSinceWrite === changes.pageChangedSinceWrite, 'invalid-review')
    const delta = viewChanges(initial, observed)
    // Preserve the historical viewport flag for rechecks from another page.
    views = { viewUnchanged: false, viewportBaseline: baseline, ...delta,
      ...(delta.pageChangedSinceWrite && { viewportChangedSinceWrite: true }) }
  }
  // Always compare the live contents. Comparing a historical sample instead
  // would hide fresh evidence or make validation depend on the current camera.
  const verified = strict(before, { ...after, scope: { ...after.scope, view: initial } })
  if (ctx.plan.action === 'revise' && verified.roundedControlInk) {
    const approved = ctx.reviewed ? { data:ctx.reviewed, pngs:ctx.reviewedPngs }
      : reviewedSnapshot(join(ctx.dir, '..', '..'), ctx.plan)
    const controls = new Set(verified.roundedControlInk)
    for (const [i, frame] of after.data.frames.entries()) {
      const saved = approved.data.frames[i]
      for (const [j, node] of frame.layers.entries()) {
        if (!controls.has(node.id) || saved?.layers[j]?.id !== node.id) continue
        const prior = saved.layers[j]
        if (!equal(prior.absoluteRenderBounds, before.data.frames[i].layers[j].absoluteRenderBounds)) {
          const png = approved.pngs?.[i]
          const witness = Buffer.isBuffer(png) && sameRaster(png, after.pngs[i]) ? [[png], [after.pngs[i]]] : []
          roundedSourceInk({ frames: [{ id: frame.id, layers: [prior] }] },
            { frames: [{ id: frame.id, layers: [node] }] }, [{ source: frame.id }], ...witness)
        }
      }
    }
  }
  if (anchor) checkProtected(ctx, before, anchor.original, after)
  return { ...verified, ...views }
}

// Keep the original single-change receipt shape while sharing the full
// structural, painted-region and control proof with coordinated edits.
export function compare(edit, before, after) {
  if (Array.isArray(edit)) return compareLayout(edit, before, after)
  const { comparisons, changes, movedDescendants, ...summary } = compareLayout([edit], before, after)
  const { regions, pixels } = comparisons[0]
  const x = Math.min(...regions.map(r => r.x)), y = Math.min(...regions.map(r => r.y))
  const region = { x, y, width: Math.max(...regions.map(r => r.x + r.width)) - x,
    height: Math.max(...regions.map(r => r.y + r.height)) - y }
  const layer = sample => sample.data.frames.find(f => f.id === edit.frame).layers.find(n => n.id === edit.node)
  const original = layer(before), seen = layer(after)
  return { node: edit.node, property: edit.property, before: edit.before, after: seen[edit.property],
    changedFields: Object.keys(seen).filter(key => !equal(original[key], seen[key])),
    ...summary, region, pixels }
}
