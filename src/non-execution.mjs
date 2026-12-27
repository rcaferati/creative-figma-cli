// The writer may return its permit only before the first mutation. Keep
// the issued record forever. A return alone cannot unlock the document.
import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { digest, privateDir, read, stamp, uuid } from './local.mjs'
import { once } from './plan.mjs'
import { loadSample, validView } from './revision-evidence.mjs'
import { checkDestination, sameDestination, selectedFrame, selectedPNG } from './destination.mjs'
import { unavailableRead } from './observation.mjs'
import { sameRaster } from './pixel-diff.mjs'
import { compareScope, protectedInk } from './verify-copy.mjs'

const hash = value => digest(JSON.stringify(value))
const valid = condition => check(condition, 'invalid-journal')
const exists = (dir, name) => !!lstatSync(join(dir, name), { throwIfNoEntry: false })
const time = s => typeof s === 'string' && new Date(s).toISOString() === s
const filename = 'not-executed.json'

export function validateRefusal(dir, plan, issued) {
  const record = read(join(dir, 'refusal.json'))
  valid(['explore', 'revise', 'promote'].includes(plan.action) && record.operation === plan.operation &&
    uuid(issued.refusal) && record.refusal === issued.refusal && record.digest === hash(plan) &&
    time(record.at) && record.at >= issued.at)
  return record
}

function unchanged(before, after, plan) {
  const { view, destination, ...scope } = after.scope
  const { view: initial, destination: prior, ...original } = before.scope
  try { compareScope(original, scope) } catch { return false }
  if (!validView(initial) || !validView(view) || !sameDestination(prior, destination) ||
      !sameRaster(before.reference, after.reference) || !sameRaster(before.pngs, after.pngs)) return false
  if (plan.action === 'revise') return equal(before.data, after.data)
  try { protectedInk(before.data, after.data, before.pngs, after.pngs, 'protected-state-changed') }
  catch { return false }
  return true
}

// Older Chrome writers have no return nonce. The legacy path requires:
//  - a terminal, pre-clone writer refusal after the ten-second deadline
//  - an earlier independent observation with the entire original manifest
//  - a second independent observation from a different editor instance.
// An empty page, a timeout or a lost confirmation alone never qualifies.
function evidence(dir, plan, observation, instance, at) {
  const issued = read(join(dir, 'issued.json'))
  const incident = read(join(dir, 'interruption.json'))
  const started = read(join(dir, 'started.json'))
  const op = plan.operation
  const promotion = plan.action === 'promote'
  valid((promotion ? plan.effect === 'append-editable-copies' && plan.picks.length :
    ['explore', 'revise'].includes(plan.action) && uuid(issued.refusal)) &&
    op === issued.operation && started.operation === op && started.digest === hash(plan) &&
    equal(started.binding, plan.binding) && equal(issued.binding, plan.binding) &&
    time(started.at) && time(issued.at) && started.at <= issued.at &&
    Number.isSafeInteger(issued.deadline) && issued.deadline >= Date.parse(issued.at) &&
    issued.deadline <= Date.parse(plan.expiresAt) &&
    incident.operation === op && incident.status === 'write-unresolved' &&
    time(incident.at) && incident.at >= issued.at && time(at) && at >= incident.at &&
    !['created.json','changed.json','promoted.json','verified.json','writer-view.json','browser-proof.json','recovered.json']
      .some(file => exists(dir, file)))
  if (plan.binding) valid(plan.binding.backend === 'browser' && (plan.action === 'revise' || uuid(issued.checkpoint)) &&
    typeof instance === 'string' && instance.length && typeof issued.instance === 'string' && issued.instance.length)
  else valid(instance === null)
  const entries = readdirSync(dir)
  const attempts = entries.filter(n => /^reconcile-.*\.json$/.test(n)).sort().map(name => {
    valid(uuid(name.slice(10, -5)))
    return read(join(dir, name))
  })
  valid(attempts.every(a => a.operation === op && a.status === 'write-unresolved' && time(a.at) &&
    a.at <= at && (unavailableRead(a) || (promotion && a.role === 'observer' && !a.assignments &&
      ['unexpected-copy-count','promotion-not-observed','protected-state-changed'].includes(a.reason)))))
  let basis
  if (issued.refusal !== undefined) {
    const refusal = validateRefusal(dir, plan, issued)
    valid(refusal.at <= incident.at)
    basis = { kind: 'returned-permit', witness: hash(refusal) }
  } else {
    valid(plan.binding && !plan.destination.create && !exists(dir, 'refusal.json') &&
      issued.deadline - Date.parse(issued.at) === 10000 && Date.parse(incident.at) >= issued.deadline &&
      incident.role === 'writer' && incident.stage === 'recheck-baseline' && incident.reason === 'stale-baseline' &&
      instance !== issued.instance && attempts.some(a => a.at >= incident.at && a.stage === 'verify' &&
        a.reason === 'unexpected-copy-count'))
    basis = { kind: 'expired-before-clone', attempts: hash(attempts) }
  }
  if (!promotion) {
    valid(incident.role === 'writer' && !entries.some(n => n.startsWith('review-')))
    const proof = { version: 2, operation: op, digest: hash(plan), permit: hash(issued),
      interruption: hash(incident), basis, observation, instance, at }
    if (plan.action === 'explore') {
      // The host accepts a negative discovery only after checking the same
      // index and reference. A missing page without the nonce proves nothing.
      valid(plan.effect === (plan.appendTo ? 'append-draft-frames' : 'create-one-new-draft-page') && uuid(issued.checkpoint) &&
        !entries.some(n => n.startsWith('after-')) && equal(observation, {
          missing: true, checkpoint: issued.checkpoint, index: plan.indexHash, reference: plan.referenceHash
        }))
      const absence = read(join(dir, 'absence.json'))
      valid(equal(absence.observation, observation) && absence.operation === op && absence.permit === hash(issued) &&
        equal(absence.binding, plan.binding) && absence.instance === instance &&
        time(absence.at) && absence.at >= incident.at && absence.at <= at)
      return { ...proof, absence: hash(absence) }
    }
    valid(typeof observation === 'string' && observation.startsWith('after-') && uuid(observation.slice(6)))
    const scope = read(join(privateDir(join(dir, 'before')), 'scope.json'))
    const ctx = { dir, plan, index: scope.index, reference: scope.reference, request: { frameIds: plan.order } }
    const before = loadSample(ctx, 'before', issued.before)
    valid(scope.parentOperation === plan.parentOperation && before.data.pageId === plan.pageId &&
      equal(before.data.order, plan.order))
    const captures = entries.filter(n => n.startsWith('after-')).sort().map(name => {
      valid(uuid(name.slice(6)))
      const folder = privateDir(join(dir, name))
      valid(!exists(folder, 'verified.json'))
      const afterHash = hash(read(join(folder, 'files.json')))
      valid(unchanged(before, loadSample(ctx, name, afterHash), plan))
      return { name, afterHash }
    })
    valid(captures.some(c => c.name === observation))
    return { ...proof, captures }
  }
  valid(typeof observation === 'string' && observation.startsWith('after-') && uuid(observation.slice(6)))
  const scope = read(join(privateDir(join(dir, 'before')), 'scope.json'))
  const ctx = { dir, plan, index: scope.index, reference: scope.reference, request: { frameIds: plan.order } }
  const before = loadSample(ctx, 'before', issued.before)
  checkDestination(ctx, scope.destination)
  valid(scope.parentOperation === plan.parentOperation &&
    equal(before.data.order, plan.order) && before.data.pageId === plan.pageId)
  const approved = { ...before.data, frames: before.data.frames.slice() }
  for (const pick of plan.picks) {
    const i = before.data.frames.findIndex(frame => frame.id === pick.source)
    valid(i >= 0)
    const png = selectedPNG(dir, pick, i, before.pngs[i])
    approved.frames[i] = selectedFrame(dir, pick, i, before.data.frames[i], png, before.pngs[i])
  }
  const captures = entries.filter(n => n.startsWith('after-')).sort().map(name => {
    valid(uuid(name.slice(6)))
    const folder = privateDir(join(dir, name))
    valid(!exists(folder, 'verified.json'))
    const afterHash = hash(read(join(folder, 'files.json')))
    const after = loadSample(ctx, name, afterHash)
    valid(unchanged(before, after, plan))
    protectedInk(approved, after.data, before.pngs, after.pngs, 'protected-state-changed')
    return { name, afterHash, rounded: protectedInk(before.data, after.data, before.pngs, after.pngs, 'protected-state-changed').length }
  })
  valid(captures.some(c => c.name === observation))
  if (!issued.refusal) valid(captures.some(c => c.name !== observation && c.afterHash === issued.before))
  // Re-evaluate an older bounds refusal only with its original capture
  // intact and reproduced. Every saved capture above must independently
  // preserve IDs, geometry, exports, all references and the entire destination.
  const conflicts = attempts.filter(a => a.reason === 'protected-state-changed')
  if (conflicts.length) {
    const fresh = captures.find(c => c.name === observation)
    valid(!issued.refusal && fresh.rounded > 0 && conflicts.every(a => a.stage === 'verify') &&
      captures.filter(c => c.name !== observation && c.afterHash === fresh.afterHash).length >= conflicts.length)
  }
  return { version: 1, operation: op, digest: hash(plan), permit: hash(issued), interruption: hash(incident),
    basis, observation, instance, captures, at }
}

export function nonExecution(dir, plan) {
  if (!exists(dir, filename)) return
  const result = read(join(dir, filename))
  const expected = evidence(dir, plan, result.observation, result.instance, result.at)
  valid(equal(expected, result))
  return result
}

export function resolveUnused(ctx, before, after, observation) {
  const { dir, plan } = ctx
  if (!exists(dir, 'interruption.json') || exists(dir, 'browser-proof.json') ||
      !unchanged(before, after, plan)) return
  const issued = read(join(dir, 'issued.json'))
  if (!exists(dir, 'refusal.json') && (issued.refusal || !plan.binding ||
      ctx.instance === issued.instance || read(join(dir, 'interruption.json')).stage !== 'recheck-baseline')) return
  if (!issued.refusal) {
    const incident = read(join(dir, 'interruption.json'))
    if (incident.reason !== 'stale-baseline' || incident.role !== 'writer' ||
        Date.parse(incident.at) < issued.deadline || plan.destination.create ||
        !readdirSync(dir).some(name => /^reconcile-.*\.json$/.test(name) &&
          read(join(dir, name)).reason === 'unexpected-copy-count')) return
  }
  const result = evidence(dir, plan, observation, plan.binding ? ctx.instance : null, stamp())
  once(dir, filename, result)
  return nonExecution(dir, plan)
}

export function resolveReturned(ctx, observation) {
  const { dir, plan } = ctx
  valid(plan.action !== 'promote' && exists(dir, 'refusal.json'))
  const result = evidence(dir, plan, observation, plan.binding ? ctx.instance : null, stamp())
  once(dir, filename, result)
  const verified = nonExecution(dir, plan)
  return { operation: plan.operation, action: plan.action, status: 'not-executed',
    execution: 'not-executed', resolution: verified.basis.kind, replayed: false,
    next: 'Prepare a new proposal from a fresh read. Never replay the original.' }
}
