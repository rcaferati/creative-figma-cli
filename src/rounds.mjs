import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { inspect, needsAttention } from './journal.mjs'
import { digest, privateDir } from './local.mjs'
import { promotionHistory, read, uuid, verifiedRead } from './plan.mjs'
import { verify } from './verify.mjs'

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
  if (membership && !active && row.action === 'explore' && row.disputedBounds &&
      row.restriction === 'affected-designs' && row.acknowledged) return row
  valid(row.action === 'explore' && row.status === 'verified' && row.issued)
  // A new review can repair a failed observation of the active draft.
  // It cannot introduce another page or justify a follow-up write.
  if (!active || ctx.plan.action !== 'explore') valid(!needsAttention(row))
  return row
}

// A later round may have started on another page. Stage only the additional
// page IDs pinned by verified receipts with this draft in their exact prefix.
// A page name, live stamp or current selection cannot authorize another read.
export function roundBases(ctx) {
  const { plan, index, dir, paths: { base } } = ctx
  let pageId = plan.pageId
  if (plan.action === 'explore') {
    const file = ['created.json', 'recovered.json'].map(name => join(dir, name)).find(existsSync)
    if (!file) return []
    pageId = read(file).pageId
  }
  const prefix = [...index.pages, { id: pageId, name: plan.page }]
  const folder = privateDir(join(base, 'operations'))
  const ids = new Set()
  for (const operation of readdirSync(folder).filter(uuid)) {
    if (operation === (plan.parentOperation ?? plan.operation)) continue
    try {
      const entry = privateDir(join(folder, operation))
      const { plan: later, digest: sum } = read(join(entry, 'plan.json'))
      if (later.operation !== operation || later.title !== plan.title || !sameDocument(ctx, later) || !equal(later.binding, plan.binding) ||
          later.action !== 'explore' || sum !== hash(later) || !existsSync(join(entry, 'issued.json'))) continue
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
  const held = !!row.disputedBounds
  const creation = held && read(join(dir, 'created.json'))
  const review = held ? { pageId: creation.pageId, binding: plan.binding,
    frames: creation.frameIds.map(id => ({ id })), derivations: creation.derivations }
    : read(join(privateDir(join(dir, row.verification.receipt)), 'verified.json'))
  valid(sameDocument(ctx, plan) && equal(plan.binding, ctx.plan.binding) && equal(review.binding, plan.binding) &&
    plan.title === ctx.plan.title && plan.page === page.name &&
    permit.checkpoint === stamp.checkpoint && review.pageId === page.id &&
    equal(review.frames.map(frame => frame.id), stamp.frameIds) &&
    equal(review.derivations?.map(({ layers, ...claim }) => claim), stamp.derivations))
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
function earlierOwner(ctx, plan, stamps) {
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
function confirmedPromotion(ctx, page, stamp, owners, stamps) {
  const { operation } = stamp
  valid(uuid(operation) && equal(stamp, { pageId: page.id, operation, promotion: true }))
  const row = inspect(ctx.paths.base, operation)
  const held = row.status === 'promoted-unverified' && row.restriction === 'affected-designs' &&
    row.execution === 'confirmed' && row.rendering === 'review-required' && row.acknowledged
  valid(row.action === 'promote' && row.issued && (held || (row.status === 'verified' && !needsAttention(row))))
  const dir = privateDir(join(privateDir(join(ctx.paths.base, 'promotions')), operation))
  const { plan } = read(join(dir, 'plan.json'))
  const owner = owners.get(plan.parentOperation) ?? earlierOwner(ctx, plan, stamps)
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

// Child operations use their own permits. They must still refer to the
// original verified page, even when the page index has not grown.
export function checkDerivedParent(ctx, state) {
  const { pageId, parentOperation } = ctx.plan
  const matches = state.rounds?.filter(stamp => stamp.pageId === pageId || stamp.operation === parentOperation)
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
    ['copy-layer-mismatch', 'copy-bounds-mismatch'].includes(failure.reason) && ctx.plan.indexHash === hash(ctx.index))
  const draft = read(join(ctx.dir, 'created.json'))
  const permit = read(join(ctx.dir, 'issued.json'))
  valid(page.id === draft.pageId && page.name === ctx.plan.page && uuid(permit.checkpoint) &&
    equal(request, { pageId: page.id, frameIds: draft.frameIds }) &&
    equal(stamp, { pageId: page.id, operation: ctx.plan.operation, checkpoint: permit.checkpoint,
      frameIds: draft.frameIds, derivations: draft.derivations }))
  return { after: failure.at, order: draft.order, established: !!row.disputedBounds }
}

// Keep the original index and active draft in place. A verified round may
// precede or follow a registered promotion. Its own signed-off starting
// index must match the exact prefix and the children on its own base page.
export function extendRounds(ctx, state, expected, newPage, reviewRequest) {
  try {
    const { pages } = state.index
    const start = ctx.index.pages.length
    const required = expected.pages
    verify({ kind: 'index' }, state.index)
    valid(newPage && pages.length > required.length && Array.isArray(state.rounds) &&
      equal(state.index, { ...expected, pages }) && required[start].id === newPage &&
      equal(pages.slice(0, start + 1), required.slice(0, start + 1)))
    const pageIds = new Set(pages.map(page => page.id))
    const stamps = new Map(), operations = new Set(), bases = new Map()
    for (const stamp of state.rounds) {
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
    const repair = pendingCopy(ctx, reviewRequest, pages[start], stamps.get(newPage))
    if (repair) valid(required.length === start + 1)
    const active = !repair && confirmed(ctx, pages[start], stamps.get(newPage), ctx.index, true)
    const owners = new Map()
    if (active) owners.set(active.stamp.operation, active)
    const ids = new Set(required.map(page => page.id))
    const names = new Set(required.map(page => page.name))
    const expanded = required.slice(0, start + 1)
    let next = start + 1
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
        confirmedPromotion(ctx, page, stamp, owners, stamps)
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
