// These queries use only the private journal. In particular, do not call
// ready() or paths() here. An interrupted worker may still own the bridge.
import { lstatSync, readdirSync } from 'node:fs'
import { win32, dirname, join } from 'node:path'
import { readPrivate } from './private-platform.mjs'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { privateDir, digest } from './local.mjs'
import { uuid, promotionReceipt, read, sourcePins, sourceSummary, verifiedRead } from './plan.mjs'
import { derivationReview } from './derivation-history.mjs'
import { checkClaims, derivationSummary } from './derive-proof.mjs'
import { comparisonHTML, expectedRevision } from './layout-report.mjs'
import { compare, compareObservation, loadSample, restore, referenceFile, validView, verifiedWriterView } from './revision-evidence.mjs'
import { diagnosticFields } from './one-shot.mjs'
import { proof as browserProof } from './browser-proof.mjs'
import { kinds } from './outcomes.mjs'

const hash = data => digest(JSON.stringify(data))
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const node = id => typeof id === 'string' && /^\d+:\d+$/.test(id)
const stamp = value => typeof value === 'string' && new Date(value).toISOString() === value
const later = (a, b) => (a.at ?? '').localeCompare(b.at ?? '')
const valid = condition => check(condition, 'invalid-journal')

// Do not trust arbitrary text in an imported or damaged journal. Old receipts
// lack a stage. An issued permission alone cannot identify which API failed.
const reasons = new Set(`
  plugin-task-failed verification-failed local-operation-failed local-permission-denied
  operation-cancelled approval-expired pairing-cancelled pairing-failed payload-too-large
  authorization-expired authorization-changed authorization-busy invalid-authorization outside-authorization-scope manual-approval-required
  bridge-timeout bridge-disconnected bridge-busy bridge-changed bridge-not-idle
  desktop-context-lost desktop-timeout desktop-check-timeout desktop-closed
  document-mismatch context-changed dispatch-interrupted editor-not-ready menu-busy
  browser-disconnected browser-context-changed browser-target-required browser-duplicate-tab
  browser-api-unavailable browser-editor-active browser-file-missing browser-sign-in-required
  browser-command-refused browser-markers-unavailable browser-capability-missing browser-timeout
  browser-font-unavailable backend-target-mismatch browser-busy browser-owner-stopped
  inactive-window-required inactive-target-required figma-foreground figma-hidden window-minimized
  ambiguous-window target-ambiguous-or-unselected tab-unavailable editor-key-unavailable
  pairing-notification-unavailable background-pairing-unavailable background-plugin-unconfirmed
  accessibility-required expected-one-figma swift-helper-unavailable
  swift-toolchain-unavailable swift-build-failed swift-build-timeout swift-cache-unsafe
  helper-unavailable helper-interrupted helper-disconnected unexpected-bridge-message
  stale-baseline reference-changed reference-render-changed index-changed scope-changed
  wrong-draft draft-changed draft-not-found draft-ambiguous draft-checkpoint-missing
  draft-checkpoint-invalid invalid-draft-frames invalid-order placement-failed invalid-creation
  creation-unconfirmed destination-exists destination-changed invalid-destination destination-full
  invalid-derivation invalid-derivation-source incomplete-derivation derivation-target-mismatch
  derivation-overlap placement-uncertain copy-bounds-mismatch copy-transform-mismatch copy-layer-mismatch
  copy-scope-mismatch copy-id-mismatch copy-instance-path-mismatch copy-id-reused copy-override-unmapped copy-parent-mismatch
  stale-source stale-target locked-target unsafe-target edit-mismatch edit-unconfirmed
  unexpected-layer-change unexpected-pixel-change no-visible-change control-render-changed
  before-evidence-changed protected-state-changed protected-reference promotion-not-observed promotion-unconfirmed
  prior-entries-changed unexpected-copy-count unexpected-copy copy-pixels-mismatch
  confirmation-mismatch pending-promotion invalid-promotion-history record-readback-failed
  destination-stamp-mismatch invalid-placement invalid-text-width invalid-view unexpected-ink-bounds
  target-exceeds-frame unsupported-before-render invalid-review review-changed invalid-reference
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
  if (record.status === 'verified' && record.viewportChangedSinceWrite === true) {
    event.viewportChangedSinceWrite = true
  }
  if (record.status === 'verified' && record.pageChangedSinceWrite === true) event.pageChangedSinceWrite = true
  if (record.status !== 'verified') {
    event.reason = reasons.has(record.reason) ? record.reason : 'unknown-failure'
    event.stage = null
    Object.assign(event, diagnosticFields(record))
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
  const bytes = readPrivate(path, 'invalid-journal', 32 * 1024 * 1024)
  valid((size === undefined || size === bytes.length) && digest(bytes) === sha)
  return bytes
}

function capture(dir, expected, plan) {
  const files = read(join(dir, 'files.json'))
  valid(hash(files) === expected)
  const names = ['layers.json', ...plan.order.map((_, i) => 'frame-' + (i + 1) + '.png')]
  const scope = JSON.parse(checkFile(dir, 'scope.json', files['scope.json']))
  if (plan.sources !== undefined) {
    const { reference, parentOperation } = scope
    valid(parentOperation === plan.parentOperation && reference?.kind === 'sources' &&
      equal(sourcePins(reference), plan.sources))
    plan.sources.forEach((_, i) => names.push(referenceFile(i)))
  } else if (plan.referenceId !== null) names.push('reference.png')
  for (const name of names) checkFile(dir, name, files[name])
  if (plan.referenceId === null) {
    const { index, reference } = scope
    valid(reference === null && index.pages.length === 1 && index.pageId === index.pages[0].id &&
      index.children.length === 0 && !Object.hasOwn(files, 'reference.png') && !stat(join(dir, 'reference.png')))
  }
  return scope
}

function checkDraft(plan, creation) {
  checkClaims(plan, creation)
  const { pageId, frameIds, order } = creation
  valid(node(pageId) && Array.isArray(frameIds) && frameIds.length > 0 && frameIds.length <= 8 &&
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
  const layers = file('layers.json')
  report.frames.forEach((_, i) => file('frame-' + (i + 1) + '.png'))
  if (plan.derive) {
    // Reconstruct from the pinned source and the checked layers. Merely
    // replacing a map and updating its file hash cannot change provenance.
    const base = join(dir, '../../..')
    const { record, data: reference } = verifiedRead(base, plan.reference, ['sources'])
    valid(record.request.native && hash(reference) === plan.referenceHash && equal(sourcePins(reference), plan.sources))
    const ctx = { paths: { base }, dir: dirname(dir), plan, digest: hash(plan), reference }
    const { proof } = derivationReview(ctx, creation, JSON.parse(layers), { derivedAfter: report.derivedAfter })
    valid(equal(JSON.parse(file('derivation.json')), proof) && equal(report.derivations, derivationSummary(proof)))
  }
}

// Reconstruct the view claim from both pinned captures. A change of page
// before the first observation requires independent evidence from the writer.
// Later rechecks may refer directly to that first receipt, never to each other.
function checkView(ctx, report, before, after) {
  const changed = !equal(before, after)
  if (changed) valid(validView(before) && validView(after) && (!before.bounds || after.bounds))
  const switched = changed && before.page !== after.page
  valid(report.pageChangedSinceWrite === (switched ? true : undefined))
  if (report.viewportChangedSinceWrite !== undefined || report.viewportBaseline !== undefined) {
    valid(changed && (switched || equal(before.selection, after.selection)) &&
      report.viewUnchanged === false && report.viewportChangedSinceWrite === true &&
      typeof report.viewportBaseline === 'string' && report.writerViewHash === undefined)
  } else if (changed) {
    valid(switched && report.acknowledged && report.viewUnchanged === false &&
      report.writerViewHash === verifiedWriterView(ctx, before))
  } else valid(report.writerViewHash === undefined && report.viewUnchanged !== false)
}

function verification(dir, entries, proposal, issued, ack, recovered) {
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
    if (drawing) {
      valid(report.acknowledged === undefined ? ack : report.acknowledged === Boolean(ack))
      checkReview(folder, report, plan, ack ?? recovered)
    } else {
      valid(report.parentOperation === plan.parentOperation && report.acknowledged === Boolean(ack))
      const afterScope = capture(folder, report.afterHash, plan)
      checkView({ dir, plan }, report, beforeScope.view, afterScope.view)
      if (report.viewportBaseline !== undefined) baselines.add(report.viewportBaseline)
      else if (report.viewUnchanged === true || report.writerViewHash) strictViews.add(name)
      if (promotion) {
        valid(report.digest === proposal.digest && equal(report.copies.map(c => c.source), plan.picks.map(p => p.source)))
        if (ack) valid(equal(ack, { destination: report.destination,
          copies: report.copies.map(({ source, copy }) => ({ source, copy })) }))
        for (const [i, c] of report.copies.entries()) checkFile(folder, 'copy-' + (i + 1) + '.png', c.pngHash)
        if (equal(report.destination, durable.destination) && equal(report.copies, durable.copies) &&
            (!observedAt || report.at > observedAt)) observedAt = report.at
        if (!equal(report, durable)) continue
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
    reports.push({ at: report.at, receipt: name,
      ...(!drawing && report.pageChangedSinceWrite && { pageChangedSinceWrite: true }),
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

function failedRecheck(row) {
  return row.latestAttempt && row.latestAttempt.status !== 'verified' &&
    (!row.verifiedAt || row.latestAttempt.at >= row.verifiedAt)
}

function guidance(row) {
  if (row.status === 'verified' && !failedRecheck(row)) {
    return 'Keep the verified receipt. No write is needed.'
  }
  if (row.issued) return 'creative-figma reconcile --operation ' + row.operation
  if (row.status === 'started') return 'Check the active worker before continuing. Do not replay this operation.'
  if (row.status === 'refused') return 'Review the refusal before preparing a new proposal.'
  return 'Check creative-figma auth status and the proposal expiry before applying. Manual mode needs operator approval.'
}

function inspectEntry({ dir, operation, action }) {
  const { receipt, pending } = kinds[action]
  privateDir(dir)
  const entries = new Set(readdirSync(dir))
  const proposal = read(join(dir, 'plan.json'))
  const { plan } = proposal
  valid(plan.action === action && plan.version === 1 && plan.operation === operation &&
    hash(plan) === proposal.digest && stamp(plan.expiresAt))
  if (plan.binding && action === 'explore') {
    const base = dirname(dirname(dir))
    const index = verifiedRead(base, plan.index, ['index']).record
    const reference = plan.blank ? null : verifiedRead(base, plan.reference, ['layers', 'sources']).record
    valid(equal(index.browser, plan.binding) && (!reference || equal(reference.browser, plan.binding)) &&
      hash([index, reference]) === plan.readEvidenceHash)
  }
  if (action === 'revise' && Array.isArray(plan.edit)) {
    valid(plan.effect === 'set-coordinated-properties' && plan.edit.length > 0 && plan.edit.length <= 64 &&
      plan.edit.every(e => node(e.frame) && node(e.node) && ['x','y','width','opacity','characters'].includes(e.property)))
  }
  valid(plan.derive === undefined || (plan.derive === true && plan.sources !== undefined))
  if (plan.sources !== undefined) {
    valid(Array.isArray(plan.sources) && plan.sources.length >= 1 && plan.sources.length <= 16 &&
      typeof plan.referenceId === 'string' && plan.referenceId === plan.sources[0].target &&
      new Set(plan.sources.map(pin => pin.target)).size === plan.sources.length)
  }
  if (action === 'explore' && (plan.blank !== undefined || plan.referenceId === null)) {
    valid(plan.blank === true && plan.reference === null && plan.referenceId === null && plan.referenceHash === null)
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
  if (issued) valid(equal(issued.binding, plan.binding) && started && issued.operation === operation && stamp(issued.at) &&
    Number.isSafeInteger(issued.deadline) && (!Object.hasOwn(issued, 'checkpoint') ||
      (action === 'explore' || (plan.binding && action === 'promote')) && uuid(issued.checkpoint)))
  const ack = get(receipt)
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
  const latestAttempt = attempts.sort(later).at(-1)
  const proof = verification(dir, entries, proposal, issued, ack, recovered)
  valid(proof || !attempts.some(a => a.status === 'verified'))
  if (plan.binding && proof && action !== 'revise') valid(entries.has('browser-proof.json'))
  const state = proof ? 'verified' : incident || issued ? interrupted : started ? 'started' : 'prepared'
  const milestones = [{ event: 'prepared', expiresAt: plan.expiresAt }]
  if (started) milestones.push({ event: 'started', at: started.at })
  if (issued) milestones.push({ event: 'issued', at: issued.at })
  if (ack) milestones.push({ event: receipt })
  if (interruption) milestones.push({ event: 'interrupted', at: interruption.at })
  if (recovered) milestones.push({ event: 'recovered' })
  if (proof) milestones.push({ event: 'verified', at: proof.at })
  const at = [...milestones, ...attempts].filter(e => e.at).sort(later).at(-1)?.at ??
    stat(join(dir, 'plan.json')).mtime.toISOString()
  const summary = { operation, action, status: state, at, issued: !!issued, acknowledged: !!ack,
    ...(started?.authorizationMode && { authorizationMode: started.authorizationMode }),
    ...(proof && { verifiedAt: proof.at }),
    ...(interruption && { reason: interruption.reason, stage: interruption.stage, role: interruption.role }),
    ...(latestAttempt && { latestAttempt }) }
  summary.next = guidance(summary)
  return { ...summary, milestones, interruption, verification: proof, attempts }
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

function describe(entry, entries, rechecking = false) {
  const { operation, action } = entry
  if (action) {
    try {
      const row = inspectEntry(entry)
      if (entries && action !== 'explore' && row.status === 'verified' &&
          (rechecking || failedRecheck(row))) {
        try { linkSuccessor(entries, entry, row) } catch { /* No inference from incomplete evidence. */ }
      }
      return row
    } catch { /* Isolate a damaged entry from the rest of the journal. */ }
  }
  return { operation, action, status: action ? 'damaged' : 'ambiguous', at: null,
    issued: null, acknowledged: null, reason: action ? 'invalid-journal' : 'ambiguous-operation',
    next: 'Check the original private records. Do not replay the write.' }
}

// Both captures have already passed inspectEntry's integrity checks. Compare
// every layer, native render and protected scope, including any prior copies.
// The active page and camera can differ between independently verified
// operations. On the same page keep requiring the same selection.
function snapshot(entry, folder) {
  const dir = privateDir(join(entry.dir, folder))
  const { ['scope.json']: scopeHash, ...files } = read(join(dir, 'files.json'))
  const { view, ...scope } = JSON.parse(checkFile(dir, 'scope.json', scopeHash))
  valid(validView(view))
  return { files, view, scope }
}

function sameSnapshot(a, b) {
  return equal(a.files, b.files) && equal(a.scope, b.scope) &&
    (a.view.page !== b.view.page || equal(a.view.selection, b.view.selection))
}

// A later receipt alone says nothing about an older one. Follow every
// intervening issued edit on this draft (or append to this destination),
// in order, requiring the exact result of each as the next starting point.
function linkSuccessor(entries, entry, row) {
  const failed = failedRecheck(row)
  if (failed && !(row.action === 'revise'
    ? ['edit-mismatch', 'unexpected-layer-change'].includes(row.latestAttempt.reason)
    : row.latestAttempt.reason === 'unexpected-copy-count')) return
  const { plan } = read(join(entry.dir, 'plan.json'))
  const issued = read(join(entry.dir, 'issued.json'))
  const destination = row.action === 'promote' && read(join(entry.dir, 'verified.json')).destination.id
  const later = []
  for (const candidate of entries.values()) {
    if (candidate.action !== row.action || candidate.operation === row.operation) continue
    const dir = privateDir(candidate.dir)
    if (!stat(join(dir, 'issued.json'))) continue
    const { plan: next } = read(join(dir, 'plan.json'))
    if (next.parentOperation !== plan.parentOperation || !equal(next.binding, plan.binding) ||
        (destination && next.destination.id !== destination)) continue
    const { at } = read(join(dir, 'issued.json'))
    if (at < issued.at) continue
    valid(at > issued.at && next.parentDigest === plan.parentDigest && next.pageId === plan.pageId &&
      equal(next.order, plan.order))
    later.push({ candidate, at })
  }
  if (!later.length) return
  let current = row, resolvedBy
  for (const { candidate, at } of later.sort((a, b) => a.at.localeCompare(b.at))) {
    const next = inspectEntry(candidate)
    valid(current.verifiedAt < at && next.status === 'verified' && next.verifiedAt >= at &&
      sameSnapshot(snapshot(entry, current.verification.receipt), snapshot(candidate, 'before')))
    // Older clients recorded a mismatch even for a proven successor.
    // Require a later explicit read AND its verified capture. A subsequent
    // approved edit can extend the chain without reopening that old hold.
    const observedAt = next.verification.observedAt ?? next.verifiedAt
    if (failed && next.latestAttempt?.status === 'verified' &&
        next.latestAttempt.at >= observedAt && observedAt > row.latestAttempt.at) resolvedBy = next.operation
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
export function checkBrowserWrites(root, binding) {
  if (!binding) return
  const entries = catalog(root)
  for (const entry of entries.values()) {
    check(entry.action, 'write-unresolved')
    const dir = privateDir(entry.dir)
    if (!stat(join(dir, 'issued.json'))) continue
    const { plan, digest } = read(join(dir, 'plan.json'))
    const permit = read(join(dir, 'issued.json'))
    check(hash(plan) === digest && equal(permit.binding, plan.binding), 'write-unresolved')
    if (!equal(plan.binding, binding)) continue
    const row = describe(entry, entries)
    check(row.issued && row.status === 'verified' && !needsAttention(row), 'write-unresolved')
  }
}

export function unresolvedWrites(root, parent) {
  const pending = new Set()
  for (const entry of catalog(root).values()) {
    if (entry.action !== 'revise' && entry.action !== 'promote') continue
    const dir = privateDir(entry.dir)
    if (!stat(join(dir, 'issued.json'))) continue
    const { plan } = read(join(dir, 'plan.json'))
    if (plan.parentOperation !== parent) continue
    const row = describe(entry)
    valid(row.issued)
    if (row.status !== 'verified') pending.add(entry.operation)
  }
  return pending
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
      data.frames.find(f => f.id === frame)?.layers.find(n => n.id === node)?.[property] === after))
    return { row, data, changes: proof.changes, parentOperation: proof.parentOperation }
  }
  const { parentOperation, frame, node, property, before, after } = proof
  valid(['characters', 'opacity'].includes(property) &&
    data.frames.find(f => f.id === frame)?.layers.find(n => n.id === node)?.[property] === after)
  return { row, data, change: { parentOperation, frame, node, property, before, after } }
}

export function history(root) {
  const entries = catalog(root)
  return [...entries.values()].map(entry => {
    const { milestones, interruption, verification, attempts, ...summary } = describe(entry, entries)
    return summary
  }).sort((a, b) => later(b, a) || a.operation.localeCompare(b.operation))
}

export function needsAttention(row) {
  return !['verified', 'prepared', 'refused'].includes(row.status) || Boolean(failedRecheck(row) && !row.resolvedBy)
}

export function status(root) {
  const rows = history(root)
  const counts = {}
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1
  const attention = rows.filter(needsAttention)
  return { total: rows.length, counts, attention }
}
