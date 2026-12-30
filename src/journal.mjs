// These queries use only the private journal. In particular, do not call
// ready() or paths() here. An interrupted worker may still own the bridge.
import { lstatSync, readdirSync } from 'node:fs'
import { win32, dirname, join } from 'node:path'
import { readPrivate, tracePrivateReads, unchangedPrivateReads } from './private-platform.mjs'
import { isDeepStrictEqual as equal } from 'node:util'
import { receiptLimit } from './evidence-limits.mjs'
import { check } from './commands.mjs'
import { privateDir, digest } from './local.mjs'
import { validReferenceMode, appendDependencies, uuid, promotionReceipt, read, sourcePins, sourceSummary, verifiedRead } from './plan.mjs'
import { inkReceipts, inspectInkReview, independentOfDraft, paintFailure } from './ink-review.mjs'
import { derivationReview } from './derivation-history.mjs'
import { checkClaims, derivationSummary } from './derive-proof.mjs'
import { layoutProperties, editValue } from './layout-plan.mjs'
import { comparisonHTML, expectedRevision } from './layout-report.mjs'
import { compareScope, protectedInk } from './verify-copy.mjs'
import { reviewedSnapshot, compare, compareObservation, documentViews, loadSample, restore, referenceFile, validView, verifiedWriterView, viewChanges } from './revision-evidence.mjs'
import { diagnosticFields } from './one-shot.mjs'
import { appendHold } from './append-hold.mjs'
import { observedResult } from './observed-append.mjs'
import { proof as browserProof } from './browser-proof.mjs'
import { sameDestination, checkAppend, destinationFrames } from './destination.mjs'
import { sameRaster } from './pixel-diff.mjs'
import { renderProof, independentOfPromotion } from './promotion-evidence.mjs'
import { verifyReferenceChanges } from './reference-ink.mjs'
import { pageHistory, historicalSample, advanceDestination } from './page-history.mjs'
import { unavailableRead } from './observation.mjs'
import { kinds } from './outcomes.mjs'
import { nonExecution, validateRefusal } from './non-execution.mjs'

const hash = data => digest(JSON.stringify(data))
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const node = id => typeof id === 'string' && /^\d+:\d+$/.test(id)
const fileHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const stamp = value => typeof value === 'string' && new Date(value).toISOString() === value
const later = (a, b) => (a.at ?? '').localeCompare(b.at ?? '')
const valid = condition => check(condition, 'invalid-journal')

// Do not trust arbitrary text in an imported or damaged journal. Old receipts
// lack a stage. An issued permission alone cannot identify which API failed.
const reasons = new Set(`
  plugin-task-failed verification-failed local-operation-failed local-permission-denied
  operation-cancelled approval-expired pairing-cancelled pairing-deferred pairing-failed payload-too-large
  authorization-expired authorization-changed authorization-busy invalid-authorization outside-authorization-scope manual-approval-required
  bridge-timeout bridge-disconnected bridge-busy bridge-changed bridge-not-idle
  desktop-context-lost desktop-timeout desktop-check-timeout desktop-closed
  route-owner-busy route-owner-unavailable route-view-busy route-unavailable route-editor-unavailable route-target-unconfirmed route-restore-unconfirmed other-desktop editor-off-space accessibility-incomplete
  document-mismatch context-changed dispatch-interrupted pair-start-interrupted editor-not-ready menu-busy
  browser-disconnected browser-context-changed browser-target-required browser-duplicate-tab
  browser-api-unavailable browser-editor-active browser-file-missing browser-sign-in-required
  browser-command-refused browser-markers-unavailable browser-capability-missing browser-timeout
  browser-font-unavailable backend-target-mismatch browser-busy browser-owner-stopped browser-owner-outdated
  inactive-window-required inactive-target-required figma-foreground figma-hidden window-minimized
  ambiguous-window target-ambiguous-or-unselected tab-unavailable editor-key-unavailable
  pairing-notification-unavailable background-pairing-unavailable background-plugin-unconfirmed
  accessibility-required expected-one-figma swift-helper-unavailable
  swift-toolchain-unavailable swift-build-failed swift-build-timeout swift-cache-unsafe
  recipe-runtime-failed recipe-runtime-timeout recipe-runtime-stalled recipe-runtime-limit invalid-recipe-turn
  helper-unavailable helper-interrupted helper-disconnected unexpected-bridge-message
  stale-baseline permit-expired reference-changed reference-render-changed index-changed scope-changed
  wrong-draft draft-changed draft-not-found draft-ambiguous draft-checkpoint-missing
  draft-checkpoint-invalid invalid-draft-frames invalid-order placement-failed invalid-creation
  creation-unconfirmed destination-exists destination-changed invalid-destination destination-full
  invalid-derivation invalid-derivation-source incomplete-derivation derivation-target-mismatch
  derivation-overlap placement-uncertain render-limit render-unavailable render-difference copy-bounds-mismatch copy-transform-mismatch copy-layer-mismatch
  copy-scope-mismatch copy-id-mismatch copy-instance-path-mismatch copy-id-reused copy-override-unmapped copy-parent-mismatch
  stale-source stale-target locked-target unsafe-target edit-mismatch edit-unconfirmed
  unexpected-layer-change unexpected-pixel-change no-visible-change control-render-changed
  before-evidence-changed protected-state-changed protected-reference promotion-not-observed promotion-unconfirmed
  prior-entries-changed unexpected-copy-count unexpected-copy copy-pixels-mismatch
  confirmation-mismatch pending-promotion invalid-promotion-history record-readback-failed
  destination-stamp-mismatch invalid-placement invalid-text-width invalid-view unexpected-ink-bounds
  target-exceeds-frame unsupported-before-render invalid-review review-changed invalid-reference
  bridge-home-mismatch bridge-registration-ambiguous bridge-registration-unverified
  invalid-task wrong-frame unsafe-text plan-changed bridge-registration-required init-required
  unsafe-bridge-file unsafe-private-directory unsafe-private-file different-manifest different-plugin
  desktop-busy desktop-check-busy desktop-check-limit desktop-check-cancelled
  background-bridge-unavailable reporting-unknown reporting-unavailable reporting-restore-failed
  independent-approval-required arming-failed helper-changed
  invalid-continuation session-reconnecting author-session-expired author-session-mismatch
`.trim().split(/\s+/))

function outcome(record, plan, allowed) {
  valid(record.operation === plan.operation && stamp(record.at) && allowed.includes(record.status))
  const event = { status: record.status, at: record.at }
  if (record.receipt !== undefined || record.receiptHash !== undefined) {
    const prefix = plan.action === 'explore' ? 'review-' : 'after-'
    valid(record.status === 'verified' && typeof record.receipt === 'string' &&
      record.receipt.startsWith(prefix) && uuid(record.receipt.slice(prefix.length)) &&
      typeof record.receiptHash === 'string' && /^[a-f0-9]{64}$/.test(record.receiptHash))
    event.receipt = record.receipt
    event.receiptHash = record.receiptHash
  }
  if (record.status === 'verified' && record.viewportChangedSinceWrite === true) {
    event.viewportChangedSinceWrite = true
  }
  if (record.status === 'verified' && record.pageChangedSinceWrite === true) event.pageChangedSinceWrite = true
  if (record.status === 'verified' && record.selectionChangedSinceWrite === true) event.selectionChangedSinceWrite = true
  if (record.status !== 'verified') {
    event.reason = reasons.has(record.reason) ? record.reason : 'unknown-failure'
    event.stage = null
    Object.assign(event, diagnosticFields(record))
    if (record.inkReview !== undefined) {
      valid(plan.action === 'explore' && plan.derive && record.status === 'created-unverified' &&
        paintFailure(event.reason) && event.role === 'observer' && event.stage === 'verify')
      event.inkReview = inkReceipts(record.inkReview)
    }
    if (record.recheckCapture !== undefined) {
      const { receipt, afterHash } = record.recheckCapture
      valid(plan.action === 'revise' && event.role === 'observer' && event.stage === 'verify' &&
        ['edit-mismatch', 'unexpected-layer-change', 'unexpected-pixel-change', 'no-visible-change'].includes(event.reason) &&
        typeof receipt === 'string' && receipt.startsWith('after-') && uuid(receipt.slice(6)) &&
        typeof afterHash === 'string' && /^[a-f0-9]{64}$/.test(afterHash))
      event.recheckCapture = { receipt, afterHash }
    }
    if (record.renderCheck !== undefined) {
      valid(plan.action === 'promote' && event.reason === 'copy-pixels-mismatch' &&
        event.stage === 'verify' && event.role === 'observer' && Array.isArray(record.renderCheck) &&
        record.renderCheck.length === 2)
      event.renderCheck = record.renderCheck.map(({ receipt, afterHash }) => {
        valid(typeof receipt === 'string' && receipt.startsWith('after-') && uuid(receipt.slice(6)) &&
          typeof afterHash === 'string' && /^[a-f0-9]{64}$/.test(afterHash))
        return { receipt, afterHash }
      })
    }
    if (record.assignments !== undefined) {
      valid(plan.action === 'revise' && Array.isArray(plan.edit) && Array.isArray(record.assignments) &&
        record.assignments.length === plan.edit.length)
      event.assignments = plan.edit.map(({ frame, node, property }, i) => {
        const observed = record.assignments[i]
        valid(observed.frame === frame && observed.node === node && observed.property === property &&
          ['applied','untouched','ambiguous'].includes(observed.state))
        return { frame, node, property, state: observed.state }
      })
    }
  }
  return event
}

// Never follow an absolute path from a receipt. The same checks work when a
// journal has been copied to a different owner-only archive.
function checkFile(dir, name, sha, size) {
  const path = join(dir, name)
  const bytes = readPrivate(path, 'invalid-journal', receiptLimit(name))
  valid((size === undefined || size === bytes.length) && digest(bytes) === sha)
  return bytes
}

function capture(dir, expected, plan) {
  const files = read(join(dir, 'files.json'))
  valid(hash(files) === expected)
  const names = ['layers.json', ...plan.order.map((_, i) => 'frame-' + (i + 1) + '.png')]
  const scope = JSON.parse(checkFile(dir, 'scope.json', files['scope.json']))
  if (files['history.json']) checkFile(dir,'history.json',files['history.json'])
  if (files['reference-changes.json']) {
    const changes = JSON.parse(checkFile(dir,'reference-changes.json',files['reference-changes.json']))
    verifyReferenceChanges({ paths:{ base:join(dir,'../../..') }, plan, reference:scope.reference },
      changes, i => checkFile(dir,referenceFile(i),files[referenceFile(i)]).toString('base64'))
  }
  if (plan.sources !== undefined) {
    const { reference, parentOperation } = scope
    valid(parentOperation === plan.parentOperation && reference?.kind === 'sources' &&
      equal(sourcePins(reference), plan.sources))
    plan.sources.forEach((_, i) => names.push(referenceFile(i)))
  } else if (plan.referenceId !== null) names.push('reference.png')
  for (const name of names) checkFile(dir, name, files[name])
  if (plan.referenceId === null) {
    const { index, reference } = scope
    const protectedIndex = plan.appendTo ? index.pages.some(p => p.id === plan.appendTo && p.name === plan.page) :
      plan.independentIndexHash !== undefined ? hash(index) === plan.independentIndexHash :
      index.pages.length === 1 && index.pageId === index.pages[0].id && index.children.length === 0
    valid(reference === null && protectedIndex && !Object.hasOwn(files, 'reference.png') && !stat(join(dir, 'reference.png')))
  }
  return scope
}

function checkDraft(plan, creation) {
  checkClaims(plan, creation)
  const { pageId, frameIds, order } = creation
  if (plan.appendTo) valid(Array.isArray(creation.members) && creation.members.every(node) &&
    new Set(creation.members).size === creation.members.length &&
    equal(creation.members.filter(id => frameIds.includes(id)), order))
  valid(node(pageId) && (!plan.appendTo || pageId === plan.appendTo) && Array.isArray(frameIds) && frameIds.length > 0 && frameIds.length <= 8 &&
    frameIds.every(node) && new Set([pageId, ...frameIds]).size === frameIds.length + 1 &&
    equal(order, plan.options.reverse ? frameIds.slice().reverse() : frameIds))
}

function checkReview(dir, report, plan, creation) {
  valid(equal(report.sources, sourceSummary(plan)))
  valid(report.derivedAfter === undefined || (plan.derive && uuid(report.derivedAfter)))
  if (!plan.derive) valid(report.derivations === undefined && !report.files['derivation.json'])
  valid(creation && report.page === plan.page && report.pageId === creation.pageId &&
    equal(report.order, creation.order) && equal(report.frames.map(f => f.id), creation.frameIds))
  function file(name) {
    const entry = report.files[name]
    valid(Number.isSafeInteger(entry.bytes))
    return checkFile(dir, name, entry.sha256, entry.bytes)
  }
  if (report.roundedReferenceInk || report.files['reference-changes.json']) {
    const base = join(dir,'../../..')
    const { data:reference } = verifiedRead(base,plan.reference,['layers','sources'])
    const ids = verifyReferenceChanges({ paths:{ base }, plan, digest:hash(plan), reference },
      JSON.parse(file('reference-changes.json')))
    valid(equal(ids, report.roundedReferenceInk))
  }
  const layers = file('layers.json')
  const pngs = report.frames.map((_, i) => file('frame-' + (i + 1) + '.png'))
  if (plan.derive) {
    // Reconstruct from the pinned source and the checked layers. Merely
    // replacing a map and updating its file hash cannot change provenance.
    const base = join(dir, '../../..')
    const { record, data: reference } = verifiedRead(base, plan.reference, ['sources'])
    valid(record.request.native && hash(reference) === plan.referenceHash && equal(sourcePins(reference), plan.sources))
    const ctx = { paths: { base }, dir: dirname(dir), plan, digest: hash(plan), reference }
    const diagnostics = {}
    const { proof } = derivationReview(ctx, creation, JSON.parse(layers), { derivedAfter: report.derivedAfter, pngs, diagnostics })
    valid(equal(JSON.parse(file('derivation.json')), proof) && equal(report.derivations, derivationSummary(proof)))
    return diagnostics.roundedBounds
  }
}

// Reconstruct the view claim from both pinned captures. A change of view
// before the first observation requires independent evidence from the writer.
// Later rechecks may refer directly to that first receipt, never to each other.
function checkView(ctx, report, before, after, documentResident) {
  if (documentResident) {
    const expected = documentViews(ctx, before, after, report.acknowledged)
    for (const field of ['viewUnchanged', 'writerViewHash', 'viewChangedDuringWrite', 'viewDuringWriteUnknown',
      'pageChangedSinceWrite', 'selectionChangedSinceWrite', 'viewportChangedSinceWrite']) {
      valid(report[field] === expected[field])
    }
    return
  }
  valid(report.viewChangedDuringWrite === undefined && report.viewDuringWriteUnknown === undefined)
  const changed = !equal(before, after)
  if (changed) valid(validView(before) && validView(after) && (!before.bounds || after.bounds))
  const delta = viewChanges(before, after)
  valid(report.pageChangedSinceWrite === delta.pageChangedSinceWrite &&
    report.selectionChangedSinceWrite === delta.selectionChangedSinceWrite)
  const later = report.viewportBaseline !== undefined
  valid(report.viewportChangedSinceWrite === (later && delta.pageChangedSinceWrite ? true : delta.viewportChangedSinceWrite))
  if (later) {
    valid(changed && report.viewUnchanged === false &&
      typeof report.viewportBaseline === 'string' && report.writerViewHash === undefined)
  } else if (changed) {
    valid(report.acknowledged && report.viewUnchanged === false &&
      report.writerViewHash === verifiedWriterView(ctx, before))
  } else valid(report.writerViewHash === undefined && report.viewUnchanged !== false)
}

function verification(dir, entries, proposal, issued, ack, recovered, receipts) {
  const { plan } = proposal
  const drawing = plan.action === 'explore'
  const promotion = plan.action === 'promote'
  const prefix = drawing ? 'review-' : 'after-'
  const reports = []
  const strictViews = new Set(), baselines = new Set()
  const beforeScope = issued && !drawing && capture(privateDir(join(dir, 'before')), issued.before, plan)
  // A promotion has one durable outcome, even if it was reconciled again.
  if (promotion && !entries.has('verified.json')) return
  const durable = promotion ? promotionReceipt(dir, plan, proposal.digest) : null
  let observedAt
  for (const name of entries) {
    if (!name.startsWith(prefix) || !uuid(name.slice(prefix.length))) continue
    const folder = privateDir(join(dir, name))
    if (!stat(join(folder, 'verified.json'))) continue // interrupted capture
    const report = read(join(folder, 'verified.json'))
    valid(equal(report.binding, plan.binding))
    if (drawing && plan.binding) valid(uuid(issued?.checkpoint) && report.checkpoint === issued.checkpoint &&
      typeof report.instance === 'string' && report.instance.length > 0)
    valid(issued && report.operation === plan.operation && report.status === 'verified' &&
      stamp(report.at) && win32.basename(report.directory) === name && report.referenceUnchanged === true)
    // All receipts must pass the checks below before the caller uses this map.
    receipts.set(name, { at: report.at, hash: hash(report) })
    let variance = false
    if (drawing) {
      valid(report.acknowledged === undefined ? ack : report.acknowledged === Boolean(ack))
      variance = checkReview(folder, report, plan, ack ?? recovered) || report.roundedReferenceInk?.length
    } else {
      valid(report.parentOperation === plan.parentOperation && report.acknowledged === Boolean(ack))
      const afterScope = capture(folder, report.afterHash, plan)
      checkView({ dir, plan }, report, beforeScope.view, afterScope.view, issued.documentResident === true)
      if (report.viewportBaseline !== undefined) baselines.add(report.viewportBaseline)
      else if (issued.documentResident || report.viewUnchanged === true || report.writerViewHash) strictViews.add(name)
      if (promotion) {
        valid(report.digest === proposal.digest && equal(report.copies.map(c => c.source), plan.picks.map(p => p.source)))
        if (ack) valid(equal(ack, { destination: report.destination,
          copies: report.copies.map(({ source, copy }) => ({ source, copy })) }))
        if (report.renderCheck || report.roundedSiblingInk || report.roundedSourceInk || report.roundedPriorInk ||
            report.copies.some(c => c.pixelChanges || c.renderEvidence || c.roundedShapeInk)) {
          const checked = renderProof(dir, plan, ack, beforeScope, report.renderCheck, report.viewportBaseline)
          valid(report.rendering === (checked.copies.some(c => c.pixelChanges) ? 'bounded-edge' : 'exact') &&
            equal(checked.roundedSiblingInk, report.roundedSiblingInk) &&
            equal(checked.roundedSourceInk, report.roundedSourceInk) && equal(checked.roundedPriorInk, report.roundedPriorInk) &&
            report.execution === 'confirmed' &&
            equal(report.renderCheck[1], { receipt: name, afterHash: report.afterHash }) &&
            checked.copies.every(({ mapping, ...copy }, i) => {
              const { map, png, ...saved } = report.copies[i]
              return copy.renderEvidence?.classification !== 'mismatch' && equal(copy, saved) &&
                equal(mapping, read(join(folder, 'mapping-' + (i + 1) + '.json')))
            }))
        } else valid(report.rendering === undefined || report.rendering === 'exact')
        for (const [i, c] of report.copies.entries()) checkFile(folder, 'copy-' + (i + 1) + '.png', c.pngHash)
        if (equal(report.destination, durable.destination) && equal(report.copies, durable.copies) &&
            (!observedAt || report.at > observedAt)) observedAt = report.at
        if (!equal(report, durable)) continue
        variance = report.roundedSiblingInk?.length || report.roundedSourceInk?.length || report.roundedPriorInk?.length || report.copies.some(c =>
          c.pixelChanges || c.roundedVectorInk?.length || c.roundedShapeInk?.length || c.paintReview?.length)
      } else if (Array.isArray(plan.edit)) {
        valid(report.pageId === plan.pageId && report.digest === proposal.digest && report.matchedOriginalReview)
        checkFile(folder, 'comparison.html', report.comparisonHash)
        // Reproduce the full proof offline from the two hash-checked captures.
        const { index, reference } = beforeScope
        const frameIds = read(join(dir, 'before', 'layers.json')).frames.map(f => f.id)
        const ctx = { dir, plan, index, reference, request: { frameIds } }
        const before = restore(ctx)
        const after = loadSample(ctx, name, report.afterHash)
        const proof = compareObservation(ctx, before, after, report.viewportBaseline,
          (a, b) => compare(plan.edit, a, b))
        valid(Object.keys(proof).every(key => equal(proof[key], report[key])))
        valid(digest(comparisonHTML(plan.edit, after.data, proof.comparisons)) === report.comparisonHash)
      } else {
        const change = plan.edit
        valid(report.pageId === plan.pageId && report.frame === change.frame && report.node === change.node &&
          report.property === change.property && report.before === change.before && report.after === change.value)
      }
    }
    if (!promotion && !drawing && report.rendering !== undefined) {
      if (report.roundedReviewInk || Array.isArray(plan.edit)) {
        const reviewed = reviewedSnapshot(dirname(dirname(dir)), plan)
        const before = restore({ dir, plan, index: beforeScope.index, reference: beforeScope.reference,
          request: { frameIds: reviewed.data.frames.map(f => f.id) } })
        const ids = protectedInk(reviewed.data, before.data, reviewed.pngs, before.pngs, 'invalid-journal')
        valid(report.matchedOriginalReview === true && equal(ids.length ? ids : undefined, report.roundedReviewInk))
      }
      variance = report.roundedSiblingInk?.length || report.roundedControlInk?.length || report.roundedReviewInk?.length
      const counts = report.comparisons?.map(c => c.pixels.changedPixels) ?? [report.pixels.changedPixels]
      valid(report.rendering === (counts.every(Boolean) ? 'changed' : counts.some(Boolean) ? 'partly-unchanged' : 'unchanged'))
      if (!Array.isArray(plan.edit)) {
        const { index, reference } = beforeScope
        const ctx = { dir, plan, index, reference, request: { frameIds: plan.order } }
        const recalculated = compareObservation(ctx, restore(ctx), loadSample(ctx, name, report.afterHash),
          report.viewportBaseline, (a, b) => compare(plan.edit, a, b))
        valid(Object.keys(recalculated).every(key => equal(recalculated[key], report[key])))
      }
    }
    reports.push({ at: report.at, receipt: name,
      ...(variance && { observedVariance:true }),
      ...(drawing && report.derivations?.some(p => p.paintReview?.renderEvidence) && { rendering:'bounded-edge' }),
      ...(plan.action === 'revise' && report.rendering && { rendering: report.rendering }),
      ...(promotion && { rendering: report.rendering ?? 'exact' }),
      ...(!drawing && report.viewChangedDuringWrite && { viewChangedDuringWrite: true }),
      ...(!drawing && report.viewDuringWriteUnknown && { viewDuringWriteUnknown: true }),
      ...(!drawing && report.pageChangedSinceWrite && { pageChangedSinceWrite: true }),
      ...(!drawing && report.selectionChangedSinceWrite && { selectionChangedSinceWrite: true }),
      ...(!drawing && report.viewportChangedSinceWrite && { viewportChangedSinceWrite: true }),
      ...(!drawing && report.viewportBaseline && { viewportBaseline: report.viewportBaseline }) })
  }
  for (const name of baselines) valid(strictViews.has(name))
  valid(!promotion || reports.length === 1)
  if (promotion && observedAt > durable.at) reports[0].observedAt = observedAt
  return reports.sort(later).at(-1)
}

function validateAcknowledgment(plan, ack) {
  if (plan.action === 'explore') return checkDraft(plan, ack)
  if (plan.action === 'revise') {
    valid(equal(ack, expectedRevision(plan.edit)))
  } else valid(ack.destination.name === plan.destination.name && node(ack.destination.id) &&
    (plan.destination.create || ack.destination.id === plan.destination.id) &&
    equal(ack.copies.map(c => c.source), plan.picks.map(p => p.source)) && ack.copies.every(c => node(c.copy)))
}

function checkAttempts(attempts, receipts) {
  let failure
  for (const event of attempts) {
    if (event.status !== 'verified') {
      if (!unavailableRead(event)) failure = event.at
      continue
    }
    // Legacy successes had no pointer. They can only clear an earlier
    // failure with evidence captured after it and before the success.
    const fresh = proof => proof.at <= event.at && (!failure || proof.at > failure)
    if (event.receipt) {
      const proof = receipts.get(event.receipt)
      valid(proof && proof.hash === event.receiptHash && fresh(proof))
    } else valid([...receipts.values()].some(fresh))
  }
}

function failedRecheck(row) {
  const event = row.lastConflict ?? row.latestAttempt
  return event && event.status !== 'verified' && !unavailableRead(event) &&
    (!row.verifiedAt || event.at >= row.verifiedAt)
}

function guidance(row) {
  if (row.status === 'not-executed') return 'The unused permit is spent. A fresh proposal can proceed. Never replay the original.'
  const reason = (row.lastConflict ?? row.latestAttempt ?? row.interruption)?.reason
  if (row.status !== 'verified' && row.issued && ['render-limit','render-unavailable','render-difference'].includes(reason)) {
    const why = reason === 'render-limit' ? 'Export exceeds the bounded decoder limit.' :
      reason === 'render-difference' ? 'Independent pixels disagree.' : 'Required visual evidence is unavailable.'
    return why + ' Check the evidence and reconcile read-only. Never replay the write.'
  }
  if (row.appendPageId) return 'Read page ' + row.appendPageId +
    ' with --scope children in the original document, then inspect again. Keep the document on hold if unresolved. Never replay the append.'
  if (row.heldAppend) return 'Incomplete append. Keep page ' + row.heldAppend.pageId +
    ' on hold. Use a fresh index for unrelated source-free work in this file. You can revise or promote that verified work outside the held page. Never replay the append or redirect the user to another file.'
  if (row.restriction === 'affected-designs') {
    if (row.action === 'explore' && row.disputedBounds === 0) return 'Archived measurements now agree. Reconcile read-only to confirm the current draft. Never repeat creation.'
    if (row.action === 'explore') return 'Two observations isolate painted bounds on the derived page. Keep that draft and its inputs on hold. Reconcile read-only. Never repeat creation.'
    if (row.action === 'revise') return 'A later read differs on this draft. Check the affected design before dependent edits. Never repeat the write.'
    return 'Copy confirmed. Review the render before dependent edits. Independent work may continue. Never repeat the promotion.'
  }
  if (row.status === 'verified' && !failedRecheck(row)) {
    if (row.observation === 'unavailable') {
      return 'The latest read was unavailable. The earlier verification still stands. Check live state before dependent edits.'
    }
    return 'Keep the verified receipt. No write is needed.'
  }
  if (row.issued) return 'creative-figma reconcile --operation ' + row.operation
  if (row.status === 'started') return 'Check the active worker before continuing. Do not replay this operation.'
  if (row.status === 'refused') return 'Review the refusal before preparing a new proposal.'
  return 'Check creative-figma auth status and the proposal expiry before applying. Manual mode needs operator approval.'
}

// 'before' can be saved before a permit is issued. No acknowledgement,
// checkpoint, recovery attempt or observation can exist at that point.
function postPermitEvidence(dir, files = readdirSync(dir)) {
  for (const name of files) {
    if (['created.json', 'changed.json', 'promoted.json', 'browser-proof.json',
      'writer-view.json', 'recovered.json', 'verified.json', 'refusal.json', 'absence.json', 'not-executed.json'].includes(name) ||
      /^(?:review|after|reconcile)-/.test(name)) return true
    if (name === 'interruption.json' && read(join(dir, name)).status !== 'refused') return true
  }
  return false
}

function inspectEntry({ dir, operation, action }, target) {
  const { receipt, pending } = kinds[action]
  privateDir(dir)
  const entries = new Set(readdirSync(dir))
  // Only a scoped hold can consult these pins. Do not trust dependency
  // lists supplied by the caller or infer independence from the page name.
  const inputs = () => target?.action === 'explore' && target.appendTo !== undefined
    ? appendDependencies(dirname(dirname(dir)), target) : []
  const proposal = read(join(dir, 'plan.json'))
  const { plan } = proposal
  valid(plan.action === action && plan.version === 1 && plan.operation === operation &&
    hash(plan) === proposal.digest && stamp(plan.expiresAt))
  if (plan.binding && action === 'explore') {
    const base = dirname(dirname(dir))
    const index = verifiedRead(base, plan.index, ['index']).record
    const reference = plan.reference === null ? null : verifiedRead(base, plan.reference, ['layers', 'sources']).record
    valid(equal(index.browser, plan.binding) && (!reference || equal(reference.browser, plan.binding)) &&
      hash([index, reference]) === plan.readEvidenceHash)
  }
  if (action === 'revise' && Array.isArray(plan.edit)) {
    valid(plan.effect === 'set-coordinated-properties' && plan.edit.length > 0 && plan.edit.length <= 64 &&
      plan.edit.every(e => node(e.frame) && node(e.node) && [...layoutProperties,'opacity','characters'].includes(e.property)))
  }
  valid(plan.derive === undefined || (plan.derive === true && plan.sources !== undefined))
  if (plan.sources !== undefined) {
    valid(Array.isArray(plan.sources) && plan.sources.length >= 1 && plan.sources.length <= 16 &&
      typeof plan.referenceId === 'string' && plan.referenceId === plan.sources[0].target &&
      new Set(plan.sources.map(pin => pin.target)).size === plan.sources.length)
  }
  if (action === 'explore' && (plan.blank !== undefined || plan.independentPage !== undefined || plan.referenceId === null)) {
    valid(validReferenceMode(plan) && plan.reference === null)
  }
  const get = name => {
    if (!entries.has(name + '.json')) return
    const record = read(join(dir, name + '.json'))
    valid(record && typeof record === 'object' && !Array.isArray(record))
    return record
  }
  const started = get('started')
  if (started?.authorizationMode !== undefined) valid(['manual', 'scoped', 'autonomous'].includes(started.authorizationMode))
  if (started) valid(equal(started.binding, plan.binding) && started.operation === operation && started.digest === proposal.digest && stamp(started.at))
  const issued = get('issued')
  valid(issued || !postPermitEvidence(dir, entries))
  if (issued) valid(equal(issued.binding, plan.binding) && started && issued.operation === operation && stamp(issued.at) &&
    (issued.documentResident === undefined || issued.documentResident === true && !plan.binding && action !== 'explore') &&
    Number.isSafeInteger(issued.deadline) && (!Object.hasOwn(issued, 'checkpoint') ||
      (action === 'explore' || (plan.binding && action === 'promote')) && uuid(issued.checkpoint)))
  const ack = get(receipt)
  let pinnedRoots
  if (issued && action === 'explore' && plan.appendTo) {
    valid(/^[a-f0-9]{64}$/.test(issued.appendHash))
    if (issued.siblingHash !== undefined || entries.has('siblings.json')) {
      const { roots, trees } = JSON.parse(checkFile(dir, 'siblings.json', issued.siblingHash))
      valid(hash({ roots, trees }) === issued.appendHash)
      pinnedRoots = roots
    }
  }
  if (issued?.referenceInkHash !== undefined) {
    valid(action === 'explore' && plan.referenceId !== null)
    const pins = JSON.parse(checkFile(dir,'reference-ink.json',issued.referenceInkHash))
    valid(Array.isArray(pins) && pins.length === (plan.sources?.length ?? 1))
  }
  if (issued?.refusal !== undefined) valid(uuid(issued.refusal))
  if (entries.has('refusal.json')) {
    valid(issued && !ack && !entries.has('writer-view.json') && !entries.has('browser-proof.json') &&
      !entries.has('verified.json'))
    validateRefusal(dir, plan, issued)
  }
  if (plan.binding && action !== 'revise' && (ack || entries.has('browser-proof.json'))) {
    browserProof(dir, plan, issued, ack)
  }
  if (ack) {
    valid(issued)
    validateAcknowledgment(plan, ack)
  }
  const recovered = get('recovered')
  if (recovered) {
    valid(action === 'explore' && !ack && uuid(issued?.checkpoint) && recovered.checkpoint === issued.checkpoint &&
      recovered.operation === operation && recovered.digest === proposal.digest)
    checkDraft(plan, recovered)
    if (recovered.observation) observedResult(dir,plan,issued,recovered)
  }
  const incident = get('interruption')
  const interrupted = ack ? pending : issued ? 'write-unresolved' : 'refused'
  if (incident) valid(started)
  const interruption = incident && outcome(incident, plan, [interrupted])
  const attempts = []
  for (const file of entries) {
    if (!file.startsWith('reconcile-') || !file.endsWith('.json') || !uuid(file.slice(10, -5))) continue
    valid(issued)
    // An observer can have stopped on a busy bridge before the original
    // writer acknowledged. Its earlier uncertainty remains part of history.
    attempts.push(outcome(read(join(dir, file)), plan, ['verified', 'write-unresolved', interrupted]))
  }
  // A contradiction wins same-millisecond ties over a success or outage.
  const priority = a => unavailableRead(a) ? 0 : a.status === 'verified' ? 1 : 2
  const latestAttempt = attempts.sort((a,b) => later(a,b) || priority(a) - priority(b)).at(-1)
  const receipts = new Map()
  const proof = verification(dir, entries, proposal, issued, ack, recovered, receipts)
  valid(proof || !attempts.some(a => a.status === 'verified'))
  checkAttempts(attempts, receipts)
  if (plan.binding && proof && action !== 'revise') {
    if (recovered?.observation) valid(receipts.has('review-' + recovered.observation.receipt))
    else valid(entries.has('browser-proof.json'))
  }
  const stopped = entries.has('not-executed.json') && nonExecution(dir, plan)
  if (stopped) valid(!proof && !ack && !recovered)
  const state = stopped ? 'not-executed' : proof ? 'verified' : incident || issued ? interrupted : started ? 'started' : 'prepared'
  const milestones = [{ event: 'prepared', expiresAt: plan.expiresAt }]
  if (started) milestones.push({ event: 'started', at: started.at })
  if (issued) milestones.push({ event: 'issued', at: issued.at })
  if (ack) milestones.push({ event: receipt })
  if (interruption) milestones.push({ event: 'interrupted', at: interruption.at })
  if (recovered) milestones.push({ event: 'recovered' })
  if (proof) milestones.push({ event: 'verified', at: proof.at })
  if (stopped) milestones.push({ event: 'not-executed', at: stopped.at })
  const at = [...milestones, ...attempts].filter(e => e.at).sort(later).at(-1)?.at ??
    stat(join(dir, 'plan.json')).mtime.toISOString()
  const summary = { operation, action, status: state, at, issued: !!issued, acknowledged: !!ack,
    ...(started?.authorizationMode && { authorizationMode: started.authorizationMode }),
    ...(proof && { verifiedAt: proof.at }),
    ...(!proof && !stopped && interruption && { reason: interruption.reason, stage: interruption.stage, role: interruption.role }),
    ...(latestAttempt && { latestAttempt }) }
  if (entries.has('refusal.json')) summary.permitReturned = true
  if (stopped) {
    summary.execution = 'not-executed'
    summary.resolution = stopped.basis.kind
    summary.replayed = false
  }
  if (proof && unavailableRead(latestAttempt) && latestAttempt.at >= proof.at) {
    summary.observation = 'unavailable'
    const last = attempts.findLast(event => !unavailableRead(event))
    if (last && last.status !== 'verified' && last.at >= proof.at) summary.lastConflict = last
  }
  if (proof && action === 'promote') {
    summary.execution = 'confirmed'
    summary.rendering = failedRecheck(summary) ? 'recheck-failed' : proof.rendering
  }
  const last = attempts.findLast(event => !unavailableRead(event)) ?? interruption
  if (pinnedRoots && !proof && !ack && !recovered && !stopped && !plan.binding &&
      !['refusal.json','absence.json','browser-proof.json','writer-view.json'].some(file => entries.has(file))) {
    Object.assign(summary, appendHold(dirname(dirname(dir)), plan, pinnedRoots, issued, interruption, attempts, target))
  }
  if (!proof && last?.inkReview) {
    valid(issued && ack && last.at >= issued.at && (!interruption || last.at >= interruption.at))
    const evidence = inspectInkReview(dir, plan, issued, ack, last.inkReview)
    if (evidence) {
      summary.execution = 'confirmed'
      summary.rendering = 'review-required'
      summary.restriction = 'affected-designs'
      summary.disputedBounds = evidence.differences.length
      if (target) summary.independent = independentOfDraft(plan, ack, evidence, target, inputs())
    }
  }
  if (!proof && last?.renderCheck) {
    valid(issued && ack && last.status === 'promoted-unverified' &&
      (!interruption || last.at >= interruption.at))
    const scope = capture(privateDir(join(dir, 'before')), issued.before, plan)
    // A historical dispute is never cleared by a new rendering proof.
    // Only fresh, independently observed success can supersede it.
    const { copies } = renderProof(dir, plan, ack, scope, last.renderCheck, null, false)
    valid(copies.some(c => c.renderEvidence?.classification === 'mismatch'))
    summary.execution = 'confirmed'
    if (unavailableRead(latestAttempt)) {
      summary.observation = 'unavailable'
      summary.lastConflict = last
    }
    summary.rendering = 'review-required'
    summary.restriction = 'affected-designs'
    summary.differences = copies.filter(c => c.renderEvidence).map(c => c.renderEvidence)
    if (target) {
      const originals = target.action === 'explore' && target.appendTo !== undefined
        ? read(join(dir, 'before', 'layers.json')).frames : []
      summary.independent = independentOfPromotion(plan, ack, copies, target, inputs(), originals)
    }
  }
  const conflict = summary.lastConflict ?? latestAttempt
  if (proof && ack && failedRecheck(summary) && conflict?.recheckCapture &&
      isolatedRevision(dir, plan, proof, conflict)) {
    summary.restriction = 'affected-designs'
    if (target) summary.independent = independentOfRevision(plan, target)
  }
  summary.next = guidance(summary)
  return { ...summary, milestones, interruption, verification: proof, attempts }
}

// A failed first observation cannot enter this path. Only a later, pinned
// recheck of a previously verified edit can establish localized draft drift.
function isolatedRevision(dir, plan, proof, conflict) {
  const { receipt, afterHash } = conflict.recheckCapture
  const { index, reference } = read(join(dir, 'before', 'scope.json'))
  const ctx = { dir, plan, index, reference, request: { frameIds: plan.order } }
  const baseline = read(join(dir, proof.receipt, 'verified.json'))
  const original = loadSample(ctx, proof.receipt, baseline.afterHash)
  const current = loadSample(ctx, receipt, afterHash)
  const { view, ...scope } = current.scope
  const { view: oldView, ...protectedScope } = original.scope
  if (!validView(view) || !validView(oldView) || !equal(scope, protectedScope) ||
      !sameRaster(original.reference, current.reference)) return false
  const affected = new Set([plan.edit].flat().map(e => e.frame))
  const identity = sample => ({ ...sample.data, frames: sample.data.frames.map((f, i) => {
    if (!affected.has(f.id)) return { ...f, png: digest(sample.pngs[i]) }
    return { ...f, layers: f.layers.map(({ id, parentId, type }) => ({ id, parentId, type })) }
  }) })
  if (!equal(identity(original), identity(current))) return false
  const before = restore(ctx)
  try { compare(plan.edit, before, { ...current, scope: { ...scope, view: before.scope.view } }) }
  catch (error) { return error.message === conflict.reason }
  return false
}

function independentOfRevision(plan, target) {
  if (plan.title !== target.title || plan.pageId === target.appendTo || plan.parentOperation === target.parentOperation ||
      plan.parentOperation === target.operation || plan.page === target.page || plan.pageId === target.pageId ||
      target.destination?.id === plan.pageId || target.destination?.name === plan.page) return false
  // Require a positive path for every reference, or the same pinned direct
  // reference outside this draft. Do not guess ancestry from a node name.
  if (target.sources) return target.sources.length > 0 &&
    target.sources.every(s => s.path.length >= 2 && s.path[0].id && s.path[0].id !== plan.pageId &&
      s.path.at(-1).id === s.target && !s.path.some(n => plan.order.includes(n.id)))
  return !!target.referenceId && target.referenceId === plan.referenceId && !plan.sources
}

// Descriptive only. No authorization, hold or retry depends on this label.
// A refusal to prove paint equivalence is not evidence of a native edit.
const mismatches = new Set(['render-difference', 'copy-id-reused', 'copy-id-mismatch', 'copy-parent-mismatch',
  'copy-instance-path-mismatch', 'copy-scope-mismatch', 'edit-mismatch', 'unexpected-copy-count',
  'unexpected-pixel-change', 'unexpected-copy', 'control-render-changed', 'reference-render-changed'])

export function verificationClass(row, held = needsAttention(row)) {
  if (['prepared','refused','not-executed'].includes(row.status)) return 'not-applicable'
  if (!held && row.status === 'verified') {
    if (row.observation === 'unavailable') return 'insufficient-evidence'
    return row.verification?.observedVariance ? 'verified-with-variance' : 'verified'
  }
  if (row.differences?.some(d => d.classification === 'mismatch')) return 'mismatch'
  const event = row.lastConflict ?? row.latestAttempt ?? row.interruption
  if (event?.role === 'observer' && event.stage === 'verify') {
    const field = event.copyMismatch?.property
    if (mismatches.has(event.reason) || (event.reason === 'copy-layer-mismatch' && field &&
        !['absoluteBoundingBox','absoluteRenderBounds'].includes(field))) return 'mismatch'
  }
  return 'insufficient-evidence'
}

function assessment(row) {
  const conflict = failedRecheck(row) && !row.resolvedBy && row.disputedBounds === undefined
  const confirmed = row.status === 'verified' || row.execution === 'confirmed'
  const held = needsAttention(row)
  const idle = !row.issued || row.status === 'not-executed'
  return {
    classification: verificationClass(row, held),
    execution: confirmed ? 'confirmed' : idle ? (row.status === 'not-executed' ? 'not-executed' : 'not-issued') :
      row.acknowledged ? 'acknowledged' : 'unknown',
    structure: conflict ? 'recheck-required' : confirmed ? 'verified' : 'unverified',
    rendering: conflict ? 'recheck-required' : row.verification?.rendering ?? row.rendering ??
      (confirmed ? 'exported' : 'unverified'),
    protection: conflict ? 'recheck-required' : confirmed ? 'verified' : 'unverified',
    observation: row.observation ?? (row.disputedBounds !== undefined ? 'conflict' : conflict ? 'conflict' : confirmed ? 'verified' : 'unverified'),
    restriction: !held ? 'none' : row.restriction ?? 'document'
  }
}

function catalog(root) {
  const map = new Map()
  if (!stat(root)) return map
  const base = privateDir(root)
  for (const [action, { folder }] of Object.entries(kinds)) {
    const group = join(base, folder)
    if (!stat(group)) continue
    for (const operation of readdirSync(privateDir(group)).filter(uuid)) {
      const entry = { operation, action, dir: join(group, operation) }
      map.set(operation, map.has(operation) ? { operation, action: null } : entry)
    }
  }
  return map
}

function describe(entry, entries, rechecking = false, target) {
  const { operation, action } = entry
  if (action) {
    try {
      const row = inspectEntry(entry, target)
      if (entries && action !== 'explore' && row.status === 'verified' &&
          (rechecking || failedRecheck(row))) {
        try { linkSuccessor(entries, entry, row) } catch { /* No inference from incomplete evidence. */ }
      }
      row.outcomes = assessment(row)
      return row
    } catch { /* Isolate a damaged entry from the rest of the journal. */ }
  }
  return { operation, action, status: action ? 'damaged' : 'ambiguous', at: null,
    issued: null, acknowledged: null, reason: action ? 'invalid-journal' : 'ambiguous-operation',
    next: 'Check the original private records. Do not replay the write.' }
}

// Only an existing verified receipt can open the historical read path.
// Unknown, unbound or incomplete chains fall back to strict comparison.
export function prepareHistory(ctx, prior) {
  if (!prior) return
  const root = ctx.paths.base
  const entries = catalog(root)
  try {
    ctx.history = pageHistory(root, entries, entries.get(ctx.plan.operation), inspectEntry, needsAttention)
  } catch { /* No inference from incomplete history. */ }
}

export function observedHistory(ctx, sample) {
  try { return historicalSample(ctx.history, sample, ctx.batchStamps ?? []) }
  catch { throw Error('scope-changed') }
}

// Both captures have already passed inspectEntry's integrity checks. Compare
// every layer, native render and protected scope, including any prior copies.
// The user's view is local to each independently verified operation.
function snapshot(entry, folder) {
  const dir = privateDir(join(entry.dir, folder))
  const { ['scope.json']: scopeHash, ['history.json']: historyHash, ['reference-changes.json']: changes, ...files } = read(join(dir, 'files.json'))
  const { view, ...scope } = JSON.parse(checkFile(dir, 'scope.json', scopeHash))
  valid(validView(view))
  if (changes) checkFile(dir,'reference-changes.json',changes)
  if (historyHash) checkFile(dir,'history.json',historyHash)
  return { dir, files, scope }
}

function sameSnapshot(a, b) {
  try { compareScope(a.scope, b.scope, 'invalid-journal') } catch { return false }
  if (!equal(Object.keys(a.files).sort(), Object.keys(b.files).sort())) return false
  if (a.files['layers.json'] !== b.files['layers.json']) {
    const layers = s => JSON.parse(checkFile(s.dir, 'layers.json', s.files['layers.json']))
    const left = layers(a), right = layers(b)
    const images = s => left.frames.map((_, i) => {
      const file = 'frame-' + (i + 1) + '.png'
      return checkFile(s.dir, file, s.files[file])
    })
    protectedInk(left, right, images(a), images(b), 'invalid-journal')
  }
  return Object.entries(a.files).every(([name, sha]) => name === 'layers.json' || sha === b.files[name] ||
    (/^(?:frame-[1-9]\d*|reference(?:-[1-9]\d*)?)\.png$/.test(name) &&
      sameRaster(checkFile(a.dir, name, sha), checkFile(b.dir, name, b.files[name]))))
}

// Only the same pinned file can join separate draft histories. Legacy
// unkeyed operations cannot establish this from a page title or ID alone.
function sameDocument(entries, a, b) {
  function parent(p) {
    const entry = entries.get(p.parentOperation)
    valid(entry?.action === 'explore')
    const owner = read(join(privateDir(entry.dir), 'plan.json'))
    valid(owner.plan.operation === p.parentOperation && owner.digest === p.parentDigest &&
      hash(owner.plan) === p.parentDigest && equal(owner.plan.binding, p.binding))
    return owner.plan
  }
  const left = parent(a), right = parent(b)
  return a.binding ? a.binding.backend === 'browser' && !!a.binding.workspace && !!a.binding.fileKey &&
    equal(a.binding, b.binding) : /^[a-f0-9]{64}$/.test(left.documentHash) && left.documentHash === right.documentHash
}

function verifyAppend({ dir }, previous, before, after) {
  const { plan } = read(join(dir, 'plan.json'))
  const receipt = read(join(dir, 'verified.json'))
  valid(after.id === before.id && after.name === before.name &&
    after.stamp === before.stamp && receipt.destination.id === after.id)
  const prior = destinationFrames(before), next = destinationFrames(after)
  const count = prior.frames.length
  const prefix = previous.tags.length
  // Anchor the original prefix directly to the final capture too. Two
  // permissible paint shifts must never accumulate into a larger change.
  valid(next.frames.length === count + plan.picks.length && equal(before.tags, after.tags.slice(0, count)) &&
    (!prefix || sameDestination(previous, { ...after, tags:after.tags.slice(0,prefix),
      draft:{ ...after.draft, order:after.draft.order.slice(0,prefix), frames:after.draft.frames.slice(0,prefix) } })))
  checkAppend({ plan, dir }, before, prior, next)
  for (const [i, pick] of plan.picks.entries()) {
    const copy = receipt.copies[i], tag = after.tags[count + i]
    valid(tag.operation === plan.operation && tag.source === pick.source && tag.id === copy.copy &&
      copy.pngHash === digest(next.pngs[count + i]))
  }
}

// A later receipt alone says nothing about an older one. Follow every
// intervening issued edit on this draft (or append to this destination),
// in order, requiring the exact result of each as the next starting point.
function linkSuccessor(entries, entry, row) {
  const failed = failedRecheck(row)
  const conflict = row.lastConflict ?? row.latestAttempt
  if (failed && !(row.action === 'revise'
    ? ['edit-mismatch', 'unexpected-layer-change', 'scope-changed'].includes(conflict.reason)
    : conflict.reason === 'unexpected-copy-count')) return
  const { plan } = read(join(entry.dir, 'plan.json'))
  const issued = read(join(entry.dir, 'issued.json'))
  const destination = row.action === 'promote' && read(join(entry.dir, 'verified.json')).destination.id
  const later = []
  for (const candidate of entries.values()) {
    if (candidate.action !== row.action || candidate.operation === row.operation) continue
    const dir = privateDir(candidate.dir)
    if (!stat(join(dir, 'issued.json')) && !postPermitEvidence(dir)) continue
    const { plan: next } = read(join(dir, 'plan.json'))
    const different = next.parentOperation !== plan.parentOperation
    if (!equal(next.binding, plan.binding) || (destination ? next.destination.id !== destination : different)) continue
    if (different && !sameDocument(entries, plan, next)) continue
    const { at } = read(join(dir, 'issued.json'))
    if (at < issued.at) continue
    if (nonExecution(dir, next)) continue
    valid(at > issued.at && (different || (next.parentDigest === plan.parentDigest && next.pageId === plan.pageId &&
      equal(next.order, plan.order))))
    later.push({ candidate, at })
  }
  if (!later.length) return
  let current = row, resolvedBy
  for (const { candidate, at } of later.sort((a, b) => a.at.localeCompare(b.at))) {
    const next = inspectEntry(candidate)
    valid(current.verifiedAt < at && next.status === 'verified' && next.verifiedAt >= at && !failedRecheck(next))
    const previous = snapshot(entry, current.verification.receipt)
    const before = snapshot(candidate, 'before')
    if (destination) {
      const after = snapshot(candidate, next.verification.receipt)
      const prior = previous.scope.destination
      const live = before.scope.destination
      if (!sameDestination(prior,live)) {
        const history = pageHistory(dirname(dirname(entry.dir)), entries, entry, inspectEntry, needsAttention, at)
        valid(sameDestination(prior,advanceDestination(history,live)))
      }
      verifyAppend(candidate, prior, live, after.scope.destination)
    } else if (!sameSnapshot(previous, before)) {
      // An independently verified edit can follow other batches on this
      // page. Still require identical selected frames and native exports.
      const history = pageHistory(dirname(dirname(entry.dir)), entries, entry, inspectEntry, needsAttention, at)
      const projected = historicalSample(history, { scope:before.scope,
        data:JSON.parse(checkFile(before.dir,'layers.json',before.files['layers.json'])) })
      valid(projected.history && sameSnapshot(previous,{ ...before, scope:projected.scope }))
    }
    // Older clients recorded a mismatch even for a proven successor.
    // Require a later explicit read AND its verified capture. A subsequent
    // approved edit can extend the chain without reopening that old hold.
    const observedAt = next.verification.observedAt ?? next.verifiedAt
    const observation = next.attempts.findLast(event => !unavailableRead(event))
    if (failed && observation?.status === 'verified' &&
        observation.at >= observedAt && observedAt > conflict.at) resolvedBy = next.operation
    current = next
    entry = candidate
  }
  row.supersededBy = current.operation
  row.next = 'creative-figma reconcile --operation ' + current.operation
  if (resolvedBy) row.resolvedBy = resolvedBy
}

export function inspect(root, operation, { rechecking = false } = {}) {
  check(uuid(operation), 'invalid-operation')
  const entries = catalog(root)
  const entry = entries.get(operation)
  check(entry, 'operation-not-found')
  return describe(entry, entries, rechecking)
}

// Resolve before starting a read. Repeated observations point directly to a
// strict verification, never to another observation with a different camera.
export function viewportBaseline(row) {
  return row.verification?.viewportBaseline ?? row.verification?.receipt ?? null
}

// An author process can end between the permit and verification. Rebuild
// the barrier from the matching draft's journal when a new owner pairs.
// An earlier, unacknowledged exploration may still be creating its page.
// A new parent or a first negative read cannot clear the file-wide hold.
export function checkBrowserWrites(root, binding, target) {
  if (!binding) return
  if (target) check(equal(target.binding, binding), 'write-unresolved')
  const entries = catalog(root)
  for (const entry of entries.values()) {
    check(entry.action, 'write-unresolved')
    const dir = privateDir(entry.dir)
    const issued = stat(join(dir, 'issued.json'))
    if (!issued && !postPermitEvidence(dir)) continue
    const { plan, digest } = read(join(dir, 'plan.json'))
    check(hash(plan) === digest && plan.operation === entry.operation && plan.action === entry.action &&
      (!issued || equal(read(join(dir, 'issued.json')).binding, plan.binding)), 'write-unresolved')
    if (!equal(plan.binding, binding)) continue
    check(issued, 'write-unresolved')
    checkPriorWrite(entry, entries, target)
  }
}

// Only a clean, independently verified operation is reusable. The catalog,
// plan, binding, permit and target-specific restrictions run on every gate.
// No index survives a process restart. A change invalidates that entry only.
const verifiedEntries = new Map()
const scratch = Buffer.alloc(256 * 1024)
function checkPriorWrite(entry, entries, target) {
  const key = entry.dir
  const cached = verifiedEntries.get(key)
  if (cached && unchangedPrivateReads(cached, scratch)) return
  verifiedEntries.delete(key)
  const { result:row, trace } = tracePrivateReads(() => describe(entry, entries, false, target))
  if (trace && row.issued && row.status === 'verified' && !needsAttention(row) &&
      !row.restriction && !row.supersededBy && !row.resolvedBy && !failedRecheck(row)) {
    if (verifiedEntries.size >= 256) verifiedEntries.delete(verifiedEntries.keys().next().value)
    verifiedEntries.set(key, trace)
  }
  if (row.issued && (row.status === 'not-executed' || (row.status === 'verified' && !needsAttention(row)) ||
    (row.restriction === 'affected-designs' && row.independent === true))) return
  // This is a different operation from the proposal being checked. Don't
  // attribute the earlier permit or interruption to the new request.
  const error = new Error('write-unresolved')
  error.blocker = { operation:row.operation, restriction:row.outcomes?.restriction ?? 'document',
    ...(row.heldAppend && {heldAppend:row.heldAppend}),
    ...(row.appendPageId && {appendPageId:row.appendPageId}) }
  throw error
}

// A managed worker can disappear after issuing a permit. Reconstruct the
// same-file barrier for a later writer, even when it targets another round.
// Legacy receipts have no file-key evidence. Never infer it from a title.
export function checkDesktopWrites(root, target, backgroundKey) {
  if (target.binding) return
  const parents = new Map()
  function fileOf(plan) {
    if (plan.action === 'explore') return plan.documentHash
    const id = plan.parentOperation
    check(uuid(id), 'write-unresolved')
    if (!parents.has(id)) {
      const group = privateDir(join(privateDir(root), 'operations'))
      const parent = read(join(privateDir(join(group, id)), 'plan.json'))
      check(parent.plan.action === 'explore' && parent.plan.operation === id &&
        !parent.plan.binding && hash(parent.plan) === parent.digest, 'write-unresolved')
      parents.set(id, parent)
    }
    const parent = parents.get(id)
    check(parent.digest === plan.parentDigest, 'write-unresolved')
    return parent.plan.documentHash
  }
  // A key from the transport may confirm the original capture, never
  // substitute for it. Unkeyed targets cannot prove independence.
  const pinned = fileOf(target)
  const live = backgroundKey === undefined ? undefined : digest(backgroundKey)
  check(pinned === undefined || (fileHash(pinned) && (live === undefined || pinned === live)), 'document-mismatch')
  const entries = catalog(root)
  for (const entry of entries.values()) {
    check(entry.action, 'write-unresolved')
    const dir = privateDir(entry.dir)
    const issued = stat(join(dir, 'issued.json'))
    if (!issued && !postPermitEvidence(dir)) continue
    const { plan, digest } = read(join(dir, 'plan.json'))
    check(plan.operation === entry.operation && plan.action === entry.action &&
      hash(plan) === digest, 'write-unresolved')
    if (plan.binding) continue
    const prior = fileOf(plan)
    if (prior === undefined || (pinned !== undefined && prior !== pinned)) continue
    check(issued, 'write-unresolved')
    checkPriorWrite(entry, entries, pinned === undefined ? undefined : target)
  }
  check(live === undefined || pinned === live, 'document-mismatch')
}

// Only for connection lifetime. A fresh review can describe the same work.
// Retain every effect and constraint (including dependencies, ordering,
// binding and destination). Never transfer a grant or rewrite either plan.
function intent({ operation, baseline, reviewHash, expiresAt, ...work }) {
  return work
}

// Share the expensive independent receipt checks between both idle guards.
// A later recheck of an older write cannot satisfy a newly prepared request.
function childWork(root, parent, includeProposals) {
  const unresolved = new Set(), prepared = [], verified = []
  let protectedPlan = false
  for (const entry of catalog(root).values()) {
    if (entry.action !== 'revise' && entry.action !== 'promote') continue
    const dir = privateDir(entry.dir)
    const issued = stat(join(dir, 'issued.json'))
    const missing = !issued && postPermitEvidence(dir)
    if (!issued && !missing && (!includeProposals || stat(join(dir, 'interruption.json')))) continue
    const { plan } = read(join(dir, 'plan.json'))
    if (plan.parentOperation !== parent) continue
    valid(!missing)
    if (!issued) {
      if (Date.parse(plan.expiresAt) <= Date.now()) continue
      const row = describe(entry)
      if (row.status !== 'prepared') protectedPlan = true
      else prepared.push({ at:row.at, expiresAt:plan.expiresAt, work:intent(plan) })
      continue
    }
    const row = describe(entry)
    valid(row.issued)
    if (row.status === 'not-executed') continue
    // A render review needn't pin an idle connection. The source round's
    // own writer must still see the hold, including legacy unkeyed plans.
    if (row.status !== 'verified' && !(includeProposals && row.restriction === 'affected-designs')) unresolved.add(entry.operation)
    else if (includeProposals && !needsAttention(row)) {
      const at = row.milestones.find(m => m.event === 'issued').at
      if (at <= row.verifiedAt) verified.push({ at, expiresAt:plan.expiresAt, work:intent(plan) })
    }
  }
  // Version 1 uses a fixed 15-minute lifetime. Require a replacement
  // prepared no earlier and actually issued after the original proposal.
  const proposal = protectedPlan || prepared.some(p => !verified.some(v =>
    v.expiresAt >= p.expiresAt && v.at > p.at && equal(v.work, p.work)))
  return { unresolved, proposal }
}

export function residentWork(root, parent) {
  return childWork(root, parent, true)
}

export function pendingProposal(root, parent) {
  return residentWork(root, parent).proposal
}

export function unresolvedWrites(root, parent) {
  return childWork(root, parent, false).unresolved
}

// Only an explicit, unambiguous ID may reveal design data. A failed
// recheck supersedes the last successful observation for this purpose.
export function reviewedLayers(root, operation) {
  const row = inspect(root, operation)
  if (row.status !== 'verified' || row.action === 'promote' || failedRecheck(row)) return { row }
  const group = privateDir(join(privateDir(root), kinds[row.action].folder))
  const dir = privateDir(join(privateDir(join(group, operation)), row.verification.receipt))
  const proof = read(join(dir, 'verified.json'))
  let sha
  if (row.action === 'explore') {
    sha = proof.files['layers.json'].sha256
  } else {
    const files = read(join(dir, 'files.json'))
    valid(hash(files) === proof.afterHash)
    sha = files['layers.json']
  }
  const data = JSON.parse(checkFile(dir, 'layers.json', sha))
  if (row.action !== 'revise') {
    const mappings = proof.derivations && JSON.parse(checkFile(dir, 'derivation.json', proof.files['derivation.json'].sha256))
    return { row, data, sources: proof.sources, derivations: proof.derivations, mappings, derivedAfter: proof.derivedAfter }
  }
  // Only the verified layer query may return original and replacement text.
  // Keep it out of the general journal, status and history results.
  if (proof.changes) {
    valid(proof.changes.every(({ frame, node, property, after }) =>
      editValue(data.frames.find(f => f.id === frame)?.layers.find(n => n.id === node) ?? {}, property) === after))
    return { row, data, changes: proof.changes, parentOperation: proof.parentOperation }
  }
  const { parentOperation, frame, node, property, before, after } = proof
  valid(['characters', 'opacity'].includes(property) &&
    data.frames.find(f => f.id === frame)?.layers.find(n => n.id === node)?.[property] === after)
  return { row, data, parentOperation, change: { parentOperation, frame, node, property, before, after } }
}

export function history(root) {
  const entries = catalog(root)
  return [...entries.values()].map(entry => {
    const { milestones, interruption, verification, attempts, ...summary } = describe(entry, entries)
    return summary
  }).sort((a, b) => later(b, a) || a.operation.localeCompare(b.operation))
}

export function needsAttention(row) {
  return row.status !== 'not-executed' &&
    (!['verified', 'prepared', 'refused'].includes(row.status) || Boolean(failedRecheck(row) && !row.resolvedBy))
}

export function status(root) {
  const rows = history(root)
  const counts = {}
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1
  const attention = rows.filter(needsAttention)
  return { total: rows.length, counts, attention }
}
