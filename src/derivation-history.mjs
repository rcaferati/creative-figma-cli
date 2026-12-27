import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { digest, privateDir } from './local.mjs'
import { read, uuid } from './plan.mjs'
import { inspect } from './journal.mjs'
import { protectedInk } from './verify-copy.mjs'
import { reviewedSnapshot, compare, loadSample, restore } from './revision-evidence.mjs'
import { verifyDerivation } from './derive-proof.mjs'
import { verifyPaintCrops } from './paint-proof.mjs'
import { readPrivate } from './private-platform.mjs'

const hash = value => digest(JSON.stringify(value))

// A later, independently approved revision can intentionally change the copy.
// Trace exact, verified after -> before pairs back to the native copy proof.
// Never excuse a difference just because a property has been edited before.
function trace(ctx, draft, data, revision, diagnostics, pngs) {
  const seen = new Set()
  const root = ctx.paths.base
  const revisions = privateDir(join(root, 'revisions'))
  let current = data, originalPNGs = pngs
  let id = revision
  while (id !== undefined) {
    check(uuid(id) && !seen.has(id), 'invalid-review')
    seen.add(id)
    const dir = privateDir(join(revisions, id))
    const { plan } = read(join(dir, 'plan.json'))
    check(plan.action === 'revise' && plan.operation === id && plan.derive === true &&
      plan.parentOperation === ctx.plan.operation && plan.parentDigest === ctx.digest &&
      plan.pageId === draft.pageId && plan.baseline.startsWith('review-') && uuid(plan.baseline.slice(7)),
    'invalid-review')
    const row = inspect(root, id)
    check(row.status === 'verified' && row.action === 'revise', 'invalid-review')
    const name = row.verification.viewportBaseline ?? row.verification.receipt
    const report = read(join(privateDir(join(dir, name)), 'verified.json'))
    const request = { pageId: draft.pageId, frameIds: draft.frameIds }
    const scope = { ...ctx, dir, plan, request }
    const after = loadSample(scope, name, report.afterHash)
    check(report.matchedOriginalReview === true, 'review-changed')
    if (!equal(after.data, current)) protectedInk(after.data, current, after.pngs, originalPNGs, 'review-changed')
    const before = restore(scope)
    const approved = reviewedSnapshot(root, plan)
    protectedInk(approved.data, before.data, approved.pngs, before.pngs, 'review-changed')
    compare(plan.edit, before, after)
    current = approved.data
    originalPNGs = approved.pngs
    id = approved.prior.derivedAfter
  }
  return { proof: verifyDerivation(ctx.reference, current, draft.derivations, painted(ctx, current, originalPNGs), diagnostics), derivedAfter: revision }
}

export function derivationReview(ctx, draft, data, { find = false, derivedAfter, pngs, diagnostics } = {}) {
  if (derivedAfter !== undefined) return trace(ctx, draft, data, derivedAfter, diagnostics, pngs)
  // A translated copy can still pass the native copy check directly.
  // Prefer the matching verified history so the approval stays discoverable.
  const revisions = join(ctx.paths.base, 'revisions')
  if (find && existsSync(revisions)) {
    for (const id of readdirSync(privateDir(revisions)).filter(uuid)) {
      try { return trace(ctx, draft, data, id, diagnostics, pngs) }
      catch { /* Only an intact chain for this exact observation can qualify. */ }
    }
  }
  return { proof: verifyDerivation(ctx.reference, data, draft.derivations, painted(ctx, data, pngs), diagnostics) }
}

// Native pins do not include images. Use only an earlier independently
// verified, non-derived source in this document. No recursive proof chain,
// no arbitrary files, and no dependence on the editor's current selection.
function sourceReview(ctx, pageId, frameId) {
  const root = ctx.paths.base
  const operations = privateDir(join(root, 'operations'))
  const issued = read(join(ctx.dir, 'issued.json'))
  const owners = []
  for (const id of readdirSync(operations).filter(uuid)) {
    if (id === ctx.plan.operation) continue
    const dir = privateDir(join(operations, id))
    const receipt = join(dir, existsSync(join(dir, 'created.json')) ? 'created.json' : 'recovered.json')
    if (!existsSync(receipt)) continue
    const created = read(receipt)
    if (created.pageId !== pageId || !created.frameIds?.includes(frameId)) continue
    const { plan } = read(join(dir, 'plan.json'))
    if (plan.derive || plan.action !== 'explore' || plan.title !== ctx.plan.title ||
        !equal(plan.binding, ctx.plan.binding) || plan.documentHash !== ctx.plan.documentHash ||
        !(plan.binding || plan.documentHash)) continue
    const row = inspect(root, id)
    if (row.status !== 'verified') continue
    const reports = readdirSync(dir).filter(name => name.startsWith('review-') && uuid(name.slice(7)))
      .map(name => {
        const folder = privateDir(join(dir, name))
        const report = read(join(folder, 'verified.json'))
        return { folder, report }
      }).filter(({ report }) => report.operation === id && report.pageId === pageId &&
        report.status === 'verified' && report.at < issued.at && equal(report.binding, plan.binding))
    if (reports.length) owners.push(reports.sort((a,b) => a.report.at.localeCompare(b.report.at) ||
      a.folder.localeCompare(b.folder)).at(-1))
  }
  if (owners.length !== 1) return
  const [{ folder, report }] = owners
  function file(name) {
    const bytes = readPrivate(join(folder, name), 'invalid-review', 32 * 1024 * 1024)
    const expected = report.files[name]
    check(expected?.bytes === bytes.length && expected.sha256 === digest(bytes), 'review-changed')
    return bytes
  }
  return { report, file, frames: JSON.parse(file('layers.json')).frames }
}

function painted(ctx, data, pngs) {
  if (!pngs) return
  const cache = new Map()
  return (pin, entry, pairs, world) => {
    try {
      const page = pin.path[0].id
      // Several independently verified batches may share the same page.
      const frameId = pin.path[1].id
      if (!cache.has(frameId)) cache.set(frameId, sourceReview(ctx, page, frameId))
      const owner = cache.get(frameId)
      if (!owner) return
      const i = owner.frames.findIndex(f => f.id === pin.path[1].id)
      const source = owner.frames[i]
      const start = source.layers.findIndex(n => n.id === pin.layers[0].id)
      if (start < 0 || source.layers[start].parentId !== (pin.path.length === 2 ? null : pin.path.at(-2).id)) return
      const original = source.layers.slice(start, start + pin.layers.length)
      original[0] = { ...original[0], parentId: null }
      if (!equal(original, pin.layers)) return
      const j = data.frames.findIndex(f => f.id === entry.frame)
      const details = {}
      const matched = verifyPaintCrops({ ...source, png: owner.file('frame-' + (i+1) + '.png') },
        { ...data.frames[j], png: pngs[j] }, pairs, world, details)
      check(matched, details.reason ?? 'render-unavailable')
      return { operation: owner.report.operation, reviewHash: hash(owner.report),
        frame: source.id, layers: pairs.map(p => p.node.id),
        ...(details.changedPixels && { renderEvidence:{ classification:'bounded-edge', ...details } }) }
    } catch (error) {
      if (['render-limit','render-difference'].includes(error.message)) throw error
      throw new Error('render-unavailable')
    }
  }
}
