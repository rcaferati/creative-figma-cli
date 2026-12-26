import { isDeepStrictEqual as equal } from 'node:util'
import { lstatSync, mkdirSync } from 'node:fs'
import { win32, join } from 'node:path'
import { readPrivate } from './private-platform.mjs'
import { check } from './commands.mjs'
import { digest, privateDir } from './local.mjs'
import { once, read, sourcePins, uuid } from './plan.mjs'
import { verify } from './verify.mjs'
import { verifyDrafts } from './verify-drafts.mjs'
import { compareLayout } from './layout-proof.mjs'
import { pixelDiff } from './pixel-diff.mjs'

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
  return { operation: plan.operation, planHash: hash(plan), before: issued.before, resultHash: hash(result), view }
}

// Only a completed writer can attest that the view stayed fixed through the
// write. Bind the second measurement to the exact permit and acknowledgement.
export function recordWriterView(ctx, result, view) {
  const record = writerView(ctx, result, view)
  const dir = privateDir(join(ctx.dir, 'before'))
  const files = read(join(dir, 'files.json'))
  const scope = readPrivate(join(dir, 'scope.json'))
  check(hash(files) === record.before && digest(scope) === files['scope.json'], 'before-evidence-changed')
  check(equal(JSON.parse(scope).view, view), 'context-changed')
  once(ctx.dir, 'writer-view.json', record)
}

function writerReceipt(ctx, view) {
  const { dir, plan } = ctx
  const ack = plan.action === 'revise' ? 'changed.json' : 'promoted.json'
  const file = join(dir, 'writer-view.json')
  check(lstatSync(file, { throwIfNoEntry: false }) && lstatSync(join(dir, ack), { throwIfNoEntry: false }),
    'context-changed')
  const record = read(file)
  check(equal(record, writerView(ctx, read(join(dir, ack)), view)), 'context-changed')
  return record
}

export function verifiedWriterView(ctx, view) {
  return hash(writerReceipt(ctx, view))
}

export const referenceFile = index => index ? 'reference-' + (index + 1) + '.png' : 'reference.png'
export const referenceTrees = ref => ref === null ? [] : ref.kind === 'sources' ? ref.sources : [ref]

function verifyReferences({ plan, reference }, observed) {
  if (plan.sources !== undefined) {
    check(reference?.kind === 'sources' && equal(sourcePins(reference), plan.sources) &&
      reference.sources[0]?.target === plan.referenceId && Array.isArray(observed) &&
      observed.length === reference.sources.length, 'reference-changed')
    const png = reference.sources.map(({ target, layers }, i) => {
      const render = verify({ kind: 'render', target, ...(plan.derive && { native: true }) }, observed[i])
      check(equal(render.data.layers, layers), 'reference-changed')
      return render.png
    })
    // The host independently checked the complete paths via checkState.
    // Keep those same pins with the exported pixel controls for recovery.
    return { data: reference, png }
  }
  if (plan.referenceId === null) {
    check(reference === null && observed === null, 'reference-changed')
    return { data: null, png: null }
  }
  const render = verify({ kind: 'render', target: plan.referenceId }, observed)
  check(equal(render.data.layers, reference.layers), 'reference-changed')
  return render
}

export function evidence(ctx, result) {
  const { request, plan } = ctx
  const { draft, view, roots, additional, reference } = result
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
  const scope = { view, roots, additional, reference: ref.data, index: ctx.index, parentOperation: plan.parentOperation }
  return { data, scope, pngs, reference: ref.png }
}

// Independent receipts. The digest of the before-manifest is pinned in the
// permit journal so recovery cannot silently use a newly generated baseline.
export function save(dir, sample) {
  mkdirSync(dir, { mode: 0o700 })
  const files = {}
  function saveFile(name, bytes) {
    once(dir, name, bytes)
    files[name] = digest(bytes)
  }
  saveFile('layers.json', JSON.stringify(sample.data) + '\n')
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
    const data = readPrivate(join(dir, name))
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

// A different page has a different selection and camera. Keep both original
// captures. For the first independent observation only the writer's own
// matching final measurement can establish the view part of the comparison.
function compareAtWrite(ctx, before, after, strict) {
  const initial = before.scope.view, observed = after.scope.view
  if (initial.page === observed.page) return strict(before, after)
  const writer = writerReceipt(ctx, initial)
  const measured = { ...after, scope: { ...after.scope, view: writer.view } }
  return { ...strict(before, measured), viewUnchanged: false, pageChangedSinceWrite: true, writerViewHash: hash(writer) }
}

// Every later observation must reproduce all protected data and native
// renders from an independent verification. Never chain camera exceptions.
export function compareObservation(ctx, before, after, baseline, strict) {
  const initial = before.scope.view, observed = after.scope.view
  if (equal(initial, observed)) return strict(before, after)
  check(validView(initial) && validView(observed) && (!initial.bounds || observed.bounds), 'invalid-view')
  const switched = initial.page !== observed.page
  check(switched || equal(initial.selection, observed.selection), 'context-changed')
  if (!baseline) return compareAtWrite(ctx, before, after, strict)
  function surroundings({ view, ...rest }) { return rest }
  check(typeof baseline === 'string' && baseline.startsWith('after-') && uuid(baseline.slice(6)), 'invalid-review')
  const dir = privateDir(join(ctx.dir, baseline))
  const proof = read(join(dir, 'verified.json'))
  check(proof.operation === ctx.plan.operation && proof.parentOperation === ctx.plan.parentOperation &&
    proof.status === 'verified' && win32.basename(proof.directory) === baseline && !proof.viewportBaseline, 'invalid-review')
  const original = loadSample(ctx, baseline, proof.afterHash)
  check(validView(original.scope.view), 'invalid-view')
  const changes = compareAtWrite(ctx, before, original, strict)
  check(proof.viewUnchanged === changes.viewUnchanged && proof.writerViewHash === changes.writerViewHash &&
    proof.pageChangedSinceWrite === changes.pageChangedSinceWrite, 'invalid-review')
  check(equal(surroundings(original.scope), surroundings(after.scope)) && equal(original.data, after.data) &&
    equal(original.pngs, after.pngs) && equal(original.reference, after.reference), 'protected-state-changed')
  const { writerViewHash, pageChangedSinceWrite, ...verified } = changes
  return { ...verified, viewUnchanged: false, viewportChangedSinceWrite: true, viewportBaseline: baseline,
    ...(switched && { pageChangedSinceWrite: true }) }
}

function within(bounds, box) {
  return bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
    bounds.width >= 0 && bounds.height >= 0 && bounds.x >= box.x - 2 && bounds.y >= box.y - 2 &&
    bounds.x + bounds.width <= box.x + box.width + 2 && bounds.y + bounds.height <= box.y + box.height + 2
}

// Only the requested property and the native measurements derived from text
// may differ. Build the expected tree from the preflight copy, then compare
// the entire result, including order, instance links, run styles and IDs.
export function compare(edit, before, after) {
  if (Array.isArray(edit)) return compareLayout(edit, before, after)
  check(equal(before.scope.view, after.scope.view), 'context-changed')
  check(equal(before.scope, after.scope), 'scope-changed')
  check(equal(before.reference, after.reference), 'reference-render-changed')
  const expected = structuredClone(before.data)
  const i = expected.frames.findIndex(f => f.id === edit.frame)
  const frame = expected.frames[i]
  const root = frame.layers[0]
  const wanted = frame.layers.find(n => n.id === edit.node)
  const seen = after.data.frames[i].layers.find(n => n.id === edit.node)
  check(seen && seen[edit.property] === edit.value && wanted[edit.property] === edit.before, 'edit-mismatch')
  const original = structuredClone(wanted)
  wanted[edit.property] = edit.value
  if (edit.property === 'characters') {
    wanted.segments[0].characters = edit.value
    wanted.segments[0].end = edit.value.length
    check(seen.width > 0 && seen.width <= frame.width, 'invalid-text-width')
    wanted.width = seen.width
    if (wanted.absoluteBoundingBox) {
      wanted.absoluteBoundingBox.width = seen.width
      check(within(seen.absoluteRenderBounds, wanted.absoluteBoundingBox), 'unexpected-ink-bounds')
      wanted.absoluteRenderBounds = seen.absoluteRenderBounds
    }
  }
  check(equal(expected, after.data), 'unexpected-layer-change')
  const x = original.absoluteBoundingBox.x - root.absoluteBoundingBox.x
  const y = original.absoluteBoundingBox.y - root.absoluteBoundingBox.y
  const width = Math.max(original.width, seen.width)
  check(x >= 0 && y >= 0 && x + width <= frame.width && y + original.height <= frame.height,
    'target-exceeds-frame')
  const region = { x: x - 2, y: y - 2, width: width + 4, height: original.height + 4 }
  const pixels = pixelDiff(before.pngs[i], after.pngs[i], region)
  check(!pixels.outsidePixels, 'unexpected-pixel-change')
  check(pixels.changedPixels > 0, 'no-visible-change')
  const controls = []
  for (const [k, png] of before.pngs.entries()) {
    if (k === i) continue
    check(png.equals(after.pngs[k]), 'control-render-changed')
    controls.push(expected.frames[k].id)
  }
  return { node: edit.node, property: edit.property, before: edit.before, after: seen[edit.property],
    changedFields: Object.keys(seen).filter(key => !equal(original[key], seen[key])),
    unchangedDraftLayers: expected.frames.reduce((sum, f) => sum + f.layers.length, 0) - 1,
    additionalLayers: before.scope.additional.reduce((sum, a) => sum + a.layers.length, 0),
    referenceLayers: referenceTrees(before.scope.reference).reduce((sum, ref) => sum + ref.layers.length, 0),
    controls, referenceUnchanged: true, viewUnchanged: true, orderUnchanged: true, region, pixels }
}
