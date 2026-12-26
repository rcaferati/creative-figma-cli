import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { inspect } from './journal.mjs'
import { digest, privateDir } from './local.mjs'
import { read, uuid, verifiedRead } from './plan.mjs'
import { verify } from './verify.mjs'

const valid = condition => check(condition, 'index-changed')
const hash = value => digest(JSON.stringify(value))

// Never call loadPlan/ready here. The active worker owns the staged bridge.
// The journal independently checks the plan, permit, creation (including
// recovery), review receipt and every saved layer/PNG digest.
function verified(ctx, operation, action, active = false) {
  valid(uuid(operation))
  const row = inspect(ctx.paths.base, operation)
  valid(row.action === action && row.status === 'verified' && row.issued)
  // A new review can repair a failed observation of the active draft.
  // It cannot introduce another page or justify a follow-up write.
  if ((!active || ctx.plan.action !== 'explore') && row.latestAttempt && row.latestAttempt.status !== 'verified') {
    valid(row.latestAttempt.at < row.verifiedAt)
  }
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
      if (later.operation !== operation || later.title !== plan.title || !equal(later.binding, plan.binding) ||
          later.action !== 'explore' || sum !== hash(later) || !existsSync(join(entry, 'issued.json'))) continue
      const { data, record } = verifiedRead(base, later.index, ['index'])
      if (data.pageId === index.pageId || !equal(record.browser, plan.binding) ||
          record.titleHash !== digest(plan.title) || later.indexHash !== hash(data) ||
          !equal(data.pages.slice(0, prefix.length), prefix)) continue
      verified(ctx, operation, 'explore')
      ids.add(data.pageId)
    } catch {
      // A damaged record cannot add scope. Matching live pages will still
      // require an independent, intact receipt below or fail closed.
    }
  }
  return [...ids].sort()
}

function confirmed(ctx, page, stamp, prefix, active, bases) {
  valid(stamp && stamp.promotion === undefined && uuid(stamp.checkpoint))
  const { operation } = stamp
  const { base } = ctx.paths
  const row = verified(ctx, operation, 'explore', active)
  const dir = privateDir(join(privateDir(join(base, 'operations')), operation))
  const proposal = read(join(dir, 'plan.json'))
  const { plan } = proposal
  const permit = read(join(dir, 'issued.json'))
  const review = read(join(privateDir(join(dir, row.verification.receipt)), 'verified.json'))
  valid(equal(plan.binding, ctx.plan.binding) && equal(review.binding, plan.binding) &&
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
    const pageId = data.pageId
    const children = pageId === prefix.pageId ? prefix.children : bases.get(pageId)
    valid(equal(record.browser, plan.binding) && record.titleHash === digest(ctx.plan.title) &&
      plan.indexHash === hash(data) && equal(data, { ...prefix, pageId, children }))
    return { stamp, page, digest: proposal.digest, index: data, registered: [] }
  }
}

// A later draft's own index has already matched its entire prefix. Only
// its consecutive, independently verified new pages may extend that prefix.
// They never enter the active draft's list of eligible destinations.
function confirmedPromotion(ctx, page, stamp, owner) {
  const { operation } = stamp
  valid(owner && equal(stamp, { pageId: page.id, operation, promotion: true }))
  const row = verified(ctx, operation, 'promote')
  const dir = privateDir(join(privateDir(join(ctx.paths.base, 'promotions')), operation))
  const { plan } = read(join(dir, 'plan.json'))
  const after = privateDir(join(dir, row.verification.receipt))
  const report = read(join(after, 'verified.json'))
  const { destination, index, parentOperation } = read(join(after, 'scope.json'))
  valid(equal(plan.binding, ctx.plan.binding) && equal(report.binding, plan.binding) &&
    plan.title === ctx.plan.title && plan.parentOperation === owner.stamp.operation &&
    parentOperation === plan.parentOperation && equal(index, owner.index) &&
    plan.parentDigest === owner.digest && plan.pageId === owner.page.id && plan.page === owner.page.name &&
    plan.picks.length && plan.picks.every(pick => owner.stamp.frameIds.includes(pick.source)) &&
    plan.destination.create === true && plan.destination.id === null && equal(plan.registered, owner.registered) &&
    equal(report.destination, page) && destination.stamp === operation &&
    destination.id === page.id && destination.name === page.name)
  owner.registered.push(page)
}

// Child operations use their own permits. They must still refer to the
// original verified page, even when the page index has not grown.
export function checkDerivedParent(ctx, state) {
  const { pageId, parentOperation } = ctx.plan
  const matches = state.rounds?.filter(stamp => stamp.pageId === pageId || stamp.operation === parentOperation)
  valid(matches?.length === 1 && matches[0].pageId === pageId)
  confirmed(ctx, { id: pageId, name: ctx.plan.page }, matches[0], ctx.index, true)
}

// Keep the original index and active draft in place. A verified round may
// precede or follow a registered promotion. Its own signed-off starting
// index must match the exact prefix and the children on its own base page.
export function extendRounds(ctx, state, expected, newPage) {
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
    confirmed(ctx, pages[start], stamps.get(newPage), ctx.index, true)
    const ids = new Set(required.map(page => page.id))
    const names = new Set(required.map(page => page.name))
    const expanded = required.slice(0, start + 1)
    let next = start + 1
    let owner
    for (const page of pages.slice(next)) {
      if (equal(page, required[next])) {
        owner = undefined
        expanded.push(required[next++])
        continue
      }
      valid(!ids.has(page.id) && !names.has(page.name))
      const stamp = stamps.get(page.id)
      if (stamp?.promotion) confirmedPromotion(ctx, page, stamp, owner)
      else owner = confirmed(ctx, page, stamp, { ...ctx.index, pages: expanded }, false, bases)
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
