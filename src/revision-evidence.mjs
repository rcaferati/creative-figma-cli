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
  check(view?.page === ctx.index.pageId && Array.isArray(view.selection) && validCamera(view), 'invalid-view')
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

// A later read is allowed to start with a different camera only after the
// original effect passed the strict comparison. Never change either capture.
// The plugin still pins its own full view throughout each observation.
export function compareObservation(ctx, before, after, baseline, strict) {
  if (!baseline || equal(before.scope.view, after.scope.view)) return strict(before, after)

  function context({ center, zoom, bounds, ...rest }) { return rest }
  function surroundings({ view, ...rest }) { return rest }
  check(validCamera(before.scope.view) && validCamera(after.scope.view), 'invalid-view')
  check(!before.scope.view.bounds || after.scope.view.bounds, 'invalid-view')
  check(equal(context(before.scope.view), context(after.scope.view)), 'context-changed')
  check(typeof baseline === 'string' && baseline.startsWith('after-') && uuid(baseline.slice(6)), 'invalid-review')
  const dir = privateDir(join(ctx.dir, baseline))
  const proof = read(join(dir, 'verified.json'))
  check(proof.operation === ctx.plan.operation && proof.parentOperation === ctx.plan.parentOperation &&
    proof.status === 'verified' && win32.basename(proof.directory) === baseline &&
    proof.viewUnchanged === true && !proof.viewportBaseline, 'invalid-review')
  const original = loadSample(ctx, baseline, proof.afterHash)
  const changes = strict(before, original)
  check(equal(surroundings(original.scope), surroundings(after.scope)) && equal(original.data, after.data) &&
    equal(original.pngs, after.pngs) && equal(original.reference, after.reference), 'protected-state-changed')
  return { ...changes, viewUnchanged: false, viewportChangedSinceWrite: true, viewportBaseline: baseline }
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
