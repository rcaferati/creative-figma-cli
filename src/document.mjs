// Desktop clients borrow a short attachment, never the owner's authority.
// Only the launch IPC can carry a validated recipe path. Tasks are typed data.
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { check, backgroundBinding } from './commands.mjs'
import { digest, paths, home } from './local.mjs'
import { reuse, reason } from './socket.mjs'
import { read, uuid } from './plan.mjs'
import { inspect, unresolvedWrites } from './journal.mjs'
import { kinds } from './outcomes.mjs'
import { start } from './resident.mjs'
import { sendAuthor } from './author.mjs'
import * as desktop from '../desktop/mac.mjs'

const transient = new Set(['author-session-unavailable','bridge-disconnected','bridge-timeout',
  'author-session-expired','reader-disconnected','session-reconnecting','resident-unavailable',
  'desktop-context-lost','worker-disconnected','dispatch-interrupted','context-changed'])

export function targetFor(root, operation) {
  check(uuid(operation),'invalid-operation')
  const row = inspect(root, operation)
  check(row.action && row.status !== 'damaged', row.reason || 'invalid-operation')
  const { plan } = read(join(root, kinds[row.action].folder, operation, 'plan.json'))
  return { from:plan.parentOperation ?? operation, title:plan.title }
}

function control(root, command) {
  const p = paths(root)
  check(!p.binding, 'backend-target-mismatch')
  return reuse(p.socket + '.r', command, { timeout:45000 })
}

async function match(root, info, title, key) {
  const response = await control(root, { action:'match', resident:info.resident,
    title, fileHash:key ? digest(key) : null })
  check(response?.matched && response.resident === info.resident, 'document-mismatch')
}

// A passive status check never starts the helper, performs a task or
// substitutes a socket response for the live proof required by attach.
export async function residentHealth(root, title, key) {
  let info
  try { info = await control(root, { action:'status' }) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  if (!info) return
  await match(root, info, title, key)
  const ready = !info.attached && info.state === 'connected'
  return { local:'initialized', manifest:paths(root).manifest, ready, identityVerified:false,
    resident:info, desktop:{ ready, transport:'resident', ...(ready ? {} : {
      reason:info.attached ? 'resident-attached' : 'session-reconnecting' }) } }
}

async function launch(root, job, runtime) {
  runtime.signal?.throwIfAborted()
  if (runtime.launchResident) return runtime.launchResident(job)
  check(root === home(), 'resident-home-mismatch')
  return start(job)
}

// A new recipe requires a new static build. Only hand off our own idle,
// resolved round in this exact document, after verifying cold readiness.
async function handoff(root, info, title, key, runtime) {
  check(!info.attached, 'resident-attached')
  check(info.managed && key, 'resident-handoff-required')
  await match(root, info, title, key)
  const row = inspect(root, info.from)
  check(!unresolvedWrites(root, info.from).size && (!row.issued || row.status === 'verified'), 'write-unresolved')
  const health = await (runtime.driver ?? desktop).health({ title, backgroundKey:key })
  check(health.ready || (health.inactive && health.registered && !health.menuBusy && health.reportingRequired &&
    ['tab-unavailable','editor-not-ready'].includes(health.reason)), health.reason || 'editor-not-ready')
  const result = await control(root, { action:'stop', resident:info.resident })
  check(result?.stopped && result.resident === info.resident, 'resident-unavailable')
}

export async function prepareDocument(root, input, request, runtime) {
  const { backgroundKey } = runtime
  const prior = await control(root, { action:'status' })
  if (prior) await handoff(root, prior, input.title, backgroundKey, runtime)
  const from = randomUUID(), recipePath = resolve(input.recipe)
  const info = await launch(root, { action:'start', from, managed:true, recipePath,
    capture:{ input:{ ...input, recipe:recipePath }, request }, ...backgroundBinding(backgroundKey) }, runtime)
  check(info.managed && info.proposal?.plan.operation === from &&
    info.proposal.plan.recipeHash === input.expectedRecipeHash, 'invalid-resident-receipt')
  return info.proposal
}

// Never wrap work in a retry. A lost attach reply may have created a handle.
// Only a failed probe with no live owner can fall back to a keyed cold start.
export async function withDocument(root, { title, from, backgroundKey, recipe, optional }, runtime, work) {
  const binding = backgroundBinding(backgroundKey)
  const job = { action:'start', from, managed:true, ...binding, ...(recipe && { recipePath:resolve(recipe) }) }
  let info
  try { info = await control(root, { action:'status' }) }
  catch (error) { if (optional && error.code === 'ENOENT') return; throw error }
  if (!info && optional) return
  if (info && from && info.from !== from) {
    if (optional) return
    await handoff(root, info, title, backgroundKey, runtime)
    info = null
  }
  if (!info) info = await launch(root, job, runtime)
  await match(root, info, title, backgroundKey)
  const attach = () => control(root, { action:'borrow', resident:info.resident, from:info.from, pid:process.pid })
  let handle
  try { handle = await attach() }
  catch (error) {
    if (!backgroundKey || optional || !transient.has(reason(error)) ||
        await control(root,{action:'status'})) throw error
    info = await launch(root, job, runtime)
    await match(root, info, title, backgroundKey)
    handle = await attach()
  }
  check(handle?.resident === info.resident && handle.from === info.from && uuid(handle.session) &&
    handle.desktopReleased === true && handle.writeAuthority === false, 'invalid-resident-receipt')
  const { session } = handle
  let completed = false
  try {
    runtime.signal?.throwIfAborted()
    const value = await work(session)
    completed = true
    return value
  } finally {
    // Detaching is never a reason to repeat a completed operation.
    try { await sendAuthor(root, { action:'end', session }) }
    catch (error) { if (completed && !transient.has(reason(error))) throw error }
  }
}

export async function observeDocument(root, target, runtime, command) {
  let attempted = false
  const observe = () => withDocument(root, { ...target, backgroundKey:runtime.backgroundKey }, runtime,
    session => {
      attempted = true
      return sendAuthor(root, { ...command, session })
    })
  try { return await observe() }
  catch (error) {
    // Only a known read may be repeated after a transport loss. Do not
    // replay a launch, a local proposal, a changed view or a document refusal.
    if (!attempted || !runtime.backgroundKey || runtime.signal?.aborted ||
      !['review','verify','observe'].includes(command.action) ||
      !['reader-disconnected','bridge-disconnected','author-session-unavailable',
        'session-reconnecting','worker-disconnected'].includes(reason(error))) throw error
    await delay(300, undefined, {signal:runtime.signal})
    return observe()
  }
}

// A late reply can never be distinguished from a lost acknowledgment by
// transport status alone. Consult durable milestones. Only observe again.
export async function recoverWrite(root, operation, runtime, error) {
  const row = inspect(root, operation)
  const code = row.interruption?.reason ?? reason(error)
  if (!row.issued || !transient.has(code) || !runtime.backgroundKey ||
      runtime.signal?.aborted || row.status === 'damaged' || row.supersededBy) throw error
  for (const ms of [250, 900]) {
    await delay(ms, undefined, { signal:runtime.signal })
    try {
      const result = await observeDocument(root, targetFor(root, operation), runtime, { action:'reconcile', operation })
      if (result.status === 'verified') return result
      if (!transient.has(result.reason)) break
    } catch (failure) {
      if (!transient.has(reason(failure)) && !['author-busy','resident-attached'].includes(reason(failure))) break
    }
  }
  throw error
}
