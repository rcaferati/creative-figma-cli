import { sharedDestination } from './rounds.mjs'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { readPrivate } from './private-platform.mjs'
import { basename, join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { browserHome, checkBinding } from './browser-home.mjs'
import { browserObservation, proof as browserProof } from './browser-proof.mjs'
import { digest, privateDir, ready } from './local.mjs'
import { once, promotionHistory, promotionReceipt, read, stamp, uuid } from './plan.mjs'
import { baseline, loadRevision, preflightPrepared } from './revise.mjs'
import { compare, compareObservation, loadSample, restore, save } from './revision-evidence.mjs'
import { confirmPair, needsConfirmation, checkDestination, checkCapacity, checkSelection, comparePromotion, destinationFrames, hash, placement, sample } from './promotion-evidence.mjs'
import { dispatch } from './one-shot.mjs'
import { inspect, needsAttention, viewportBaseline, prepareHistory, observedHistory } from './journal.mjs'
import { writeAttempt } from './write-attempt.mjs'
import { comparisonHTML } from './layout-report.mjs'
import { assertDecodable } from './pixel-diff.mjs'
import { nonExecution, resolveUnused } from './non-execution.mjs'

function reviewed(root, from, name, resolvePaths = ready) {
  check(typeof name === 'string', 'invalid-review')
  if (name.startsWith('review-')) return baseline(root, from, name, resolvePaths)
  check(name.startsWith('after-') && uuid(name.slice(6)), 'invalid-review')
  const revision = loadRevision(root, from, resolvePaths)
  const dir = privateDir(join(revision.dir, name))
  const receipt = read(join(dir, 'verified.json'))
  checkBinding(receipt.binding, revision.plan.binding)
  check(receipt.status === 'verified' && receipt.operation === from &&
    receipt.parentOperation === revision.plan.parentOperation && (Array.isArray(revision.plan.edit)
      ? receipt.digest === revision.digest : receipt.frame === revision.plan.edit.frame) &&
    receipt.pageId === revision.request.pageId, 'invalid-review')
  if (Array.isArray(revision.plan.edit)) {
    check(digest(readPrivate(join(dir, 'comparison.html'))) === receipt.comparisonHash, 'invalid-review')
  }
  const after = loadSample(revision, name, receipt.afterHash)
  const proof = compareObservation(revision, restore(revision), after, receipt.viewportBaseline,
    (a, b) => compare(revision.plan.edit, a, b))
  check(Object.keys(proof).every(k => equal(receipt[k], proof[k])), 'invalid-review')
  if (Array.isArray(revision.plan.edit)) {
    check(digest(comparisonHTML(revision.plan.edit, after.data, proof.comparisons)) === receipt.comparisonHash, 'invalid-review')
  }
  const { ctx } = baseline(root, revision.plan.parentOperation, revision.plan.baseline, resolvePaths)
  checkBinding(revision.plan.binding, ctx.plan.binding)
  return { ctx, request: revision.request, data: after.data, pngs: after.pngs, reviewHash: hash(receipt) }
}

function selected(base, frame) {
  check(typeof frame === 'string', 'invalid-selection')
  const ids = frame.split(',')
  check(ids.length && ids.length <= 8 && new Set(ids).size === ids.length, 'invalid-selection')
  return ids.map(source => {
    const k = base.request.frameIds.indexOf(source)
    const f = base.data.frames[k]
    check(f && f.id === source, 'wrong-frame')
    const root = f.layers[0]
    check(!root.locked && root.visible !== false && !root.rotation && f.width > 0 && f.height > 0 &&
      f.layers.every(n => !n.hasMissingFont), 'unsafe-target')
    assertDecodable(base.pngs[k])
    return { source, name: f.name, width: f.width, height: f.height, layerHash: hash(f), pngHash: digest(base.pngs[k]) }
  })
}

function target(base, destination, newPage, registered = base.ctx.registered) {
  const { ctx, data } = base
  const pages = [...ctx.index.pages, ...registered]
  if (newPage !== undefined) {
    check(destination === undefined && typeof newPage === 'string' && newPage.trim() === newPage &&
      newPage.length && newPage.length <= 160 && !/[\x00-\x1f\x7f]/.test(newPage), 'invalid-destination')
    check(newPage !== data.pageName && !pages.some(p => p.name === newPage), 'destination-exists')
    return { create: true, id: null, name: newPage }
  }
  const page = pages.find(p => p.id === destination) ?? sharedDestination(ctx, destination)
  const baseSource = ctx.plan.sources ? ctx.plan.sources.some(pin => pin.path[0].id === destination) :
    ctx.plan.referenceId !== null
  check(page && (page.id !== ctx.index.pageId || baseSource || (ctx.plan.appendTo && ctx.plan.referenceId === null)) && page.id !== data.pageId, 'invalid-destination')
  return { create: false, id: page.id, name: page.name }
}

function assertResolved(ctx) {
  const history = promotionHistory(ctx.paths, ctx.plan.parentOperation)
  check(!history.unresolved.length, 'pending-promotion')
  check(equal(history.registered, ctx.plan.registered), 'index-changed')
}

const observe = (ctx, runtime) => dispatch(ctx, { ...runtime, request: ctx.request,
  prepare: undefined, source: undefined, grant: undefined })

export async function previewPromotion(root, input, runtime) {
  const { from, baseline: name } = input
  const base = reviewed(root, from, name)
  const { ctx, request, data } = base
  if (input.binding !== undefined) checkBinding(input.binding, ctx.plan.binding)
  const destination = target(base, input.destination, input.newPage)
  const { title, page, referenceId, binding } = ctx.plan
  const plan = { action: 'promote', version: 1, operation: randomUUID(), effect: 'append-editable-copies',
    ...(binding && { binding }),
    parentOperation: ctx.plan.operation, parentDigest: ctx.digest, from, baseline: name,
    reviewHash: base.reviewHash, title, page, pageId: request.pageId, referenceId, order: data.order,
    ...(ctx.plan.appendTo && { appendTo: ctx.plan.appendTo }),
    ...(ctx.plan.independentPage && { independentIndexHash: ctx.plan.indexHash }),
    ...(ctx.plan.derive && { derive: true }),
    ...(ctx.plan.sources && { sources: ctx.plan.sources }),
    registered: ctx.registered, picks: selected(base, input.frame), destination }
  const job = { ...ctx, plan, request, approved: base }
  assertResolved(job)
  let prior = null
  if (!destination.create) {
    const live = await observe(job, runtime)
    const current = sample(job, live)
    checkCapacity(job, live)
    if (binding) checkBinding(ready(root).binding, binding)
    checkSelection(job, current)
    prior = current.scope.destination
    if (![...ctx.index.pages, ...ctx.registered].some(p => p.id === destination.id)) {
      check(sharedDestination(ctx, destination.id, prior), 'invalid-destination')
    }
  }
  const { frames } = destinationFrames(prior)
  destination.hash = hash(prior)
  destination.order = frames.map(f => f.id)
  plan.picks = placement(frames, plan.picks)
  plan.expiresAt = new Date(Date.now() + 15 * 60000).toISOString()
  const dir = join(privateDir(join(ctx.paths.base, 'promotions'), true), plan.operation)
  mkdirSync(dir, { mode: 0o700 })
  const result = { plan, digest: hash(plan) }
  if (prior) once(dir, 'destination.json', JSON.stringify(prior) + '\n')
  once(dir, 'plan.json', result)
  return result
}

function proposal(paths, operation) {
  check(uuid(operation), 'invalid-operation')
  const dir = privateDir(join(privateDir(join(paths.base, 'promotions')), operation))
  const { plan, digest } = read(join(dir, 'plan.json'))
  check(plan.operation === operation && plan.action === 'promote' && plan.version === 1 &&
    hash(plan) === digest, 'plan-changed')
  checkBinding(plan.binding, paths.binding)
  return { plan, digest, dir }
}

export function loadPromotion(root, operation, resolvePaths = ready) {
  const { plan, digest, dir } = proposal(resolvePaths(root), operation)
  const base = reviewed(root, plan.from, plan.baseline, resolvePaths)
  const { ctx, request } = base
  checkBinding(plan.binding, ctx.plan.binding)
  const dest = plan.destination
  // Reconstruct the original destination even during recovery, when a
  // successfully created page may already be in the current registry.
  const spec = target(base, dest.create ? undefined : dest.id, dest.create ? dest.name : undefined, plan.registered)
  const prior = dest.create ? null : read(join(dir, 'destination.json'))
  if (!dest.create && ![...ctx.index.pages, ...plan.registered].some(p => p.id === dest.id)) {
    check(sharedDestination(ctx, dest.id, prior, true), 'invalid-destination')
  }
  const { frames } = destinationFrames(prior)
  const picks = selected(base, plan.picks.map(p => p.source).join(','))
  check(plan.effect === 'append-editable-copies' &&
    ctx.digest === plan.parentDigest && ctx.plan.operation === plan.parentOperation &&
    plan.reviewHash === base.reviewHash && plan.title === ctx.plan.title && plan.page === ctx.plan.page &&
    plan.referenceId === ctx.plan.referenceId && plan.pageId === request.pageId && equal(plan.order, base.data.order) &&
    plan.independentIndexHash === (ctx.plan.independentPage ? ctx.plan.indexHash : undefined) &&
    plan.appendTo === ctx.plan.appendTo && plan.derive === ctx.plan.derive && equal(plan.sources, ctx.plan.sources) &&
    equal(dest, { ...spec, hash: hash(prior), order: frames.map(f => f.id) }) &&
    equal(placement(frames, picks), plan.picks), 'plan-changed')
  return { ...ctx, plan, digest, dir, request, approved: base, registered: plan.registered }
}

function prepare(ctx, result, persist = true) {
  const before = sample(ctx, result)
  checkSelection(ctx, before)
  checkCapacity(ctx, result)
  check(!ctx.plan.destination.create || before.scope.destination === null, 'destination-exists')
  checkDestination(ctx, before.scope.destination)
  assertResolved(ctx)
  if (persist) {
    for (const pick of ctx.plan.picks) {
      const i = ctx.request.frameIds.indexOf(pick.source)
      if (hash(before.data.frames[i]) !== pick.layerHash) once(ctx.dir, 'approved-' + (i + 1) + '.json', ctx.approved.data.frames[i])
      if (digest(before.pngs[i]) !== pick.pngHash) once(ctx.dir, 'approved-' + (i + 1) + '.png', ctx.approved.pngs[i])
    }
    return save(join(ctx.dir, 'before'), before)
  }
}

export async function preflightPromotion(root, operation, runtime) {
  const ctx = loadPromotion(root, operation)
  assertResolved(ctx)
  return preflightPrepared(ctx, runtime, prepare)
}

export function promotionStatus(root, operation) {
  // A local status check must work while a Desktop worker owns the bridge.
  const browser = browserHome(root)
  if (browser) check(browser.binding, 'browser-target-required')
  const { dir, digest, plan } = proposal(browser ?? { base: privateDir(root) }, operation)
  const row = inspect(root, operation)
  const { status, issued, acknowledged, interruption, latestAttempt, next } = row
  check(row.action === 'promote', row.reason ?? 'wrong-operation-kind')
  // Recover specific receipt and checkpoint diagnostics for damaged journals.
  const receipt = status === 'verified' || (status === 'damaged' && existsSync(join(dir, 'verified.json')))
  const verified = receipt ? promotionReceipt(dir, plan, digest) : undefined
  check(status !== 'damaged', row.reason)
  return { operation, status, digest, destination: verified?.destination ?? plan.destination, directory: dir,
    issued, acknowledged, attention: needsAttention(row), next,
    ...(row.execution && { execution: row.execution, rendering: row.rendering }),
    ...(row.restriction && { restriction: row.restriction, differences: row.differences }),
    ...(latestAttempt && { latestAttempt }),
    ...(interruption && { interruption: { operation, ...interruption } }),
    ...(verified ? { verified } : {}) }
}

async function observation(ctx, root, runtime, before, prior, acknowledged) {
  const result = await observe(ctx, runtime)
  if (ctx.plan.binding) checkBinding(ready(root).binding, ctx.plan.binding)
  if (!acknowledged && nonExecution(ctx.dir, ctx.plan)) return { stopped: true }
  const after = observedHistory(ctx, sample(ctx, result))
  const directory = join(ctx.dir, 'after-' + randomUUID())
  const afterHash = save(directory, after)
  if (!acknowledged && !prior) {
    const stopped = resolveUnused(ctx, before, after, basename(directory))
    if (stopped) return { stopped }
    check(!existsSync(join(ctx.dir, 'refusal.json')), 'protected-state-changed')
  }
  const changes = compareObservation(ctx, before, after, prior,
    (a, b) => comparePromotion(ctx, a, b, { reportMismatch: true }))
  const ids = changes.copies.map(({ source, copy }) => ({ source, copy }))
  const expected = { destination: changes.destination, copies: ids }
  if (acknowledged) {
    check(equal(read(join(ctx.dir, 'promoted.json')), expected), 'confirmation-mismatch')
  }
  if (ctx.plan.binding) browserProof(ctx.dir, ctx.plan, read(join(ctx.dir, 'issued.json')), expected)
  return { after, changes, directory, afterHash }
}

export async function reconcile(root, operation, runtime, prior = viewportBaseline(inspect(root, operation))) {
  const ctx = loadPromotion(root, operation)
  check(existsSync(join(ctx.dir, 'issued.json')), 'promotion-not-issued')
  const resolved = { status: 'not-executed', action: 'promote', operation, execution: 'not-executed',
    replayed: false, next: 'This permit is spent. To promote the master, prepare a new proposal from a fresh review.' }
  if (nonExecution(ctx.dir, ctx.plan)) return resolved
  const before = restore(ctx)
  const acknowledged = existsSync(join(ctx.dir, 'promoted.json'))
  prepareHistory(ctx, prior)
  const first = await observation(ctx, root, runtime, before, prior, acknowledged)
  if (first.stopped) return resolved
  let observed = first, renderCheck
  if (needsConfirmation(first.changes)) {
    // Only another observation, never a second writer. An exact fresh
    // result can recover a transient mismatch. Any non-exact result must
    // be independently reproducible with all protected data intact.
    observed = await observation(ctx, root, runtime, before, prior, acknowledged)
    check(!observed.stopped && equal(first.changes.destination, observed.changes.destination) &&
      equal(first.changes.copies.map(c => c.copy), observed.changes.copies.map(c => c.copy)), 'confirmation-mismatch')
    if (needsConfirmation(observed.changes)) {
      check(acknowledged || !observed.changes.copies.some(c => c.pixelChanges), 'promotion-unconfirmed')
      confirmPair(first, observed)
      renderCheck = [first, observed].map(({ directory, afterHash }) => ({ receipt: basename(directory), afterHash }))
      if (observed.changes.copies.some(c => c.renderEvidence?.classification === 'mismatch')) {
        const failure = new Error('copy-pixels-mismatch')
        if (!prior && !existsSync(join(ctx.dir, 'verified.json'))) failure.renderCheck = renderCheck
        throw failure
      }
    }
  }
  const { after, changes, directory, afterHash } = observed
  const { pngs } = destinationFrames(after.scope.destination)
  const copies = changes.copies.map(({ mapping, ...c }, i) => {
    const png = 'copy-' + (i + 1) + '.png'
    const map = 'mapping-' + (i + 1) + '.json'
    once(directory, png, pngs[changes.previousEntries + i])
    once(directory, map, mapping)
    return { ...c, png, map }
  })
  const report = { status: 'verified', operation, digest: ctx.digest, at: stamp(), directory, afterHash,
    execution: 'confirmed', rendering: copies.some(c => c.pixelChanges) ? 'bounded-edge' : 'exact',
    ...(renderCheck && { renderCheck }),
    ...(after.history && { verifiedHistory:after.history.steps }),
    ...(first !== observed && { recovery: { mode: 'read-only', observations: 2, replayed: false } }),
    ...(ctx.plan.binding && { binding: ctx.plan.binding, browserObservation: browserObservation(ctx) }),
    parentOperation: ctx.plan.parentOperation, from: ctx.plan.from, baseline: ctx.plan.baseline,
    beforeDirectory: join(ctx.dir, 'before'), acknowledged, ...changes, copies }
  once(directory, 'verified.json', report)
  // Keep the first successful observation as the durable outcome. Later
  // readbacks cannot silently replace the original journal.
  if (!existsSync(join(ctx.dir, 'verified.json'))) once(ctx.dir, 'verified.json', report)
  return report
}

export async function applyPromotion(root, operation, grant, runtime) {
  const ctx = loadPromotion(root, operation)
  return writeAttempt(ctx, grant, () => loadPromotion(root, operation), async permission => {
    assertResolved(ctx)
    await dispatch(ctx, { ...runtime, grant: permission, request: ctx.request, source: undefined,
      prepare: (result, persist) => prepare(ctx, result, persist) })
    return await reconcile(root, operation, runtime, null)
  }, runtime)
}
