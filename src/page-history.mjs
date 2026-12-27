// Only for rechecks of an independently verified effect. Reconstruct page
// membership from complete, ordered receipts. Never use the live result to
// invent its own baseline, or let a sibling amend the selected frames.
import { isDeepStrictEqual as equal } from 'node:util'
import { join } from 'node:path'
import { existsSync, readdirSync } from 'node:fs'
import { check } from './commands.mjs'
import { digest, privateDir } from './local.mjs'
import { read, uuid, verifiedRead } from './plan.mjs'
import { readPrivate } from './private-platform.mjs'
import { compareScope } from './verify-copy.mjs'
import { sameRaster } from './pixel-diff.mjs'
import { destinationFrames, sameDestination } from './destination.mjs'

const valid = ok => check(ok, 'scope-changed')
const hash = v => digest(JSON.stringify(v))

// The first observation is the boundary. A review made after another
// operation cannot be used as evidence of the earlier operation's output.
function initial(entry) {
  const prefix = entry.action === 'explore' ? 'review-' : 'after-'
  const receipts = []
  for (const name of readdirSync(privateDir(entry.dir))) {
    if (!name.startsWith(prefix) || !uuid(name.slice(prefix.length))) continue
    const dir = privateDir(join(entry.dir,name))
    if (!existsSync(join(dir,'verified.json'))) continue
    const proof = read(join(dir,'verified.json'))
    if (!proof.viewportBaseline) receipts.push({ dir, proof, name })
  }
  const first = receipts.sort((a,b) => a.proof.at.localeCompare(b.proof.at))[0]
  valid(first && first.proof.operation === entry.operation && first.proof.status === 'verified')
  return first
}

function owner(entries, plan) {
  const entry = entries.get(plan.parentOperation ?? plan.operation)
  valid(entry?.action === 'explore')
  const { plan:p, digest:sum } = read(join(privateDir(entry.dir),'plan.json'))
  valid(p.operation === entry.operation && hash(p) === sum && p.title === plan.title &&
    equal(p.binding, plan.binding) && (!plan.parentOperation ||
      (plan.parentDigest === sum && plan.page === p.page && plan.appendTo === p.appendTo)))
  return p
}

function pinned(root, plan) {
  const { data, record } = verifiedRead(root,plan.index,['index'])
  valid(hash(data) === plan.indexHash && record.documentHash === plan.documentHash &&
    equal(record.browser, plan.binding) && record.titleHash === digest(plan.title))
}

// inspectEntry is deliberately non-recursive. It checks every relevant
// journal artifact without following other operations' successor links.
export function pageHistory(root, entries, entry, inspectEntry, needsAttention, until) {
  const { plan } = read(join(privateDir(entry.dir),'plan.json'))
  const parent = owner(entries,plan)
  valid(plan.binding ? plan.binding.backend === 'browser' && plan.binding.workspace && plan.binding.fileKey :
    /^[a-f0-9]{64}$/.test(parent.documentHash))
  pinned(root,parent)
  const row = inspectEntry(entry)
  valid(row.status === 'verified')
  const start = initial(entry)
  const scope = read(join(start.dir,'scope.json'))
  const events = []
  for (const other of entries.values()) {
    if (!['revise','explore'].includes(other.action) || other.operation === entry.operation) continue
    const dir = privateDir(other.dir)
    if (!existsSync(join(dir,'issued.json'))) continue
    const issued = read(join(dir,'issued.json'))
    if (issued.at <= start.proof.at || (until && issued.at >= until)) continue
    const { plan:p } = read(join(dir,'plan.json'))
    const pageId = other.action === 'explore' ? p.appendTo : p.pageId
    if (!pageId || (pageId !== plan.pageId && pageId !== scope.destination?.id) ||
        p.title !== plan.title || !equal(p.binding,plan.binding)) continue
    const source = owner(entries,p)
    if (source.documentHash !== parent.documentHash) continue
    pinned(root,source)
    const next = inspectEntry(other)
    if (next.status === 'not-executed') continue
    valid(next.status === 'verified' && !needsAttention(next))
    const first = initial(other)
    valid(first.proof.pageId === pageId && first.proof.at >= issued.at &&
      (!until || first.proof.at < until))
    events.push({ ...other, issued, first, pageId, plan:p })
  }
  events.sort((a,b) => a.issued.at.localeCompare(b.issued.at))
  valid(events.every((e,i) => !i || events[i-1].first.proof.at < e.issued.at))
  const batches = events.filter(e => e.action === 'explore').map(({ pageId, operation }) => ({ pageId, operation }))
  return { start, scope, events, batches, pageId:plan.pageId }
}

// Additional roots are observed with the layers reader. Native draft
// captures also include instance links and automatic text naming.
function tree(f) {
  return { kind:'layers', target:f.id, layers:f.layers.map(({ mainComponentId, autoRename, ...n }) => n) }
}
function page(scope, data) {
  const trees = new Map([...scope.additional, ...data.frames.map(tree)].map(t => [t.target,t]))
  valid(trees.size === scope.roots.length && new Set(scope.roots).size === trees.size)
  return scope.roots.map(id => {
    const t = trees.get(id)
    valid(t?.layers[0].id === id)
    return t
  })
}
const roots = trees => trees.map(({ layers:[{ id, name, type }] }) => ({ id, name, type }))
function capture(dir) {
  return page(read(join(dir,'scope.json')),read(join(dir,'layers.json')))
}

function grow(trees, e, stamps, destination) {
  const { dir, first, issued, operation, pageId } = e
  const saved = read(join(dir,'siblings.json'))
  valid(hash(saved) === issued.siblingHash && equal(saved.roots,roots(trees)) && equal(saved.trees,trees))
  const created = read(join(dir,existsSync(join(dir,'created.json')) ? 'created.json' : 'recovered.json'))
  const { frameIds, members, order } = created
  valid(uuid(issued.checkpoint) && equal(members,order) && created.pageId === pageId)
  if (stamps !== undefined) {
    const matches = stamps.filter(s => s.operation === operation && s.kind === 'batch')
    const marker = { operation, checkpoint:issued.checkpoint, pageId, frameIds, members,
      ...(created.derivations && { derivations:created.derivations }) }
    valid(matches.length === 1 && matches[0].pageId === pageId &&
      equal(matches[0].marker,marker) && equal(matches[0].order,members))
  }
  const data = read(join(first.dir,'layers.json'))
  valid(data.pageId === pageId && equal(data.order,order) && equal(data.frames.map(f => f.id),frameIds))
  for (const id of order) {
    const i = frameIds.indexOf(id), f = data.frames[i]
    valid(f && !trees.some(t => t.target === id))
    if (destination) {
      const k = trees.length
      valid(equal(destination.frames[k],f) &&
        sameRaster(destination.pngs[k],readPrivate(join(first.dir,'frame-' + (i+1) + '.png'))))
    }
    trees.push(tree(f))
  }
}

function advanceSource(history, steps, stamps, sample) {
  const { scope, start, pageId } = history
  const current = capture(start.dir)
  const owned = new Set(sample.data.frames.map(f => f.id))
  for (const e of steps) {
    if (e.pageId !== pageId) continue
    if (e.action === 'explore') grow(current,e,stamps)
    else {
      valid(!e.plan.order.some(id => owned.has(id)) && equal(current,capture(privateDir(join(e.dir,'before')))))
      const next = capture(e.first.dir)
      valid(equal(current.map(t => t.target),next.map(t => t.target)))
      current.forEach((t,i) => {
        if (e.plan.order.includes(t.target)) current[i] = next[i]
        else valid(equal(t,next[i]))
      })
    }
  }
  valid(equal(current.map(t => t.target),sample.scope.roots))
  const additional = current.filter(t => !owned.has(t.target))
  // Only an unchanged historical sibling can reuse its original witness.
  // Later batches and revisions must match their own receipts exactly.
  const original = new Map(scope.additional.map((tree, i) => [tree.target, { tree, ink:scope.additionalInk?.[i] }]))
  const additionalInk = additional.map(tree => {
    const prior = original.get(tree.target)
    return prior?.ink && equal(prior.tree, tree) ? prior.ink : null
  })
  compareScope({ additional, additionalInk },
    { additional:sample.scope.additional, additionalInk:sample.scope.additionalInk }, 'scope-changed')
  return { roots:scope.roots, additional:scope.additional, ...(scope.additionalInk && { additionalInk:scope.additionalInk }) }
}

export function advanceDestination(history, live, stamps) {
  const { events:steps } = history
  const prior = history.scope.destination
  const original = destinationFrames(prior), result = destinationFrames(live)
  const count = original.frames.length
  const prefix = { ...live, tags:live.tags.slice(0,count), draft:{ ...live.draft,
    frames:live.draft.frames.slice(0,count), order:live.draft.order.slice(0,count) } }
  valid(sameDestination(prior,prefix))
  const current = original.frames.map(tree)
  for (const e of steps) {
    if (e.pageId !== prior.id) continue
    valid(e.action === 'explore')
    grow(current,e,stamps,result)
  }
  valid(current.length === result.frames.length && live.tags.slice(count).every((tag,i) =>
    equal(tag,{ id:current[count+i].target, operation:'', source:'' })))
  return prefix
}

// Project only explained changes to the historical comparison. Retain the
// actual observation and receipt identities in the hashed evidence bundle.
export function historicalSample(history, sample, stamps) {
  if (!history?.events.length) return sample
  const { scope:old, events } = history
  const actual = sample.scope
  const scope = { ...actual }
  if (events.some(e => e.pageId === history.pageId)) {
    delete scope.additionalInk
    Object.assign(scope,advanceSource(history,events,stamps,sample))
  }
  if (old.destination && events.some(e => e.pageId === old.destination.id)) {
    scope.destination = advanceDestination(history,actual.destination,stamps)
  }
  if (equal(scope,actual)) return sample
  const steps = events.map(({ operation, first }) => ({ operation, receipt:first.name, hash:hash(first.proof) }))
  return { ...sample, scope, history:{ steps, scope:actual } }
}
