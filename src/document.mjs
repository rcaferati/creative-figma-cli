import { deadline, remaining } from './availability.mjs'
import { revalidateRoute } from './pool.mjs'
import { readdirSync } from 'node:fs'
import { routeOwner, yieldReader, savedDocument, otherDocument } from './routing.mjs'
// Desktop clients borrow a short attachment, never the owner's authority.
// The paired plugin receives only typed operations, never a recipe or a path.
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { check, backgroundBinding } from './commands.mjs'
import { currentRoute, withRoute, digest, paths, home } from './local.mjs'
import { reuse, reason } from './socket.mjs'
import { read, uuid, preview, verifiedRead } from './plan.mjs'
import { checkBinding } from './browser-home.mjs'
import { browserRequest } from './browser-client.mjs'
import { inspect } from './journal.mjs'
import { interruptedAppend } from './append-hold.mjs'
import { kinds } from './outcomes.mjs'
import { start } from './resident.mjs'
import { handoffCheck, sendAuthor, writerBuild } from './author.mjs'
import { canAttemptPairing, pairingBudget, waitForPairing } from './pair-readiness.mjs'
import * as desktop from '../desktop/mac.mjs'

const transient = new Set(['author-session-unavailable','bridge-disconnected','bridge-timeout',
  'author-session-expired','reader-disconnected','session-reconnecting','resident-unavailable',
  'desktop-context-lost','worker-disconnected','context-changed'])
const disconnect = error => ['EPIPE','ECONNRESET'].includes(error?.code) ? 'reader-disconnected' : reason(error)
export const lostConnection = error => ['reader-disconnected','bridge-disconnected','author-session-unavailable',
  'session-reconnecting','worker-disconnected','resident-unavailable'].includes(disconnect(error))

export function targetFor(root, operation) {
  check(uuid(operation),'invalid-operation')
  const row = inspect(root, operation)
  check(row.action && row.status !== 'damaged', row.reason || 'invalid-operation')
  const { plan } = read(join(root, kinds[row.action].folder, operation, 'plan.json'))
  return { from:plan.parentOperation ?? operation, title:plan.title }
}

async function control(root, command) {
  const p = paths(root)
  try {
    const info = await reuse(p.socket + '.r', command, { timeout:45000 })
    if (info && command.action !== 'match' && !info.stopped) checkBinding(info.binding, p.binding)
    return info
  }
  catch (error) {
    if (command.action === 'status' && reason(error) === 'resident-unavailable') return null
    if (['EPIPE', 'ECONNRESET'].includes(error.code)) throw Error('resident-unavailable')
    throw error
  }
}

// Only an explicitly started browser document resident can take the warm
// route. No browser task may look for a Desktop launcher or switch backend.
export async function browserDocument(root) {
  const binding = paths(root).binding
  if (!binding) return
  const info = await control(root, {action:'status'})
  if (!info?.documentResident) return
  check(reusable(info, binding.fileKey), 'browser-owner-outdated')
  return binding.fileKey
}

async function match(root, info, title, key) {
  const response = await control(root, { action:'match', resident:info.resident,
    title, fileHash:key ? digest(key) : null })
  check(response, 'resident-unavailable')
  check(response?.matched && response.resident === info.resident, 'document-mismatch')
}

// A passive status check never starts the helper, performs a task or
// substitutes a socket response for the live proof required by attach.
export async function residentHealth(root, title, key) {
  let info
  try { info = await control(root, { action:'status' }) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  if (!info) return
  try { await match(root, info, title, key) }
  catch (error) {
    if (info.managed && !paths(root).binding && reason(error) === 'document-mismatch' && key) {
      const plan = savedDocument(root,info.from)
      if (plan.documentHash && plan.title !== title && plan.documentHash !== digest(key))
        return otherDocument('resident')
    }
    throw error
  }
  const ready = !info.attached && info.state === 'connected'
  return { local:'initialized', manifest:paths(root).manifest, ready, identityVerified:false,
    resident:info, desktop:{ ready, transport:'resident', ...(ready ? {} : {
      reason:info.attached ? 'resident-attached' : 'session-reconnecting' }) } }
}

async function launch(root, job, runtime) {
  check(!paths(root).binding, 'backend-target-mismatch')
  runtime.signal?.throwIfAborted()
  if (runtime.launchResident) return runtime.launchResident(job)
  check(root === home(), 'resident-home-mismatch')
  return start(job)
}

// A legacy writer requires a new static build. Only hand off our own idle,
// resolved round in this exact document, after verifying cold readiness.
async function handoff(root, info, title, key, runtime) {
  check(!paths(root).binding, 'backend-target-mismatch')
  check(!info.attached, 'resident-attached')
  check(info.managed && key, 'resident-handoff-required')
  let hadProposal
  try {
    await match(root, info, title, key)
    hadProposal = handoffCheck(root, info.from)
    const driver = runtime.driver ?? desktop
    driver.registration?.(root, true)
    const budget = pairingBudget()
    const health = await waitForPairing(driver, { title, backgroundKey:key, signal:runtime.signal }, undefined, budget)
    check(canAttemptPairing(health), health.reason || 'editor-not-ready')
    const { resident, from, attachments } = info
    if (!info.guardedHandoff) {
      // Legacy residents know only stop. Recheck after waiting and pin
      // that request to the same owner, never a replacement.
      const live = await control(root, { action:'status' })
      check(live, 'resident-unavailable')
      check(live.managed && live.resident === resident && live.from === from, 'resident-mismatch')
      check(!live.attached, 'resident-attached')
      await match(root, live, title, key)
      handoffCheck(root, from, hadProposal)
      check(live.attachments === attachments, 'author-busy')
    }
    runtime.signal?.throwIfAborted()
    check(remaining(budget.end)>0,'pairing-deferred')
    const result = await control(root, info.guardedHandoff
      ? { action:'handoff', resident, from, title, fileHash:digest(key), attachments, hadProposal }
      : { action:'stop', resident })
    check(result?.stopped && result.resident === info.resident, 'resident-unavailable')
  } catch (error) {
    // The idle owner can retire during match or the desktop check. Never
    // stop a replacement or repeat a task. No launch has been attempted.
    if (!['resident-unavailable','reader-disconnected'].includes(reason(error)) ||
        await control(root, {action:'status'})) throw error
    handoffCheck(root, info.from, hadProposal)
  }
}

function reusable(info, key) {
  return !!(key && info?.managed && info.documentResident && info.writerBuild === writerBuild)
}

async function select(root, info, next, title, key, path) {
  await match(root, info, title, key)
  const { resident, from, attachments } = info
  const result = await control(root, { action:'select', resident, from, attachments,
    next, fileHash:digest(key), recipePath:path ?? null })
  check(result?.resident === resident && result.from === next && reusable(result, key) &&
    !result.attached && result.writeAuthority === false, 'invalid-resident-receipt')
  return result
}

// An older worker reports a count but no round IDs. Its read-only index
// receipts bind each captured round to that exact worker. If the count
// cannot be accounted for, leave the worker running.
function checkLegacyWork(root, owner, fileHash) {
  const ids = new Set([owner.from])
  if (owner.rounds > 1) {
    for (const id of readdirSync(join(root,'operations')).filter(uuid)) {
      const {plan} = read(join(root,'operations',id,'plan.json'))
      if (plan.documentHash !== fileHash) continue
      const {record} = verifiedRead(root, plan.index, ['index'])
      if (record.session === owner.resident && record.documentHash === fileHash) ids.add(id)
    }
  }
  check(ids.size === owner.rounds, 'route-owner-busy')
  for (const id of ids) {
    handoffCheck(root, id, false)
    check(inspect(root,id).status === 'verified', 'route-owner-busy')
  }
}

// An older coordinator owns a fixed plugin entry until its last client
// leaves. Do not retire a useful worker to start an incompatible writer.
export function checkWriterRoute() {
  const route = currentRoute()
  check(!route || route.writerIdentity === true, 'resident-handoff-required')
}

export async function prepareDocument(root, input, request, runtime, retryRead = true) {
  checkWriterRoute()
  const { backgroundKey } = runtime
  await yieldReader(root, input.title, backgroundKey, runtime, true)
  const prior = await routeOwner(root, await control(root, { action:'status' }),
    input.title, backgroundKey, runtime, control, match, checkLegacyWork)
  const from = randomUUID(), recipePath = resolve(input.recipe)
  if (reusable(prior, backgroundKey)) {
    await match(root, prior, input.title, backgroundKey)
    check(!prior.attached, 'resident-attached')
    handoffCheck(root, prior.from)
    const target = { title:input.title, fileKey:backgroundKey }
    // Both reads share one attachment. The owner is pinned across detach
    // and selection so another CLI cannot silently substitute a round.
    let proposal, preparing = false
    try {
      proposal = await withDocument(root, { title:input.title, backgroundKey, pinned:prior }, runtime, async session => {
        const read = request => sendAuthor(root, { action:'observe', target, request, session })
        const index = await read({ kind:'index' })
        const reference = request && await read(request)
        preparing = true
        return preview(root, { ...input, index:index.id,
          ...(reference ? { reference:reference.id } : { blank:true }) }, from)
      })
    } catch (error) {
      // Reacquire both reads, never a partial baseline. A new owner, a
      // persisting proposal or a browser attachment cannot be displaced.
      if (preparing || !retryRead || !lostConnection(error) || paths(root).binding) throw error
      await delay(300, undefined, {signal:runtime.signal})
      await revalidateRoute(root,backgroundKey)
      const current = await control(root, {action:'status'})
      if (current && (current.resident !== prior.resident || current.from !== prior.from || current.attached)) throw error
      return prepareDocument(root, input, request, runtime, false)
    }
    await select(root, { ...prior, attachments:prior.attachments+1 }, from, input.title, backgroundKey, recipePath)
    return proposal
  }
  if (prior) await handoff(root, prior, input.title, backgroundKey, runtime)
  const info = await launch(root, { action:'start', from, managed:true, recipePath,
    capture:{ input:{ ...input, recipe:recipePath }, request }, ...backgroundBinding(backgroundKey) }, runtime)
  check(info.managed && info.proposal?.plan.operation === from &&
    info.proposal.plan.recipeHash === input.expectedRecipeHash, 'invalid-resident-receipt')
  return info.proposal
}

// Never wrap work in a retry. A lost attach reply may have created a handle.
// Only a failed probe with no live owner can fall back to a keyed cold start.
export async function withDocument(root, { title, from, backgroundKey, recipe, optional, requireCurrentWriter, pinned }, runtime, work) {
  if (requireCurrentWriter) checkWriterRoute()
  const binding = backgroundBinding(backgroundKey)
  const job = { action:'start', from, managed:true, ...binding, ...(recipe && { recipePath:resolve(recipe) }) }
  let info
  try { info = await control(root, { action:'status' }) }
  catch (error) { if (optional && error.code === 'ENOENT') return; throw error }
  if (pinned) check(info?.resident === pinned.resident && info.from === pinned.from &&
    info.attachments === pinned.attachments, 'resident-mismatch')
  if (!pinned && backgroundKey && ((!optional && from) || runtime.routeRead)) {
    if (from && runtime.driver?.routeHealth && !paths(root).binding) {
      const plan = savedDocument(root, from)
      check(plan.title === title && (!plan.documentHash || plan.documentHash === digest(backgroundKey)), 'document-mismatch')
      await yieldReader(root, title, backgroundKey, runtime, true)
    }
    info = await routeOwner(root, info, title, backgroundKey, runtime, control, match, checkLegacyWork)
  }
  if (!info && optional) return
  if (from && info?.from !== from && reusable(info, backgroundKey)) {
    if (optional) return
    info = await select(root, info, from, title, backgroundKey, job.recipePath)
  }
  // A CLI upgrade cannot patch a running Figma plugin. Keep read-only
  // tasks on the existing connection. Upgrade an idle managed writer only
  // through the normal guarded handoff, before any preflight or permit.
  if (info && from && (info.from !== from || (requireCurrentWriter && info.writerBuild !== writerBuild))) {
    if (optional) return
    await handoff(root, info, title, backgroundKey, runtime)
    info = null
  }
  if (!info) info = await launch(root, job, runtime)
  if (requireCurrentWriter) check(info.writerBuild === writerBuild, 'resident-handoff-required')
  const attach = async () => {
    await match(root, info, title, backgroundKey)
    const handle = await control(root, { action:'borrow', resident:info.resident, from:info.from, pid:process.pid })
    check(handle, 'resident-unavailable')
    return handle
  }
  let handle
  try { handle = await attach() }
  catch (error) {
    if (optional && reason(error) === 'resident-unavailable') return
    if (pinned || !backgroundKey || optional || paths(root).binding || !lostConnection(error) ||
        await control(root,{action:'status'})) throw error
    info = await launch(root, job, runtime)
    if (requireCurrentWriter) check(info.writerBuild === writerBuild, 'resident-handoff-required')
    handle = await attach()
  }
  check(handle?.resident === info.resident && handle.from === info.from && uuid(handle.session) &&
    (paths(root).binding ? handle.browserVerified === true : handle.desktopReleased === true) && handle.writeAuthority === false, 'invalid-resident-receipt')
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
    catch (error) { if (completed && !transient.has(disconnect(error))) throw error }
  }
}

// After discovery has detached, a managed Desktop reader can supply the
// missing membership evidence. It gets one typed read, never the recipe or
// permit. Only the journal can decide whether that read was independent.
async function observeAppendPage(root, runtime, command, report) {
  const { backgroundKey:fileKey, driver = desktop, signal, number } = runtime
  if (command.action !== 'reconcile' || !fileKey || signal?.aborted || !report?.appendPageId ||
      report.operation !== command.operation || report.reason !== 'draft-checkpoint-missing') return report
  const { operation, appendPageId } = report
  try {
    const { plan } = read(join(root, 'operations', operation, 'plan.json'))
    if (plan.binding || paths(root).binding || plan.documentHash !== digest(fileKey) ||
        plan.appendTo !== appendPageId || inspect(root, operation).appendPageId !== appendPageId) return report
    const { run } = await import('./main.mjs')
    const { start:readOnce } = await import('./session.mjs')
    await run({ action:'read', target:{title:plan.title,fileKey}, once:true,
      request:{kind:'children',target:appendPageId} }, { root, driver, number,
      launch:job => readOnce(job, {root, driver, signal, number, autoReader:true}) })
    const current = inspect(root, operation)
    const { appendPageId:requested, ...result } = report
    return { ...result, restriction:current.outcomes?.restriction ?? 'document', next:current.next,
      ...(current.heldAppend && {heldAppend:current.heldAppend}),
      ...(current.appendPageId && {appendPageId:current.appendPageId}) }
  } catch {
    // An unavailable reader cannot clear a hold or hide the original error.
    return report
  }
}

export async function observeDocument(root, target, runtime, command) {
  let attempted = false
  const observe = () => withDocument(root, { ...target, backgroundKey:runtime.backgroundKey }, runtime,
    session => {
      attempted = true
      return sendAuthor(root, { ...command, session })
    })
  try { return await observeAppendPage(root, runtime, command, await observe()) }
  catch (error) {
    // Only a known read may be repeated after a transport loss. Do not
    // replay a launch, a local proposal, a changed view or a document refusal.
    if (!attempted || !runtime.backgroundKey || runtime.signal?.aborted ||
      !['review','verify','observe'].includes(command.action) ||
      !lostConnection(error)) throw error
    await delay(300, undefined, {signal:runtime.signal})
    await revalidateRoute(root,runtime.backgroundKey)
    return observe()
  }
}

// A late reply can never be distinguished from a lost acknowledgment by
// transport status alone. Consult durable milestones. Only observe again.
export async function recoverWrite(root, operation, runtime, error) {
  const row = inspect(root, operation)
  const code = row.interruption?.reason ?? disconnect(error)
  const { browserBinding, authorSession } = runtime
  if (!row.issued || (!runtime.backgroundKey && !authorSession && !browserBinding) ||
      runtime.signal?.aborted || row.status === 'damaged' || row.supersededBy) throw error
  if (!row.permitReturned && !transient.has(code)) {
    // A partial recipe can have a runtime error with a healthy transport.
    // Only reconcile a newly interrupted, keyed Desktop append here.
    if (row.action !== 'explore' || row.acknowledged || row.latestAttempt || authorSession ||
        browserBinding || !runtime.backgroundKey) throw error
    const dir = join(root, 'operations', operation)
    const {plan} = read(join(dir, 'plan.json'))
    if (plan.documentHash !== digest(runtime.backgroundKey) ||
        !interruptedAppend(plan, read(join(dir, 'issued.json')), row.interruption)) throw error
  }
  // Recovery has no recipe, grant or write callback. A disconnected client
  // may have missed a completed write. Preserve its original binding and
  // use a fresh observer even when there is already a successful receipt.
  const target = targetFor(root, operation)
  // The write may outlast its original startup budget. The independent
  // observer has its own bounded wait, shared across both status checks.
  const route = currentRoute()
  const observer = route && {...route,deadline:deadline()}
  const request = {action:'reconcile', operation}
  async function recheck() {
    checkBinding(paths(root).binding, browserBinding)
    if (browserBinding) {
      const {fileKey} = browserBinding
      const state = await browserRequest(root, {action:'status', target:{title:target.title,fileKey}})
      const issued = read(join(root,kinds[row.action].folder,operation,'issued.json'))
      checkBinding(issued.binding, browserBinding)
      check(state.ready && state.editorVerified && state.capabilities?.focused === false &&
        state.instance === issued.instance, 'browser-context-changed')
      if (!authorSession && (!runtime.backgroundKey || !await browserDocument(root))) {
        return browserRequest(root, request)
      }
    }
    if (authorSession) return sendAuthor(root, { ...request, session:authorSession })
    return observeDocument(root, target, runtime, request)
  }
  for (const ms of [250, 900]) {
    await delay(ms, undefined, { signal:runtime.signal })
    try {
      const current = inspect(root, operation)
      if (!current.issued || current.status === 'damaged' || current.supersededBy) break
      const result = observer ? await withRoute(observer,async ()=>{
        if (runtime.backgroundKey) await revalidateRoute(root,runtime.backgroundKey)
        return recheck()
      }) : await recheck()
      if (['verified', 'not-executed'].includes(result.status) && result.operation === operation) {
        return { ...result, recovery:{mode:'read-only', replayed:false} }
      }
      if (!transient.has(result.reason)) break
    } catch (failure) {
      if (!transient.has(disconnect(failure)) &&
        !['author-busy','resident-attached','browser-busy'].includes(reason(failure))) break
    }
  }
  throw error
}
