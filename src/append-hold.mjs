// A failed recipe can leave real frames before the completion marker.
// Page membership can isolate that risk. It cannot verify any of those
// frames, reconstruct a checkpoint, or authorize a second attempt.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { digest, privateDir, read, receiptPaths, uuid } from './local.mjs'
import { appendDependencies, validReferenceMode, verifiedRead } from './plan.mjs'
import { unavailableRead } from './observation.mjs'
import { loadRevision } from './revise.mjs'
import { loadPromotion } from './promote.mjs'

const hash = value => digest(JSON.stringify(value))
const sourceFree = p => p.action === 'explore' && p.binding === undefined &&
  p.reference === null && validReferenceMode(p) && /^[a-f0-9]{64}$/.test(p.recipeHash)
const matches = (r, p) => r.browser === undefined && r.documentHash === p.documentHash &&
  r.titleHash === digest(p.title) && Number.isFinite(Date.parse(r.observedAt))
const hasPage = (index, plan) => index.pages.some(p => p.id === plan.appendTo && p.name === plan.page)

// An edit or copy names a review, not a document index. Recover the
// drawing behind that review using the same validators as the writer.
// The bridge can already be paired here. Only read stored evidence.
function reviewedDrawing(base, target, held) {
  const copy = target.action === 'promote'
  if ((!copy && target.action !== 'revise') || !uuid(target.parentOperation) ||
      target.parentOperation === held.operation || target.binding !== undefined ||
      !/^\d+:\d+$/.test(target.pageId) || target.pageId === held.appendTo ||
      target.destination?.id === held.appendTo || target.destination?.name === held.page) return
  const operations = privateDir(join(base, 'operations'))
  const parent = read(join(privateDir(join(operations, target.parentOperation)), 'plan.json'))
  const drawing = parent.plan
  if (!sourceFree(drawing) || drawing.operation !== target.parentOperation ||
      parent.digest !== target.parentDigest || hash(drawing) !== parent.digest ||
      (drawing.appendTo && drawing.appendTo !== target.pageId)) return
  const ctx = copy ? loadPromotion(base, target.operation, receiptPaths)
    : loadRevision(base, target.operation, receiptPaths)
  if (!equal(ctx.plan, target) || ctx.documentHash !== held.documentHash ||
      (drawing.independentPage && ctx.index.pages.some(p => p.id === target.pageId))) return
  // A source-free recipe can still contain native instances. Require
  // every component dependency to belong to the reviewed drawing.
  const layers = (copy ? ctx.approved.data : ctx.reviewed).frames.flatMap(f => f.layers)
  const components = new Set(layers.filter(n => n.type === 'COMPONENT').map(n => n.id))
  if (layers.some(n => n.type === 'INSTANCE' && !components.has(n.mainComponentId))) return
  return drawing
}

function separatePage(base, target, plan, before, after, observedAt) {
  if (target.action !== 'explore') {
    target = reviewedDrawing(base, target, plan)
    if (!target) return false
  }
  if (!sourceFree(target) || target.title !== plan.title || target.documentHash !== plan.documentHash ||
      !uuid(target.operation) || target.operation === plan.operation || target.recipeHash === plan.recipeHash ||
      target.page === plan.page || !target.page || target.appendTo === plan.appendTo) return false
  const { record, data } = verifiedRead(base, target.index, ['index'])
  if (!matches(record, plan) || hash(data) !== target.indexHash || Date.parse(record.observedAt) <= observedAt ||
      !hasPage(data, plan) || (data.pageId === plan.appendTo && !equal(data.children, after))) return false
  const operations = privateDir(join(base, 'operations'))
  const saved = read(join(privateDir(join(operations, target.operation)), 'plan.json'))
  if (!equal(saved.plan, target) || saved.digest !== hash(target)) return false
  if (target.independentPage) return !data.pages.some(p => p.name === target.page)
  // Use the proposed page ID, never the operator's selected page. The
  // writer will independently capture and guard that page's own siblings.
  if (!hasPage(data, target) || (before.pages.some(p => p.id === target.appendTo) &&
      !hasPage(before, target))) return false
  return appendDependencies(base, target).length === 0
}

// The plugin and the host label failures differently. Neither diagnostic
// proves what was added. Require the durable permit and an interrupted
// writer, then rely on the tagged observer and independent page listing.
export function interruptedAppend(plan, issued, incident) {
  return sourceFree(plan) && /^[a-f0-9]{64}$/.test(plan.documentHash) &&
    plan.effect === 'append-draft-frames' && /^\d+:\d+$/.test(plan.appendTo) &&
    uuid(issued?.checkpoint) && issued.operation === plan.operation &&
    incident?.status === 'write-unresolved' && incident.role === 'writer' &&
    incident.at >= issued.at
}

function isolate(base, plan, roots, issued, incident, attempts, target) {
  if (!interruptedAppend(plan, issued, incident) || !Array.isArray(roots)) return
  // Desktop discovery checks a unique operation tag, page ID and name
  // before reporting this specific absence. A timeout alone proves none.
  const observations = attempts.filter(a => !unavailableRead(a))
  if (!observations.length || observations.some(a => a.at <= incident.at ||
      a.role !== 'observer' || a.stage !== 'observe' || a.reason !== 'draft-checkpoint-missing')) return
  // The permit independently pins the destination even when the user
  // was viewing another page. Only compare like-for-like index children.
  const { record, data:before } = verifiedRead(base, plan.index, ['index'])
  if (!matches(record, plan) || Date.parse(record.observedAt) > Date.parse(issued.at) ||
      hash(before) !== plan.indexHash || !hasPage(before, plan) ||
      (before.pageId === plan.appendTo && !equal(roots, before.children))) return

  // Inspect private evidence only. Require agreement across all later
  // listings of this page, including any taken for a subsequent proposal.
  const reads = privateDir(join(base, 'reads'))
  let evidence, after
  for (const id of readdirSync(reads).filter(uuid)) {
    const directory = privateDir(join(reads, id))
    if (!readdirSync(directory).length) continue
    // Without the receipt we cannot tell whether this read contradicted
    // an older listing. An incomplete read must keep the full barrier.
    const r = read(join(directory, 'receipt.json'))
    if (r.id !== id || !r.request?.kind || (r.request.kind === 'children' && !r.request.target)) return
    const listing = r.request?.kind === 'children' && r.request.target === plan.appendTo
    if ((!listing && r.request?.kind !== 'index') || r.documentHash !== plan.documentHash ||
        Date.parse(r.observedAt) <= Date.parse(incident.at)) continue
    const { data, record:checked } = verifiedRead(base, id, [r.request.kind])
    if (!equal(checked, r) || !matches(r, plan)) return
    if (!listing) {
      if (!hasPage(data, plan)) return
      if (data.pageId !== plan.appendTo) continue
    }
    const extra = data.children.slice(roots.length)
    if (!equal(roots, data.children.slice(0, roots.length)) || !extra.length || extra.length > 8 ||
        extra.some(c => c.type !== 'FRAME') || (after && !equal(after, data.children))) return
    after = data.children
    if (listing && r.session !== record.session && Date.parse(r.observedAt) > Date.parse(observations[0].at) &&
        (!evidence || r.observedAt < evidence.observedAt)) evidence = r
  }
  if (!evidence) return { appendPageId:plan.appendTo }
  // Invalid target evidence denies this proposal without changing the
  // independent diagnosis of the earlier operation.
  let independent = false
  if (target) {
    try { independent = separatePage(base, target, plan, before, after, Date.parse(evidence.observedAt)) }
    catch { /* no exception for a damaged proposal */ }
  }
  return {
    restriction:'affected-designs',
    heldAppend:{ pageId:plan.appendTo, before:roots.length, observedAdditions:after.length - roots.length,
      childrenReceipt:evidence.id },
    ...(target && { independent })
  }
}

export function appendHold(...args) {
  // Missing or damaged supplemental reads leave the full barrier intact.
  try { return isolate(...args) } catch { return undefined }
}
