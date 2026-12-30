import { distinct } from './routing.mjs'
import { remaining } from './availability.mjs'
import { writeTimeout, readTimeout } from './task-budget.mjs'
// Separate from the reusable reader. Only the owner of this paired plugin
// accepts operation IDs, and only an exact, independent grant can spend one.
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { join, isAbsolute } from 'node:path'
import { statSync } from 'node:fs'
import { backgroundBinding, check, checkWriterIdentity, sessionControl, validate as validateControl } from './commands.mjs'
import { idleChannel, persistent, sessionInfo } from './continuity.mjs'
import { ready, paths, stageAuthor, digest, record, idleRecorder } from './local.mjs'
import { checkBinding, readiness } from './browser-home.mjs'
import { listen } from './receiver.mjs'
import { openSocket, reuse } from './socket.mjs'
import { loadPlan, read, uuid, recipe, preview, validateExplore } from './plan.mjs'
import { inspect, needsAttention, residentWork, unresolvedWrites } from './journal.mjs'
import { creation } from './drafts.mjs'
import { reconcileOperation, recheck, retryingObserver } from './recovery.mjs'
import { previewRevision, preflightRevision, applyRevision, preflightPrepared } from './revise.mjs'
import { previewPromotion, preflightPromotion, applyPromotion } from './promote.mjs'
import { dispatch } from './one-shot.mjs'
import { verify } from './verify.mjs'
import { apply } from './explore.mjs'
import { inlineAppendRecheck } from './write-attempt.mjs'
import { documentListener } from './pool.mjs'
import { authorBundle } from '../bridge/author.mjs'
import { idleShutdown } from './resident-idle.mjs'

// The plugin and its host retain their staged code until they exit. Include
// the host policy revision, never a document, recipe or pairing ticket.
export const writerBuild = digest('document-v8-append-followups\n' + authorBundle({resident:true,documentResident:true}))

// A scoped append hold survives a handoff. Every new writer checks the
// private journal before it can submit a different proposal.
function holdsConnection(row) {
  return !row.heldAppend && (needsAttention(row) || (row.issued && !['verified', 'not-executed'].includes(row.status)))
}

// Existing proposals can be the reason for a handoff (e.g. an upgrade
// before applying a revision). Don't displace work that arrived meanwhile.
export function handoffCheck(root, from, hadProposal) {
  const row = inspect(root, from)
  check(!holdsConnection(row), 'write-unresolved')
  const { unresolved, proposal } = residentWork(root, from)
  check(!unresolved.size, 'write-unresolved')
  check(!proposal || hadProposal !== false, 'author-busy')
  return proposal
}

const secret = () => randomBytes(32).toString('hex')
const socket = p => p.socket + '.a'
const sameFields = (value, list) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === list.length && list.every(k => Object.hasOwn(value, k))
const allowed = ['observe', 'verify', 'explore', 'revise', 'promote', 'preflight', 'review', 'reconcile', 'end', 'preview-revision', 'preview-promotion']
const write = action => action === 'explore' || action === 'revise' || action === 'promote'

function validate(command) {
  const action = command?.action
  if (sessionControl(action)) return validateControl(command)
  check(uuid(command?.session) && allowed.includes(action), 'invalid-author-command')
  const keys = ['action', 'session']
  if (action === 'observe') {
    keys.push('target', 'request')
    validateControl({ action: 'read', target: command.target, request: command.request, once: true })
    check(command.target.fileKey, 'pairing-required')
  } else if (action.startsWith('preview-')) {
    keys.push('input')
    const { input } = command
    const extra = action === 'preview-revision'
      ? input?.edits !== undefined ? ['edits'] : ['frame', 'node', 'property', 'value']
      : ['frame', input?.newPage === undefined ? 'destination' : 'newPage']
    check(sameFields(input, ['from','baseline',...extra]) && uuid(input.from), 'unexpected-options')
    if (input.edits !== undefined) check(Array.isArray(input.edits) && input.edits.length > 0 &&
      input.edits.length <= 64 && Buffer.byteLength(JSON.stringify(input.edits)) <= 49152, 'invalid-edits')
  } else if (action !== 'end') {
    keys.push('operation')
    check(uuid(command.operation), 'invalid-operation')
    if (write(action)) {
      keys.push('grant', 'preflight')
      check((sameFields(command.grant, ['operation','approve']) ||
        (sameFields(command.grant, ['operation','approve','authorization']) &&
          typeof command.grant.authorization === 'string' && /^[0-9a-f]{64}$/.test(command.grant.authorization))) &&
        command.grant.operation === command.operation && typeof command.grant.approve === 'string',
      'independent-approval-required')
      check(uuid(command.preflight), 'preflight-required')
    }
  }
  check(sameFields(command, keys), 'unexpected-options')
}

export async function sendAuthor(root, command) {
  validate(command)
  const { action, operation } = command
  // Leave room for independent observation and read-only recovery.
  const limits = { timeout: write(action) ? writeTimeout : readTimeout, bytes: 1024 * 1024 }
  let reply
  try {
    reply = await reuse(socket(paths(root)), command, limits)
  } catch (error) {
    // An outstanding hold can also raise write-unresolved. Only report the
    // event saved for this request, with diagnostics validated by inspect.
    if (Number.isFinite(error.failedAt) && (write(action) || action === 'review')) {
      const row = inspect(root, operation)
      const events = write(action) ? [row.interruption] : row.attempts
      const event = events?.find(e => e && Date.parse(e.at) === error.failedAt && e.status !== 'verified')
      if (event) error.operationFailure = { operation, ...event }
    }
    throw error
  }
  check(reply, 'author-session-unavailable')
  if (action === 'preflight') {
    const { binding } = paths(root)
    checkBinding(reply.binding, binding)
    check(reply.operation === operation && write(reply.action) && uuid(reply.preflight) &&
      reply.writeAuthority === false && (binding ? reply.browserVerified === true : reply.desktopReleased === true) &&
      /^[0-9a-f]{64}$/.test(reply.digest) && Number.isFinite(Date.parse(reply.verifiedAt)), 'invalid-author-response')
    if (!binding) {
      check(reply.writerBuild === writerBuild, 'resident-handoff-required')
      // The peer version stays local to this exchange.
      delete reply.writerBuild
    }
  }
  return reply
}

function belong(root, from, operation, action) {
  const status = inspect(root, operation)
  check(status.action && status.status !== 'damaged', 'invalid-operation')
  if (action) check(action === status.action, 'wrong-operation-kind')
  if (status.action === 'explore') check(operation === from, 'author-target-mismatch')
  else {
    const folder = status.action === 'revise' ? 'revisions' : 'promotions'
    const { plan, digest } = read(join(root, folder, operation, 'plan.json'))
    check(plan.parentOperation === from, 'author-target-mismatch')
    return { ...status, digest }
  }
  return { ...status, digest: loadPlan(root, from).digest }
}

// No client-supplied source, document reference, callback, raw edit, or
// grant reaches the task transport. Replay protection lives in apply*.
async function execute(root, from, command, runtime, previous) {
  const {action, input, operation, grant} = command
  if (action === 'preview-revision') {
    check(input.from === from, 'author-target-mismatch')
    return previewRevision(root, input)
  }
  if (action === 'preview-promotion') {
    belong(root, from, input.from)
    return previewPromotion(root, input, runtime)
  }
  if (action === 'observe') return runtime.read(command)
  if (action === 'verify') {
    belong(root, from, operation, 'revise')
    return recheck(root, operation, runtime, 'revise')
  }
  if (action === 'review') {
    check(operation === from, 'author-target-mismatch')
    return recheck(root, from, runtime, 'explore')
  }
  if (action === 'reconcile') {
    belong(root, from, operation)
    return reconcileOperation(root, operation, runtime)
  }
  const row = belong(root, from, operation, action === 'preflight' ? undefined : action)
  check(write(row.action) && (row.action !== 'explore' || runtime.recipePath), 'wrong-operation-kind')
  check(row.status === 'prepared', 'operation-already-used')
  if (write(action)) {
    check(previous && previous.preflight === command.preflight && previous.session === command.session &&
      previous.action === action && previous.operation === operation, 'preflight-required')
    check(row.digest === previous.digest, 'plan-changed')
    check(previous.digest === grant.approve, 'independent-approval-required')
  }
  // The observer gets neither the grant nor edit instructions. Recheck
  // before consuming the proposal, using the writer's own fresh capture
  // for document-bound appends and a separate observer otherwise.
  if (row.action === 'explore') {
    check(runtime.recipePath && recipe(runtime.recipePath).sha256 === runtime.link.recipeHash, 'recipe-changed')
    const ctx = loadPlan(root, operation)
    if (action === 'preflight') delete runtime.link.appendPin
    if (action === 'preflight' || !inlineAppendRecheck(ctx.plan, runtime.link)) {
      const report = await preflightPrepared({ ...ctx, request: { baseline: true } }, runtime, () => {})
      check(report.digest === row.digest, 'plan-changed')
      if (action === 'preflight') return { ...report, preflight: randomUUID() }
    }
    return apply(root, operation, runtime.recipePath, grant, { ...runtime, verifiedAt: previous.verifiedAt })
  }
  const observe = row.action === 'revise' ? preflightRevision : preflightPromotion
  const report = await observe(root, operation, runtime)
  check(report.digest === row.digest, 'plan-changed')
  if (action === 'preflight') return { ...report, preflight: randomUUID() }
  const commit = action === 'revise' ? applyRevision : applyPromotion
  return commit(root, operation, grant, { ...runtime, verifiedAt: previous.verifiedAt })
}

// One listener owns the registration. Each task still has its own ticket,
// proof, validated message sequence, timeout, precondition and evidence.
export async function startAuthor(root, from, {
  driver, number, codeFromEditor, signal, idle = persistent.idle, claimTimeout = 75000, backgroundKey,
  resident = false, managed = false, recipePath, capture, idlePolicy, documentMode = true
}) {
  signal?.throwIfAborted()
  const binding = backgroundBinding(backgroundKey)
  // A managed Desktop author owns one verified editor. Only the private
  // owner socket may select a different locally recorded round.
  check(!managed || (resident && uuid(from)), 'invalid-resident-command')
  check(!capture || (managed && recipePath && !paths(root).binding), 'invalid-resident-command')
  let prepared = recipePath && recipe(recipePath)
  let ctx, proposal, pageId, frameIds, discovery = false
  if (capture) {
    const { input, request } = capture
    validateExplore(input)
    if (request) validateControl({ action:'read', target:{ title:input.title }, request, once:true })
    check(prepared.sha256 === input.expectedRecipeHash && input.recipe === recipePath, 'recipe-changed')
    const sources = request?.targets?.map(target => ({ target }))
    ctx = { paths:ready(root), index:{}, plan:{ ...input, page:input.page ?? '', operation:from, action:'explore',
      referenceId: sources?.[0].target ?? request?.target ?? null, sources } }
  } else {
    ctx = loadPlan(root, from)
    const row = inspect(root, from)
    if (prepared) {
      check(managed && !ctx.paths.binding && row.status === 'prepared', 'operation-not-prepared')
      check(prepared.sha256 === ctx.plan.recipeHash, 'recipe-changed')
    } else {
      check(row.status === 'verified' || (managed && row.issued && ['created-unverified','write-unresolved'].includes(row.status)), 'invalid-review')
      discovery = row.status === 'write-unresolved'
      if (!discovery) ({pageId, frameIds} = creation(ctx))
    }
  }
  const {title} = ctx.plan
  const key = ctx.paths.binding?.fileKey ?? backgroundKey
  const documentResident = !!(documentMode && managed && key)
  if (ctx.plan.documentHash) check(backgroundKey && ctx.plan.documentHash === digest(backgroundKey), 'document-mismatch')
  if (prepared && !capture && !ctx.paths.binding && backgroundKey) check(ctx.plan.documentHash, 'document-mismatch')
  const rounds = new Set([from])
  const owner = resident ? randomUUID() : undefined
  let session = resident ? undefined : randomUUID()
  const ticket = secret(), proof = secret()
  const code = String(randomInt(100000000)).padStart(8, '0')
  const controller = new AbortController()
  const launch = new AbortController()
  const failed = Promise.withResolvers(), stopped = Promise.withResolvers()
  failed.promise.catch(() => {})
  const bound = Promise.withResolvers()
  let stage, server, desktop, task, channel, closeSocket, timer, closing, failure
  let closeControl, lastProofAt, preflight, borrower, attachments = 0
  let reads = 0
  let phase = 'opening', releasing = false, busy = true, expires, pending
  function stillPending() {
    for (const id of pending) {
      const row = inspect(root, id)
      // Scoped reviews stay in the journal. Every write still has to pass
      // the per-document dependency check, including this resident's writes.
      if (row.restriction === 'affected-designs' || row.status === 'not-executed' ||
          (row.issued && row.status === 'verified' && !needsAttention(row))) pending.delete(id)
    }
    return pending.size > 0
  }
  let until = Infinity
  let retiring = false
  const automatic = managed && backgroundKey && !ctx.paths.binding && driver.restartHealth
    ? idleShutdown({
      onHold: idleRecorder(ctx.paths.base, owner),
      settleRenewal: signal => channel.settleRenewal(signal),
      eligible() {
        if (session) return { held:'connection', detail:'attached' }
        if (task || busy) return { held:'connection', detail:'busy' }
        if (preflight) return { held:'connection', detail:'preflight' }
        if (closing || failure || phase !== 'bound') return { held:'connection', detail:'not-bound' }
        if (Date.now() >= until) return { held:'connection', detail:'expired' }
        const { state } = channel.status()
        if (state !== 'connected') return { held:'connection', detail:state }
        if (stillPending()) return { held:'verification', detail:'pending-check' }
        const row = inspect(root, from)
        if (row.status === 'prepared' && Date.parse(ctx.plan.expiresAt) > Date.now()) {
          return { held:'proposal', detail:'exploration' }
        }
        if (holdsConnection(row)) {
          return { held:'verification', detail:'exploration' }
        }
        for (const id of rounds) {
          if (id === from) continue
          const row = inspect(root, id)
          if (row.status === 'prepared' && Date.parse(read(join(root,'operations',id,'plan.json')).plan.expiresAt) > Date.now()) {
            return {held:'proposal', detail:'exploration'}
          }
          const work = residentWork(root, id)
          if (work.unresolved.size) return { held:'verification', detail:'revision-or-promotion' }
          if (work.proposal) return { held:'proposal', detail:'revision-or-promotion' }
        }
        const work = residentWork(root, from)
        if (work.unresolved.size) return { held:'verification', detail:'revision-or-promotion' }
        if (work.proposal) return { held:'proposal', detail:'revision-or-promotion' }
        return null
      },
      probe: signal => driver.restartHealth({ title, backgroundKey, signal }),
      retire() {
        retiring = true
        close().catch(() => {})
      }
    }, idlePolicy) : undefined
  function fail(error) {
    if (failure || closing) return
    failure = error
    failed.reject(error)
    if (!desktop) launch.abort()
    controller.abort()
    task?.fail(error)
    if (!busy) close().catch(() => {})
  }
  const cancel = () => fail(ctx.paths.binding && signal?.reason instanceof Error ? signal.reason : new Error('operation-cancelled'))
  async function wait(promise, ms) {
    let stop
    try {
      return await Promise.race([promise, failed.promise, new Promise((_, reject) => {
        stop = setTimeout(() => reject(new Error('bridge-timeout')), ms)
      })])
    } finally { clearTimeout(stop) }
  }
  function close() {
    if (closing) return closing
    automatic?.suspend()
    preflight = undefined
    clearTimeout(timer)
    if (!retiring) closeControl?.()
    closeSocket?.()
    signal?.removeEventListener('abort', cancel)
    closing = (async () => {
      try {
        if (phase === 'bound' && !failure) {
          await channel.ready(3500)
          phase = 'stopping'
          channel.send({stop:true})
          await wait(stopped.promise, 3500)
        }
      } finally {
        channel?.close()
        phase = 'closed'
        try {
          if (desktop && !releasing) { desktop.close(); await desktop.closed }
        } finally {
          try {
            try { stage?.reset() } finally { await server?.close() }
          } finally {
            // A keyed client arriving during idle teardown can wait here
            // until both the manifest and the loopback port are released.
            await automatic?.drain()
            if (retiring) closeControl?.()
          }
        }
      }
    })()
    return closing
  }
  function active() {
    if (failure) throw failure
    check(!closing && Date.now() < until, 'author-session-expired')
  }
  function available(renew = true) {
    busy = false
    if (!session) {
      expires = until
      automatic?.detached(attachments > 0)
    }
    else if (renew) expires = Math.min(Date.now()+idle, until)
    timer = setTimeout(expire, Math.max(0,expires-Date.now()))
  }
  function expire() {
    clearTimeout(timer)
    preflight = undefined
    if (resident && session && Date.now() < until && !failure && !closing) {
      session = undefined
      server.session?.(null)
      borrower = undefined
      available(false)
    } else close().catch(() => {})
  }
  // After suspension, a request can arrive before the scheduled timer runs.
  // Enforce the original wall-clock deadline without disturbing admitted work.
  function checkResidentExpiry() {
    if (!resident || busy || closing) return
    if (Date.now() >= expires) return expire()
    // Automatic attachments last for one CLI invocation. Signal zero only
    // checks existence. Unknown liveness and explicit sessions retain their
    // full leases. Never interrupt a task or discard pending verification.
    if (borrower && session) {
      try { process.kill(borrower, 0) }
      catch (error) { if (error.code === 'ESRCH') expire() }
    }
  }
  function residentInfo() {
    const creativeHoldUntil = automatic?.creativeHoldUntil()
    return { resident: owner, from, pageId, writerBuild, ...channel.status(),
      ...(desktop?.route && releasing && {desktopRoute:{method:desktop.route,restored:true}}),
      ...(automatic && documentResident && { routeHandoff:true }),
      ...(managed && { managed: true, guardedHandoff: true }),
      ...(documentResident && {documentResident:true, rounds:rounds.size}),
      ...(creativeHoldUntil && { creativeHoldUntil }),
      ...(automatic?.status() && { idleShutdown: automatic.status() }),
      ...(task?.progress && { reviewProgress: task.progress }), attached: Boolean(session),
      attachments, ...readiness(ctx.paths.binding), writeAuthority: false,
      expiresAt: new Date(until).toISOString(),
      ...(lastProofAt ? { lastProofAt } : {}),
      ...(session ? { idleExpiresAt: new Date(expires).toISOString() } : {}) }
  }
  // Switching between rounds changes no document data. Read the journal
  // again under the staged build lock. A failed switch retains the old scope.
  function selectRound(command) {
    active()
    const next = command.next
    const current = loadPlan(root, next)
    const { plan } = current
    checkBinding(plan.binding, ctx.paths.binding)
    check(plan.title === title && (plan.binding || plan.documentHash === digest(key)), 'document-mismatch')
    const row = inspect(root, next)
    let drawing, draft
    if (command.recipePath !== null) {
      check(row.status === 'prepared', 'operation-not-prepared')
      const path = command.recipePath
      check(typeof path === 'string' && isAbsolute(path) && path.length <= 4096, 'invalid-recipe')
      const info = statSync(path)
      check(info.isFile() && info.size <= 1024 * 1024, 'invalid-recipe-size')
      drawing = recipe(path)
      check(drawing.sha256 === plan.recipeHash, 'recipe-changed')
    } else {
      check(row.status === 'verified' || (row.issued && ['created-unverified','write-unresolved'].includes(row.status)), 'invalid-review')
      if (row.status !== 'write-unresolved') draft = creation(current)
    }
    const unresolved = unresolvedWrites(root, next)
    if (row.issued && !['verified', 'not-executed'].includes(row.status)) unresolved.add(next)
    check(!stillPending(), 'write-unresolved')
    handoffCheck(root, from)
    for (const id of rounds) if (id !== next && id !== from) handoffCheck(root, id)
    from = next
    ctx = current
    recipePath = command.recipePath ?? undefined
    prepared = drawing
    capture = proposal = preflight = undefined
    pageId = draft?.pageId
    frameIds = draft?.frameIds
    discovery = row.status === 'write-unresolved'
    pending = unresolved
    rounds.add(next)
    lastProofAt = new Date().toISOString()
  }
  // A control request is never a task. Only attach issues a handle.
  async function control(command) {
    const action = command?.action
    const borrow = action === 'borrow'
    const select = action === 'select' && documentResident
    const route = automatic && documentResident && ['check-route','yield-route'].includes(action)
    const handoff = action === 'handoff'
    const lease = action === 'hold' || action === 'release'
    check((route || lease || select || ['status','attach','borrow','stop','match','handoff'].includes(action)) && sameFields(command,
      route ? ['action','resident','from','attachments','titleHash','fileHash',...(action === 'yield-route' ? ['deadline'] : [])] :
      select ? ['action','resident','from','attachments','fileHash','next','recipePath'] :
      handoff ? ['action','resident','from','title','fileHash','attachments','hadProposal'] :
      action === 'status' ? ['action'] : action === 'match' ? ['action','resident','title','fileHash'] : action === 'stop' || lease ? ['action','resident'] :
        borrow ? ['action','resident','from','pid'] : ['action','resident','from']), 'invalid-resident-command')
    if (borrow) check(Number.isInteger(command.pid) && command.pid > 0 && command.pid <= 2147483647,
      'invalid-resident-command')
    if (retiring) {
      await closing
      throw Error('resident-unavailable')
    }
    checkResidentExpiry()
    active()
    if (action === 'status') return residentInfo()
    check(command.resident === owner, 'resident-mismatch')
    if (handoff) check(managed && backgroundKey && command.fileHash !== null &&
      typeof command.hadProposal === 'boolean', 'invalid-resident-command')
    if (action === 'match' || handoff) {
      check(command.title === title && (command.fileHash === null ||
        (key && digest(key) === command.fileHash)), 'document-mismatch')
      if (!handoff) return { resident: owner, matched: true }
    }
    check(!busy, 'author-busy')
    check(!session, 'resident-attached')
    if (lease) {
      check(automatic, 'resident-hold-unsupported')
      if (action === 'hold') automatic.hold(until)
      else automatic.release()
      return residentInfo()
    }
    check(action === 'stop' || command.from === from, 'author-target-mismatch')
    if (route) {
      check(distinct(command,title,key), 'document-mismatch')
      check(command.attachments === attachments && !automatic.creativeHoldUntil(), 'route-owner-busy')
      const held = automatic.blocker()
      check(!held, held?.held === 'verification' ? 'write-unresolved' : 'route-owner-busy')
      // Existing rounds can each have independent work in the journal.
      for (const id of rounds) handoffCheck(root, id, false)
      if (action === 'check-route') return {resident:owner, available:true}
      check(Number.isSafeInteger(command.deadline) && remaining(command.deadline)>0, 'pairing-deferred')
      // No await between revalidation, claiming the worker and closing it.
      retiring = true
      await close()
      return {resident:owner, stopped:true}
    }
    if (select) {
      check(command.fileHash === digest(key), 'document-mismatch')
      check(uuid(command.next) && command.next !== from, 'invalid-operation')
      check(attachments === command.attachments, 'author-busy')
      check(!stillPending(), 'write-unresolved')
      handoffCheck(root, from)
    }
    if (handoff) {
      // No await between the final checks and claiming the owner. A client
      // that attached and detached while the launcher waited wins the race.
      check(!stillPending(), 'write-unresolved')
      handoffCheck(root, from, command.hadProposal)
      check(command.attachments === attachments, 'author-busy')
    }
    automatic?.suspend()
    busy = true
    clearTimeout(timer)
    if (action === 'stop' || handoff) {
      await close()
      return { resident: owner, stopped:true }
    }
    try {
      // Only the bound plugin can return the challenge and then send a
      // fresh poll. A listening socket alone cannot open an author session.
      await channel.probe()
      active()
      if (select) {
        try {
          stage.run(() => selectRound(command))
          return residentInfo()
        } finally {
          // A local proposal mismatch must not tear down a healthy editor.
          if (!failure && !closing) available(false)
        }
      }
      stage.run(() => {
        const current = loadPlan(root, from)
        check(current.digest === ctx.digest, 'plan-changed')
        for (const id of unresolvedWrites(root, from)) pending.add(id)
      })
      active()
      lastProofAt = new Date().toISOString()
      attachments++
      session = randomUUID()
      server.session?.(session)
      borrower = borrow ? command.pid : undefined
      available()
      return { ...residentInfo(), session, idleTimeoutMs: idle, verificationRequired: stillPending() }
    } catch (error) {
      if (busy || failure) await close()
      throw failure ?? error
    }
  }
  const link = {
    instance: driver.instance,
    resident:resident && !ctx.paths.binding,
    documentResident,
    get recipeHash() { return prepared?.sha256 },
    get stagedSource() { return prepared?.source },
    check(current) {
      active()
      ready(root)
      check(current.plan.title === title && current.plan.page === ctx.plan.page &&
        (current.plan.parentOperation ?? current.plan.operation) === from, 'author-target-mismatch')
    },
    listen(handler, reject) {
      active()
      check(!task, 'author-busy')
      task = {handler, fail:reject}
      return {url:server.url+'/task', close:async () => { task = undefined }}
    },
    progress(completed, total) {
      check(task && phase === 'running', 'unexpected-bridge-message')
      task.progress = { completed, total }
    },
    async submit(job) {
      active()
      await channel.ready()
      active()
      check(task && phase === 'bound' && (job.request || (prepared && job.operation === from && job.options)), 'bridge-disconnected')
      if (documentResident) {
        // Use only the host's already validated scope. The first independent
        // review follows creation before execute() has returned to handle().
        if (!pageId && prepared && (job.request?.pageId || job.request?.discover)) {
          if (job.request.discover && inspect(root, from).permitReturned) discovery = true
          else ({ pageId, frameIds } = creation(ctx))
        }
        const { page, referenceId, sources, derive, options } = ctx.plan
        if (ctx.paths.binding) delete job.browser
        job.round = { parentOperation:from, appendTo:ctx.plan.appendTo, page, referenceId, sourceIds:sources?.map(pin => pin.target),
          derive, basePageId:ctx.index.pageId, pageId, frameIds, discovery,
          fresh:!!prepared && !pageId && !discovery, bootstrap:!ctx.index.pageId, ...(job.options && {options}) }
      }
      channel.send({ job })
      phase = 'running'
    },
    complete() {
      check(task && phase === 'running', 'unexpected-bridge-message')
      channel.complete()
      phase = 'bound'
    },
    async confirmPreflight() {
      // Require the original plugin to return to its view-checked poll.
      await channel.ready()
      if (ctx.paths.binding) await desktop.checkContext(true)
      active()
      check(Date.now() < expires, 'author-session-expired')
    }
  }
  async function readEvidence({ target, request }) {
    check(resident && target.title === title && target.fileKey === key, 'document-mismatch')
    const result = await dispatch(ctx, { link, signal:controller.signal, request:{ observe:request } })
    const verified = verify(request, result)
    if (capture && !ctx.index.pageId) ctx.index.pageId = verified.data.pageId
    return record(ctx.paths, { id:randomUUID(), session:owner, read:++reads, reused:reads > 1,
      request, titleHash:digest(title), ...(backgroundKey && !ctx.paths.binding && {documentHash:digest(backgroundKey)}), binding:'paired-instance', documentWrites:0, reader:'resident',
      observedAt:new Date().toISOString(), ...(ctx.paths.binding
        ? {backend:'browser', browser:ctx.paths.binding, instance:driver.instance, browserVerified:true}
        : {desktopReleased:true}) }, verified)
  }
  async function handle(command) {
    validate(command)
    checkResidentExpiry()
    check(session && command.session === session, 'author-session-mismatch')
    active()
    check(!busy, 'author-busy')
    check(Date.now() < expires, 'author-session-expired')
    if (sessionControl(command.action)) {
      if (command.action === 'reconnect') {
        preflight = undefined
        busy = true
        clearTimeout(timer)
        try {
          await channel.reconnect()
          active()
          check(Date.now() < expires, 'author-session-expired')
        } finally {
          busy = false
          if (failure || Date.now() >= until) await close()
          else if (!closing) available(false)
        }
      }
      return sessionInfo('author', session, channel, idle, expires, until, ctx.paths.binding)
    }
    if (command.action !== 'end') check(channel.status().state !== 'reconnecting', 'session-reconnecting')
    busy = true
    clearTimeout(timer)
    // Each admitted task consumes or supersedes the previous observation,
    // even if that task fails. Idle status queries leave it intact.
    const previous = preflight?.reconnects === channel.status().reconnects ? preflight : undefined
    preflight = undefined
    let renew = false
    try {
      if (command.action === 'end') {
        if (resident) {
          session = undefined
          server.session?.(null)
          borrower = undefined
          return { ended:true, resident:owner, detached:true }
        }
        await close()
        return {ended:true}
      }
      if (stillPending()) {
        check(pending.has(command.operation) && (command.action === 'reconcile' ||
          (['review','verify'].includes(command.action) && inspect(root, command.operation).acknowledged)),
        'write-unresolved')
      }
      const report = await stage.run(() => execute(root, from, command,
        { link, signal: controller.signal, session, backgroundKey, recipePath, read:readEvidence }, previous))
      if (command.operation === from && report.status === 'verified' && !pageId) {
        ;({ pageId, frameIds } = creation(ctx))
      }
      if (command.action === 'preflight') preflight = { ...report, session, reconnects: channel.status().reconnects }
      if (['reconcile','review','verify'].includes(command.action) && ['verified','not-executed'].includes(report.status)) pending.delete(command.operation)
      renew = report.status === 'verified' || !!report.plan
      if (command.action === 'preflight' && !ctx.paths.binding) return { ...report, writerBuild }
      return report
    } catch (error) {
      if (write(command.action)) {
        if (error.operationFailure) {
          if (error.operationFailure.status !== 'refused') pending.add(command.operation)
        } else {
          // Saving the interruption itself can fail after a permit was issued.
          // Rebuild the hold from durable receipts or retire the binding.
          try {
            for (const id of unresolvedWrites(root, from)) pending.add(id)
          } catch (journalError) {
            fail(journalError)
            throw journalError
          }
        }
      }
      throw error
    } finally {
      // Reconciliation can return a diagnostic instead of throwing. A
      // terminated plugin cannot serve another task in either case.
      if (phase === 'running' && !task && !closing) fail(new Error('bridge-disconnected'))
      if (!closing && (failure || Date.now() >= until)) await close()
      else if (!closing) available(renew)
    }
  }
  async function receive(req, res) {
    res.setHeader('Access-Control-Allow-Origin','*')
    res.setHeader('Access-Control-Allow-Headers','Content-Type, X-Creative-Figma')
    res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS')
    res.setHeader('Cache-Control','no-store')
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    if (req.method !== 'POST') return res.writeHead(403).end()
    if (req.url.startsWith('/task/')) {
      if (!task || phase !== 'running') return res.writeHead(403).end()
      req.url = req.url.slice(5)
      return stage.run(() => task.handler(req,res))
    }
    if (req.headers['x-creative-figma'] !== ticket) return res.writeHead(403).end()
    const reply = (data={}) => res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({proof,...data}))
    try {
      const parts = []
      let length = 0
      for await (const chunk of req) {
        check((length += chunk.length) <= 1024, 'payload-too-large')
        parts.push(chunk)
      }
      if (req.url === '/claim' && phase === 'armed') {
        phase = 'claimed'
        return reply({code, expectedKey:backgroundKey})
      }
      if (req.url === '/bind' && phase === 'claimed') {
        checkWriterIdentity(backgroundKey, JSON.parse(Buffer.concat(parts).toString('utf8'))?.pluginKey)
        phase = 'pairing'
        await launched.promise
        await desktop.checkContext()
        if (backgroundKey) check(typeof desktop.readPairingCode === 'function', 'background-pairing-unavailable')
        const supplied = backgroundKey || ctx.paths.binding ? await desktop.readPairingCode() : await codeFromEditor('author',controller.signal)
        check(supplied === code,'pairing-failed')
        await desktop.checkContext()
        active()
        phase = 'bound'
        channel = idleChannel(fail, wait, { author:resident })
        return reply({accept:true, continuation:channel.token})
      }
      if (resident && req.url === '/pulse' && phase === 'bound') {
        channel.pulse(JSON.parse(Buffer.concat(parts).toString('utf8')))
        return reply()
      }
      if (req.url === '/next' && phase === 'bound') {
        channel.accept(res, JSON.parse(Buffer.concat(parts).toString('utf8')), reply)
        checkResidentExpiry()
        bound.resolve()
        return
      }
      if (req.url === '/stopped' && phase === 'stopping') {
        phase = 'stopped'
        reply()
        return stopped.resolve()
      }
      throw Error(req.url === '/blocked' ? 'context-changed':'unexpected-bridge-message')
    } catch(error) {
      if (!res.headersSent) res.writeHead(409).end()
      fail(error)
    }
  }
  const launched = Promise.withResolvers()
  launched.promise.catch(()=>{})
  try {
    server = await listen(receive, number ?? (documentResident && !ctx.paths.binding ?
      documentListener({role:'author',key, driver,title, resident:owner,signal:launch.signal,onFailure:fail}) : undefined))
    pending = unresolvedWrites(root, from)
    if (managed && !prepared && inspect(root, from).status !== 'verified') pending.add(from)
    signal?.addEventListener('abort',cancel,{once:true})
    signal?.throwIfAborted()
    desktop = await retryingObserver(driver).launch({title,manifest:ctx.paths.manifest,...binding,park:server.park,write:false,command:'Pair',signal:launch.signal,onReady({documentKey}){
      active()
      check(['unavailable','unverified'].includes(documentKey),'document-mismatch')
      stage=server.arm ? server.arm({ticket,proof,title}) : stageAuthor(ctx.paths,authorBundle({url:server.url,ticket,proof,title,page:ctx.plan.page,appendTo:ctx.plan.appendTo,referenceId:ctx.plan.referenceId,documentResident,
        sourceIds:ctx.plan.sources?.map(pin => pin.target), derive:ctx.plan.derive,
        parentOperation:from,pageId,frameIds,basePageId:ctx.index.pageId, resident:resident && (!ctx.paths.binding || documentResident),
        bootstrap:!!capture,discovery,options:prepared && ctx.plan.options}, !!ctx.paths.binding, documentResident ? undefined : prepared?.source))
      phase='armed'
      if (stage.assertCurrent) return () => {
        active()
        check(phase === 'armed', 'background-plugin-unconfirmed')
        stage.assertCurrent()
      }
    }})
    launched.resolve()
    desktop.closed.then(()=>{if(!releasing&&!closing)fail(new Error('desktop-context-lost'))},fail)
    await wait(bound.promise,claimTimeout).catch(error => {
      if (backgroundKey && error.message === 'bridge-timeout' && ['armed', 'claimed'].includes(phase)) {
        throw new Error('background-plugin-unconfirmed')
      }
      throw error
    })
    await desktop.checkContext()
    active()
    releasing=true
    desktop.close()
    await desktop.closed
    active()
    server.released?.()
    until=Date.now()+persistent.lifetime
    if (resident) {
      await channel.probe()
      active()
      lastProofAt = new Date().toISOString()
    }
    // Figma can retire a running development plugin when its entry
    // changes on disk. Only close() resets the pinned build.
    if (capture) {
      await stage.run(async () => {
        const target = { title, fileKey:backgroundKey }
        const index = await readEvidence({ target, request:{kind:'index'} })
        const reference = capture.request && await readEvidence({ target, request:capture.request })
        proposal = preview(root, { ...capture.input, index:index.id,
          ...(reference ? { reference:reference.id } : { blank:true }) }, from)
        ctx = loadPlan(root, from)
      })
    }
    closeSocket=await openSocket(socket(ctx.paths),handle,65536)
    active()
    if (resident) {
      closeControl = await openSocket(ctx.paths.socket + '.r',control,16384)
      active()
    }
    available()
    if (resident) return { ...residentInfo(), ...(proposal && { proposal }), ...(backgroundKey ? {backgroundPaired:true} : {}) }
    return {session,from,title,pageId,...readiness(ctx.paths.binding),expiresAt:new Date(until).toISOString(),
      idleTimeoutMs:idle,writeAuthority:false,...(backgroundKey ? {backgroundPaired:true} : {})}
  } catch(error) {
    launched.reject(error)
    fail(error)
    await close()
    throw failure ?? error
  }
}
