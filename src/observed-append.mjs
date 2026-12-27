// Legacy Chrome may have lost the result before a checkpoint was sent.
// This path establishes the present effect of one derived append. It never
// produces a writer acknowledgment or reconstructs a browser checkpoint.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { digest, read, uuid, privateDir } from './local.mjs'
import { readPrivate } from './private-platform.mjs'
import { verifiedRead } from './plan.mjs'
import { protectedInk } from './verify-copy.mjs'

const hash = value => digest(JSON.stringify(value))
const requireEvidence = ok => check(ok, 'draft-checkpoint-missing')
const intact = ok => check(ok, 'draft-checkpoint-invalid')

function timeline(dir, plan, issued) {
  requireEvidence(plan.binding?.backend === 'browser' && plan.action === 'explore' &&
    plan.appendTo && plan.derive && plan.sources?.length && issued?.siblingHash &&
    issued.proofVersion === undefined && issued.operation === plan.operation &&
    uuid(issued.checkpoint) && issued.instance && equal(issued.binding,plan.binding) &&
    existsSync(join(dir,'interruption.json')) && !['browser-proof','created','refusal','absence','not-executed']
      .some(name => existsSync(join(dir,name+'.json'))))
  const failure = read(join(dir,'interruption.json'))
  const at = Date.parse(failure.at)
  requireEvidence(failure.operation === plan.operation && failure.status === 'write-unresolved' &&
    failure.reason === 'bridge-timeout' && failure.stage === 'wait-for-result' &&
    failure.role === 'writer' && at > Date.parse(issued.at))
  return at
}

function relevant(record, plan, issued, at) {
  const dt = Date.parse(record.observedAt) - at
  return dt > 0 && dt <= 300000 && record.instance === issued.instance &&
    equal(record.browser,plan.binding) && record.titleHash === digest(plan.title) && record.documentWrites === 0
}

// Two distinct listing and render reads from the issuing editor immediately
// after the interruption are required. No candidate comes from CLI arguments.
export function observeAppend(ctx) {
  const { dir, plan, paths:{ base } } = ctx
  const issued = read(join(dir,'issued.json'))
  const at = timeline(dir,plan,issued)
  const reads = privateDir(join(base,'reads'))
  const recent = []
  for (const id of readdirSync(reads).filter(uuid)) {
    const f = join(privateDir(join(reads,id)),'receipt.json')
    if (!existsSync(f)) continue
    const record = read(f)
    if (relevant(record,plan,issued,at)) {
      intact(id === record.id)
      recent.push(record)
    }
  }
  recent.sort((a,b) => a.observedAt.localeCompare(b.observedAt))
  const listings = recent.filter(r => r.request.kind === 'children' && r.request.target === plan.appendTo)
  requireEvidence(listings.length >= 2)
  const { data } = verifiedRead(base,listings[0].id,['children'])
  const frame = data.children.at(-1)?.id
  const renders = recent.filter(r => r.request.kind === 'render' && r.request.target === frame)
  requireEvidence(renders.length >= 2)
  const refs = [...listings,...renders].map(record => ({ id:record.id, hash:hash(record) }))
  return verifyAppendEvidence(base,dir,plan,issued,refs,ctx.reference)
}

export function verifyAppendEvidence(base, dir, plan, issued, refs, reference) {
  const at = timeline(dir,plan,issued)
  intact(Array.isArray(refs) && refs.length >= 4 && refs.length <= 128)
  const rows = refs.map(({ id, hash:pin }) => {
    const row = verifiedRead(base,id,['children','render'])
    intact(hash(row.record) === pin && relevant(row.record,plan,issued,at))
    return row
  })
  const lists = rows.filter(r => r.data.kind === 'children')
  const renders = rows.filter(r => r.data.kind === 'render')
  intact(lists.length >= 2 && renders.length >= 2 && new Set(rows.map(r=>r.record.id)).size === rows.length &&
    new Set(lists.map(r=>r.record.session)).size >= 2 && new Set(renders.map(r=>r.record.session)).size >= 2)
  const siblings = read(join(dir,'siblings.json'))
  intact(hash(siblings) === issued.siblingHash && hash({ roots:siblings.roots, trees:siblings.trees }) === issued.appendHash)
  const { children } = lists[0].data
  const added = children.at(-1)
  intact(children.length === siblings.roots.length + 1 && equal(siblings.roots,children.slice(0,-1)) &&
    added.type === 'FRAME' && lists.every(r => r.data.target === plan.appendTo && equal(r.data.children, children)))
  const { data:{ layers, target }, record } = renders[0]
  intact(target === added.id && added.name === layers[0].name && layers[0].type === 'FRAME' &&
    renders.every(r => r.data.target === target && equal(r.record.files,record.files)) &&
    lists[0].record.observedAt <= record.observedAt)
  const old = new Set(siblings.trees.flatMap(t => t.layers.map(n=>n.id)))
  intact(layers.every(n => !old.has(n.id)))
  reference ??= verifiedRead(base,plan.reference,['sources']).data
  intact(hash(reference) === plan.referenceHash)
  const derivations = reference.sources.map(({target:source, layers:[root]}) => {
    // Names only narrow the search. The ordinary native derivation verifier
    // must subsequently prove every layer, link, transform and paint check.
    const candidates = layers.filter(n => n.type === root.type && n.name === root.name &&
      n.width === root.width && n.height === root.height)
    intact(candidates.length === 1 && candidates[0].parentId)
    const [{id:copy, parentId:parent}] = candidates
    return { source, copy, parent, frame:target }
  })
  const result = { pageId:plan.appendTo, frameIds:[target], members:[target], order:[target], derivations }
  const evidence = { kind:'observed-append', refs, permitHash:hash(issued), resultHash:hash(result) }
  const png = readPrivate(join(base,'reads',record.id,'render.png'),'invalid-reference',32*1024*1024)
  intact(digest(png) === record.files['render.png'].sha256)
  return { result, evidence, layers, png }
}

export function matchObservation(prior, data, pngs) {
  const [id] = prior.result.frameIds
  intact(data.frames.length === 1 && data.frames[0].id === id && data.pageId === prior.result.pageId &&
    equal(data.order,[id]))
  const layers = data.frames[0].layers.map(({ autoRename, mainComponentId, ...layer }) => layer)
  protectedInk({frames:[{id,layers:prior.layers}]}, {frames:[{id,layers}]}, [prior.png], pngs, 'draft-changed')
}

// Pin the recovery to its independently verified review. A later review or
// revision must not replace this first observation or any of its inputs.
export function observedResult(dir, plan, issued, recovered) {
  const { observation, operation, digest:proposal, checkpoint, ...result } = recovered
  const prior = verifyAppendEvidence(join(dir,'../..'),dir,plan,issued,observation?.refs)
  const { receipt, layersHash, pngHash, ...evidence } = observation
  intact(uuid(receipt) && proposal === hash(plan) && operation === plan.operation && checkpoint === issued.checkpoint &&
    equal(evidence,prior.evidence) && equal(result,prior.result))
  const folder = privateDir(join(dir,'review-'+receipt))
  const bytes = readPrivate(join(folder,'layers.json'),'invalid-review',32*1024*1024)
  const png = readPrivate(join(folder,'frame-1.png'),'invalid-review',32*1024*1024)
  intact(digest(bytes) === layersHash && digest(png) === pngHash)
  matchObservation(prior,JSON.parse(bytes),[png])
  return {result,checkpoint}
}
