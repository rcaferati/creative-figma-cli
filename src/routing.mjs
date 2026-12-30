import { waitForPairing, pairingBudget } from './pair-readiness.mjs'
import { remaining } from './availability.mjs'
import { join } from 'node:path'
// A route can retire an idle worker, never authorize or repeat a task.
// The editor has to be reachable before asking the owner to relinquish it.
import { paths, digest, uuid, read } from './local.mjs'
import { check } from './commands.mjs'
import { reuse, reason } from './socket.mjs'
import { browserHome } from './browser-home.mjs'

const markers = (title, key) => ({ titleHash:digest(title), fileHash:digest(key) })
export const distinct = (request, title, key) =>
  [request.titleHash, request.fileHash].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) &&
  request.titleHash !== digest(title) && request.fileHash !== digest(key)

export function otherDocument(transport) {
  return {local:'initialized',ready:false,identityVerified:false,userActionRequired:false,
    desktop:{ready:false,transport,reason:'another-document'},
    next:'Use the intended keyed command directly. It coordinates idle connections. Leave active work, tabs and tools alone.'}
}

// Validate saved identity without ready(), which requires an idle bridge.
export function savedDocument(root, from) {
  check(uuid(from), 'invalid-operation')
  const {plan,digest:expected} = read(join(root, 'operations', from, 'plan.json'))
  check(plan.operation === from && plan.action === 'explore' && !plan.binding &&
    digest(JSON.stringify(plan)) === expected, 'plan-changed')
  return plan
}

async function reachable(root, title, backgroundKey, {driver, signal}) {
  signal?.throwIfAborted()
  const budget = pairingBudget()
  driver.registration?.(root, true)
  // The first probe also counts against the command's availability budget.
  const result = await waitForPairing({health:probe => driver.routeHealth(probe),
    pairingDelay:driver.pairingDelay}, {title, backgroundKey, signal}, undefined, budget)
  signal?.throwIfAborted()
  check(result?.ready === true && result.inactive === true && result.registered === true &&
    result.launchVerified === false && ['selected','tab','open'].includes(result.route),
    result?.reason || 'route-unavailable')
  return budget.end
}

// Private, two-phase compare-and-release. A release for a stale owner,
// attachment count or read number cannot close a replacement session.
export async function yieldReader(root, title, key, runtime, forAuthor = false) {
  if (!key || !runtime.driver?.routeHealth || browserHome(root)) return false
  const socket = paths(root).socket
  const target = markers(title, key)
  const snapshot = await reuse(socket,{action:'reader-route', ...target, forAuthor})
  if (!snapshot) return false
  check(uuid(snapshot.reader) && Number.isSafeInteger(snapshot.reads) && snapshot.reads > 0,
    'invalid-reader-response')
  const deadline = await reachable(root, title, key, runtime)
  const result = await reuse(socket,{action:'reader-yield', ...target, forAuthor,
    reader:snapshot.reader, reads:snapshot.reads, deadline})
  check(result?.stopped === true && result.reader === snapshot.reader, 'reader-busy')
  return true
}

export async function routeOwner(root, info, title, key, runtime, control, match, checkWork) {
  if (!info || !key || !runtime.driver?.routeHealth || browserHome(root)) return info
  try { await match(root, info, title, key); return info }
  catch (error) { if (reason(error) !== 'document-mismatch') throw error }
  check(info.managed && info.documentResident && info.guardedHandoff, 'route-owner-unavailable')
  check(!info.attached && info.state === 'connected', 'author-busy')
  const { resident, from, attachments } = info
  const pin = {resident, from, attachments, ...markers(title,key)}
  if (!info.routeHandoff) {
    // Older document workers understand only the guarded build handoff.
    // Require proof of every round and the original key before migration.
    const {title:prior, documentHash:fileHash} = savedDocument(root, from)
    check(/^[a-f0-9]{64}$/.test(fileHash) && prior !== title &&
      fileHash !== pin.fileHash, 'document-mismatch')
    const idle = (owner, verify = true) => {
      check(owner?.resident === resident && owner.from === from && owner.attachments === attachments &&
        owner.rounds === info.rounds && owner.managed && owner.guardedHandoff && owner.documentResident &&
        !owner.attached && owner.desktopReleased && owner.writeAuthority === false && !owner.creativeHoldUntil &&
        owner.state === 'connected' && owner.idleShutdown?.checkAt &&
        (!owner.idleShutdown.held || owner.idleShutdown.held === 'readiness'), 'route-owner-busy')
      if (verify) checkWork(root, owner, fileHash)
    }
    idle(info)
    const end = await reachable(root, title, key, runtime)
    // Finish potentially expensive journal checks before the last snapshot.
    checkWork(root, info, fileHash)
    const live = await control(root,{action:'status'})
    idle(live, false)
    runtime.signal?.throwIfAborted()
    check(remaining(end)>0,'pairing-deferred')
    const result = await control(root,{action:'handoff',resident,from,attachments,title:prior,fileHash,hadProposal:false})
    check(result?.stopped === true && result.resident === resident, 'route-owner-unavailable')
    return null
  }
  const accepted = await control(root, {action:'check-route', ...pin})
  check(accepted?.available === true && accepted.resident === resident, 'route-owner-unavailable')
  const deadline = await reachable(root, title, key, runtime)
  const result = await control(root, {action:'yield-route', ...pin, deadline})
  check(result?.stopped === true && result.resident === resident, 'route-owner-unavailable')
  return null
}
