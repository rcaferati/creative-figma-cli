import { existsSync, readdirSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { inspect, needsAttention } from './journal.mjs'
import { digest, privateDir } from './local.mjs'
import { promotionHistory, promotionReceipt, read, uuid, verifiedRead } from './plan.mjs'
import { paintFailure } from './ink-review.mjs'
import { verify } from './verify.mjs'
import { destinationFrames, priorInk } from './destination.mjs'

const valid = condition => check(condition, 'index-changed')
const hash = value => digest(JSON.stringify(value))
const sameDocument = (ctx, plan) => ctx.documentHash === undefined || ctx.documentHash === plan.documentHash

// Never call loadPlan/ready here. The active worker owns the staged bridge.
// The journal independently checks the plan, permit, creation (including
// recovery), review receipt and every saved layer/PNG digest.
function verified(ctx, operation, active = false, membership = false) {
  valid(uuid(operation))
  const row = inspect(ctx.paths.base, operation)
  // A held draft can establish an intervening page, never supply a
  // verified parent, reference, promotion owner or write baseline.
  if (membership && !active && row.action === 'explore' && row.disputedBounds !== undefined &&
      row.restriction === 'affected-designs' && row.acknowledged) return row
  valid(row.action === 'explore' && row.status === 'verified' && row.issued)
  // A new review can repair a failed observation of the active draft.
  // It cannot introduce another page or justify a follow-up write.
  if (!active || ctx.plan.action !== 'explore') valid(!needsAttention(row))
  return row
}

// Cross-parent evidence is available only within one proven document.
// A name, an orphaned receipt or an unbound legacy entry never adds scope.
function* relatedPromotions(ctx, match) {
  if (!ctx.plan.binding && !ctx.documentHash) return
  const base = ctx.paths.base
  const folder = join(base, 'promotions')
  if (!existsSync(folder)) return
  for (const operation of readdirSync(privateDir(folder)).filter(uuid)) {
    try {
      const dir = privateDir(join(folder, operation))
      if (!existsSync(join(dir,'verified.json'))) continue
      const { plan:proposal, digest:sum } = read(join(dir,'plan.json'))
      if (proposal.action !== 'promote' || proposal.operation !== operation || !uuid(proposal.parentOperation) ||
          proposal.title !== ctx.plan.title || !equal(proposal.binding, ctx.plan.binding) ||
          sum !== hash(proposal) || !match(proposal)) continue
      const parentDir = privateDir(join(privateDir(join(base,'operations')),proposal.parentOperation))
      const { plan:parent, digest:parentSum } = read(join(parentDir,'plan.json'))
      if (parent.action !== 'explore' || parent.operation !== proposal.parentOperation ||
          parent.documentHash !== ctx.documentHash || !equal(parent.binding, ctx.plan.binding) ||
          parent.title !== proposal.title || parent.page !== proposal.page || parent.appendTo !== proposal.appendTo ||
          parentSum !== proposal.parentDigest || hash(parent) !== parentSum) continue
      const { data, record } = verifiedRead(base, parent.index, ['index'])
      if (hash(data) !== parent.indexHash || record.documentHash !== parent.documentHash ||
          !equal(record.browser, parent.binding) || record.titleHash !== digest(parent.title)) continue
      const report = promotionReceipt(dir,proposal,sum)
      const row = inspect(base,operation)
      if (row.status !== 'verified' || needsAttention(row)) continue
      const review = verified(ctx,parent.operation)
      const original = read(join(privateDir(join(parentDir,review.verification.receipt)), 'verified.json'))
      if (original.pageId !== proposal.pageId || !proposal.picks.every(p => original.frames.some(f => f.id === p.source))) continue
      yield { proposal, parent, report, dir }
    } catch {
      // Missing evidence cannot explain a live page, batch or suffix.
    }
  }
}

// An ID outside the starting index needs its own chain of independently
// verified receipts, anchored to the creating promotion. For recovery we
// validate the proposal's frozen prefix, never a later copy as its own proof.
export function sharedDestination(ctx, id, live, frozen = false) {
  if (typeof id !== 'string' || !/^\d+:\d+$/.test(id)) return
  const chain = [...relatedPromotions(ctx, p => p.destination.create || p.destination.id === id)]
    .filter(({ report }) => report.destination.id === id)
    .sort((a,b) => a.proposal.destination.order.length - b.proposal.destination.order.length)
  const creator = chain[0]
  if (!creator?.proposal.destination.create || chain.some((e,i) => i && e.proposal.destination.create)) return
  const page = creator.report.destination
  if (live !== undefined) {
    const result = destinationFrames(live)
    const tags = []
    const stamp = creator.proposal.operation
    valid(live?.stamp === stamp && live.id === id && live.name === page.name && live.tags.length > 0)
    for (const { proposal, report, dir } of chain) {
      if (frozen && proposal.destination.order.length >= live.tags.length) break
      valid(equal(report.destination, page) && equal(proposal.destination.order, tags.map(t => t.id)))
      tags.push(...report.copies.map(c => ({ id:c.copy, operation:proposal.operation, source:c.source })))
      const saved = read(join(privateDir(join(dir, win32.basename(report.directory))), 'scope.json')).destination
      valid(saved.id === id && saved.name === page.name && saved.stamp === stamp &&
        equal(saved.tags, tags) && equal(live.tags.slice(0,tags.length), tags))
      priorInk(destinationFrames(saved), result)
    }
    valid(equal(tags, live.tags))
  }
  return page
}

// A later round may have started on another page. Stage only the additional
// page IDs pinned by verified receipts with this draft in their exact prefix.
// A page name, live stamp or current selection cannot authorize another read.
export function roundBases(ctx, additions, batches) {
  const { plan, index, dir, paths: { base } } = ctx
  let pageId = plan.pageId
  if (plan.action === 'explore') {
    const file = ['created.json', 'recovered.json'].map(name => join(dir, name)).find(existsSync)
    if (!file) return []
    pageId = read(file).pageId
  }
  if (batches) {
    // Read the per-operation marker only for an earlier, promoted batch.
    const seen = new Set()
    for (const { proposal, parent, report } of relatedPromotions(ctx, p => p.destination.create &&
      p.appendTo && p.parentOperation !== (plan.parentOperation ?? plan.operation))) {
      if (!seen.has(parent.operation) && !index.pages.some(page => page.id === report.destination.id)) {
        batches.push({ pageId:proposal.pageId, operation:parent.operation })
        seen.add(parent.operation)
      }
    }
  }
  const prefix = plan.appendTo ? index.pages : [...index.pages, { id: pageId, name: plan.page }]
  const folder = privateDir(join(base, 'operations'))
  const ids = new Set()
  for (const operation of readdirSync(folder).filter(uuid)) {
    if (operation === (plan.parentOperation ?? plan.operation)) continue
    try {
      const entry = privateDir(join(folder, operation))
      const { plan: later, digest: sum } = read(join(entry, 'plan.json'))
      if (later.operation !== operation || later.title !== plan.title || !sameDocument(ctx, later) || !equal(later.binding, plan.binding) ||
          later.action !== 'explore' || sum !== hash(later) || !existsSync(join(entry, 'issued.json'))) continue
      if (later.appendTo) {
        // An extension never introduces a new page into the round history.
        // Exclude only proven later batches from an original page's membership.
        if (additions && later.appendTo === pageId && later.page === plan.page) {
          const row = verified(ctx, operation)
          const review = read(join(privateDir(join(entry, row.verification.receipt)), 'verified.json'))
          const created = read(join(entry, existsSync(join(entry, 'created.json')) ? 'created.json' : 'recovered.json'))
          const permit = read(join(entry, 'issued.json'))
          valid(review.pageId === pageId && equal(created.frameIds, review.frames.map(f => f.id)))
          additions.push({ operation, members:created.members, checkpoint:permit.checkpoint })
        }
        continue
      }
      const { data, record } = verifiedRead(base, later.index, ['index'])
      if (data.pageId === index.pageId || record.documentHash !== later.documentHash || !equal(record.browser, plan.binding) ||
          record.titleHash !== digest(plan.title) || later.indexHash !== hash(data) ||
          !equal(data.pages.slice(0, prefix.length), prefix)) continue
      verified(ctx, operation, false, true)
      ids.add(data.pageId)
    } catch {
      // A damaged record cannot add scope. Matching live pages will still
      // require an independent, intact receipt below or fail closed.
    }
  }
  return [...ids].sort()
}

function confirmed(ctx, page, stamp, prefix, active, bases, membership = false) {
  valid(stamp && stamp.promotion === undefined && uuid(stamp.checkpoint))
  const { operation } = stamp
  const { base } = ctx.paths
  const row = verified(ctx, operation, active, membership)
  const dir = privateDir(join(privateDir(join(base, 'operations')), operation))
  const proposal = read(join(dir, 'plan.json'))
  const { plan } = proposal
  const permit = read(join(dir, 'issued.json'))
  const held = row.disputedBounds !== undefined
  const creation = held && read(join(dir, 'created.json'))
  const review = held ? { pageId: creation.pageId, binding: plan.binding,
    frames: creation.frameIds.map(id => ({ id })), derivations: creation.derivations }
    : read(join(privateDir(join(dir, row.verification.receipt)), 'verified.json'))
  valid(sameDocument(ctx, plan) && equal(plan.binding, ctx.plan.binding) && equal(review.binding, plan.binding) &&
    plan.title === ctx.plan.title && plan.page === page.name &&
    permit.checkpoint === stamp.checkpoint && review.pageId === page.id &&
    equal(review.frames.map(frame => frame.id), stamp.frameIds) &&
    equal(review.derivations?.map(({ layers, ...claim }) => claim), stamp.derivations))
  if (plan.appendTo) {
    const created = read(join(dir, existsSync(join(dir,'created.json')) ? 'created.json' : 'recovered.json'))
    valid(plan.appendTo === page.id && stamp.pageId === page.id && equal(stamp.members, created.members) &&
      equal(created.members.filter(id => stamp.frameIds.includes(id)), review.order))
  }
  if (active) {
    const parent = ctx.plan.action !== 'explore'
    valid(plan.indexHash === hash(prefix) && operation === (parent ? ctx.plan.parentOperation : ctx.plan.operation) &&
      proposal.digest === (parent ? ctx.plan.parentDigest : ctx.digest))
    if (parent) valid(ctx.plan.pageId === page.id && equal(ctx.request.frameIds, stamp.frameIds))
  } else {
    const { record, data } = verifiedRead(base, plan.index, ['index'])
    valid(record.documentHash === plan.documentHash && equal(record.browser, plan.binding) && record.titleHash === digest(ctx.plan.title) &&
      plan.indexHash === hash(data) && equal(data.pages, prefix.pages))
    // An older source is already inside the active draft's pinned index.
    // Only rounds extending that index can add another live base to read.
    if (prefix.pages.length > ctx.index.pages.length) {
      const { pageId } = data
      const children = pageId === prefix.pageId ? prefix.children : bases.get(pageId)
      valid(equal(data, { ...prefix, pageId, children }))
    }
    prefix = data
  }
  return { stamp, page, held, digest: proposal.digest, index: prefix, registered: [], issuedAt: permit.at }
}

// A source need not be the preceding page. Resolve it by immutable operation,
// even when the intervening draft already pinned the source in its prefix.
function earlierOwner(ctx, plan, stamps, batches, expanded) {
  if (plan.appendTo) {
    const batch = batches.get(plan.parentOperation)
    const page = expanded.find(p => p.id === plan.pageId)
    valid(batch && page && page.id === plan.appendTo && batch.pageId === page.id &&
      batch.marker?.operation === plan.parentOperation && equal(batch.order, batch.marker.members))
    const folder = privateDir(join(privateDir(join(ctx.paths.base, 'operations')), plan.parentOperation))
    const parent = read(join(folder, 'plan.json')).plan
    const { data } = verifiedRead(ctx.paths.base, parent.index, ['index'])
    valid(parent.appendTo === page.id && data.pages.some(p => equal(p, page)) &&
      equal(data.pages, expanded.slice(0, data.pages.length)))
    const owner = confirmed(ctx, page, batch.marker, data, false)
    const history = promotionHistory(ctx.paths, plan.parentOperation).registered
    const ids = new Set(history.map(p => p.id))
    owner.registered = expanded.slice(data.pages.length).filter(p => ids.has(p.id))
    valid(equal(history.slice(0,owner.registered.length), owner.registered))
    return owner
  }
  const { pages } = ctx.index
  const i = pages.findIndex(page => page.id === plan.pageId)
  valid(i >= 0)
  const owner = confirmed(ctx, pages[i], stamps.get(plan.pageId), { pages: pages.slice(0, i) }, false)
  valid(owner.stamp.operation === plan.parentOperation)
  const history = promotionHistory(ctx.paths, plan.parentOperation).registered
  const ids = new Set(history.map(p => p.id))
  owner.registered = pages.slice(i + 1).filter(p => ids.has(p.id))
  valid(equal(history.slice(0, owner.registered.length), owner.registered))
  return owner
}

// The journal reproduces both captures of a held copy before restricting it
// to affected designs. That proves page presence only, never eligibility as
// a destination or as the source of another write.
function confirmedPromotion(ctx, page, stamp, owners, stamps, batches, expanded) {
  const { operation } = stamp
  valid(uuid(operation) && equal(stamp, { pageId: page.id, operation, promotion: true }))
  const row = inspect(ctx.paths.base, operation)
  const held = row.status === 'promoted-unverified' && row.restriction === 'affected-designs' &&
    row.execution === 'confirmed' && row.rendering === 'review-required' && row.acknowledged
  valid(row.action === 'promote' && row.issued && (held || (row.status === 'verified' && !needsAttention(row))))
  const dir = privateDir(join(privateDir(join(ctx.paths.base, 'promotions')), operation))
  const { plan } = read(join(dir, 'plan.json'))
  const owner = owners.get(plan.parentOperation) ?? earlierOwner(ctx, plan, stamps, batches, expanded)
  const receipt = held ? (row.lastConflict ?? row.latestAttempt ?? row.interruption).renderCheck[1].receipt : row.verification.receipt
  const after = privateDir(join(dir, receipt))
  const report = held ? read(join(dir, 'promoted.json')) : read(join(after, 'verified.json'))
  const { destination, index, parentOperation } = read(join(after, 'scope.json'))
  valid(equal(plan.binding, ctx.plan.binding) && (held || equal(report.binding, plan.binding)) &&
    plan.title === ctx.plan.title && plan.parentOperation === owner.stamp.operation &&
    parentOperation === plan.parentOperation && equal(index, owner.index) &&
    plan.parentDigest === owner.digest && plan.pageId === owner.page.id && plan.page === owner.page.name &&
    plan.picks.length && plan.picks.every(pick => owner.stamp.frameIds.includes(pick.source)) &&
    plan.destination.create === true && plan.destination.id === null && plan.destination.name === page.name &&
    equal(plan.registered, owner.registered) &&
    equal(report.destination, page) && destination.stamp === operation &&
    destination.id === page.id && destination.name === page.name)
  if (!held) owner.registered.push(page)
  owners.set(plan.parentOperation, owner)
}

// Reopening an earlier draft can expose new siblings on its indexed
// reference page. Accept complete verified batches in their original order.
// Never use a pending copy to establish its own baseline.
export function extendIndexChildren(ctx, expected, actual) {
  const { plan, paths:{ base } } = ctx
  valid(Array.isArray(actual))
  const prior = (ctx.copies ?? []).filter(c => c.destination.id === expected.pageId && c.operation !== plan.operation)
  valid(prior.every(c => c.parentDigest === (plan.parentDigest ?? ctx.digest)))
  for (const { proposal, report } of relatedPromotions(ctx, p => !p.destination.create &&
      p.destination.id === expected.pageId && p.destination.order.length >= expected.children.length &&
      p.operation !== plan.operation && p.parentOperation !== (plan.parentOperation ?? plan.operation))) {
    valid(report.destination.name === expected.pages.find(page => page.id === expected.pageId)?.name)
    prior.push({ destination:proposal.destination,
      children:report.copies.map(({ copy }, i) => ({ id:copy, name:proposal.picks[i].name, type:'FRAME' })) })
  }
  if (!prior.length && actual.length <= expected.children.length) return
  const batches = new Map()
  if (actual.length > expected.children.length) {
    const folder = privateDir(join(base, 'operations'))
    for (const operation of readdirSync(folder).filter(uuid)) {
      try {
        const dir = privateDir(join(folder, operation))
        const { plan:later, digest:sum } = read(join(dir, 'plan.json'))
        if (later.appendTo !== expected.pageId || later.title !== plan.title || later.operation !== operation ||
            !sameDocument(ctx, later) || !equal(plan.binding, later.binding) || hash(later) !== sum) continue
        const { data, record } = verifiedRead(base, later.index, ['index'])
        if (data.pageId !== expected.pageId || data.children.length < expected.children.length ||
            record.documentHash !== later.documentHash || !equal(record.browser, later.binding) ||
            record.titleHash !== digest(plan.title) || hash(data) !== later.indexHash ||
            !equal(data.children, actual.slice(0, data.children.length))) continue
        const row = verified(ctx, operation)
        const review = read(join(privateDir(join(dir, row.verification.receipt)), 'verified.json'))
        const created = read(join(dir, existsSync(join(dir, 'created.json')) ? 'created.json' : 'recovered.json'))
        valid(review.pageId === expected.pageId && review.order.length > 0 && equal(created.members, review.order))
        const frames = review.order.map(id => ({ id, name:review.frames.find(n => n.id === id).name, type:'FRAME' }))
        if (equal(actual.slice(data.children.length, data.children.length + frames.length), frames)) {
          batches.set(data.children.length, frames)
        }
      } catch {
        // Unrelated or damaged receipts cannot expand the index.
      }
    }
  }
  const appendKnown = () => {
    while (batches.has(expected.children.length)) expected.children.push(...batches.get(expected.children.length))
  }
  appendKnown()
  for (const copy of prior.sort((a,b) => a.destination.order.length - b.destination.order.length)) {
    const pos = expected.children.length
    valid(equal(copy.destination.order, expected.children.map(n => n.id)) &&
      equal(actual.slice(pos, pos + copy.children.length), copy.children))
    expected.children.push(...copy.children)
    appendKnown()
  }
}

// Child operations use their own permits. They must still refer to the
// original verified page, even when the page index has not grown.
export function checkDerivedParent(ctx, state) {
  const { pageId, parentOperation } = ctx.plan
  if (ctx.plan.appendTo) {
    const stamp = state.append?.marker
    valid(stamp?.operation === parentOperation && stamp.pageId === pageId)
    confirmed(ctx, { id:pageId, name:ctx.plan.page }, stamp, ctx.index, true)
    return
  }
  const matches = state.rounds?.filter(stamp => stamp.kind !== 'batch' && (stamp.pageId === pageId || stamp.operation === parentOperation))
  valid(matches?.length === 1 && matches[0].pageId === pageId)
  confirmed(ctx, { id: pageId, name: ctx.plan.page }, matches[0], ctx.index, true)
}

// A copy comparison can fail after both the writer and the independent
// observer confirmed the original index. If another verified exploration
// subsequently used that draft as its base, its pinned children can witness
// the original roots for a read-only recheck. Never use this for the first
// confirmation, a lost acknowledgment, a new write or an unrelated round.
function pendingCopy(ctx, request, page, stamp) {
  if (!request || ctx.plan.action !== 'explore' || !ctx.plan.derive) return
  const row = inspect(ctx.paths.base, ctx.plan.operation)
  if (row.status !== 'created-unverified') return
  const failure = row.interruption
  valid(row.issued && row.acknowledged && failure?.role === 'observer' && failure.stage === 'verify' &&
    (failure.reason === 'copy-layer-mismatch' || paintFailure(failure.reason)) && ctx.plan.indexHash === hash(ctx.index))
  const draft = read(join(ctx.dir, 'created.json'))
  const permit = read(join(ctx.dir, 'issued.json'))
  valid(page.id === draft.pageId && page.name === ctx.plan.page && uuid(permit.checkpoint) &&
    equal(request, { pageId: page.id, frameIds: draft.frameIds }) &&
    equal(stamp, { pageId: page.id, operation: ctx.plan.operation, checkpoint: permit.checkpoint,
      frameIds: draft.frameIds, derivations: draft.derivations }))
  return { after: failure.at, order: draft.order, established: row.disputedBounds !== undefined }
}

// Keep the original index and active draft in place. A verified round may
// precede or follow a registered promotion. Its own signed-off starting
// index must match the exact prefix and the children on its own base page.
export function extendRounds(ctx, state, expected, newPage, reviewRequest) {
  try {
    const { pages } = state.index
    const start = ctx.index.pages.length
    const shared = !!ctx.plan.appendTo
    const end = shared ? start : start + 1
    const required = expected.pages
    verify({ kind: 'index' }, state.index)
    valid(newPage && pages.length > required.length && Array.isArray(state.rounds) &&
      equal(state.index, { ...expected, pages }) && (shared ? ctx.plan.appendTo === newPage : required[start].id === newPage) &&
      equal(pages.slice(0, end), required.slice(0, end)))
    const pageIds = new Set(pages.map(page => page.id))
    const stamps = new Map(), operations = new Set(), bases = new Map(), batches = new Map()
    for (const stamp of state.rounds) {
      if (stamp.kind === 'batch') {
        valid(pageIds.has(stamp.pageId) && uuid(stamp.operation) && !operations.has(stamp.operation))
        batches.set(stamp.operation, stamp)
        operations.add(stamp.operation)
        continue
      }
      if (stamp.kind === 'children') {
        const { target } = stamp
        valid(pageIds.has(target) && target !== ctx.index.pageId && !bases.has(target))
        verify({ kind: 'children', target }, stamp)
        bases.set(target, stamp.children)
        continue
      }
      valid(pageIds.has(stamp.pageId) && !stamps.has(stamp.pageId) && !operations.has(stamp.operation))
      stamps.set(stamp.pageId, stamp)
      operations.add(stamp.operation)
    }
    const repair = !shared && pendingCopy(ctx, reviewRequest, pages[start], stamps.get(newPage))
    if (repair) valid(required.length === end)
    const active = !repair && confirmed(ctx, shared ? pages.find(p => p.id === newPage) : pages[start],
      shared ? state.append?.marker : stamps.get(newPage), ctx.index, true)
    const owners = new Map()
    if (active) owners.set(active.stamp.operation, active)
    const ids = new Set(required.map(page => page.id))
    const names = new Set(required.map(page => page.name))
    const expanded = required.slice(0, end)
    let next = end
    let previousPromotion
    for (const page of pages.slice(next)) {
      const stamp = stamps.get(page.id)
      const requiredPage = equal(page, required[next])
      const registered = requiredPage && ctx.registered?.some(p => p.id === page.id)
      if (registered) valid(stamp?.promotion === true)
      else if (requiredPage && ctx.plan.destination?.create) {
        valid(stamp?.promotion === true && stamp.operation === ctx.plan.operation)
      }
      // Different parents have independent registries. Keep their appended
      // pages in issue order too, including when one is an active destination.
      if (stamp?.promotion) {
        valid(uuid(stamp.operation))
        const dir = privateDir(join(privateDir(join(ctx.paths.base, 'promotions')), stamp.operation))
        const issued = read(join(dir, 'issued.json'))
        valid(issued.operation === stamp.operation && (!previousPromotion || issued.at > previousPromotion))
        if (registered) {
          const report = read(join(dir, 'verified.json'))
          valid(report.operation === stamp.operation && report.parentOperation === active.stamp.operation &&
            equal(report.destination, page))
        }
        previousPromotion = issued.at
      }
      if (requiredPage) {
        active.registered.push(page)
        expanded.push(required[next++])
        continue
      }
      valid(!ids.has(page.id) && !names.has(page.name))
      if (stamp?.promotion) {
        valid(!repair || expanded.length > start + 1)
        confirmedPromotion(ctx, page, stamp, owners, stamps, batches, expanded)
      } else {
        const owner = confirmed(ctx, page, stamp, { ...ctx.index, pages: expanded }, false, bases, true)
        if (!owner.held) owners.set(stamp.operation, owner)
        if (repair && !repair.established && expanded.length === start + 1) {
          valid(owner.issuedAt > repair.after && owner.index.pageId === newPage &&
            owner.index.children.every(child => child.type === 'FRAME') &&
            equal(owner.index.children.map(child => child.id), repair.order))
        }
      }
      names.add(page.name)
      expanded.push({ id: page.id, name: page.name })
    }
    valid(next === required.length)
    expected.pages = expanded
  } catch {
    // Unknown IDs, missing private evidence and drift have the same public
    // outcome. Never expose journal paths or arbitrary document strings.
    throw new Error('index-changed')
  }
}
