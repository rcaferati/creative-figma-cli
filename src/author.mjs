// Separate from the reusable reader. Only the owner of this paired plugin
// accepts operation IDs, and only an exact, independent grant can spend one.
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { backgroundBinding, check, sessionControl, validate as validateControl } from './commands.mjs'
import { idleChannel, persistent, sessionInfo } from './continuity.mjs'
import { ready, paths, stageAuthor } from './local.mjs'
import { checkBinding, readiness } from './browser-home.mjs'
import { listen } from './receiver.mjs'
import { openSocket, reuse } from './socket.mjs'
import { loadPlan, read, uuid } from './plan.mjs'
import { inspect, unresolvedWrites } from './journal.mjs'
import { creation } from './drafts.mjs'
import { reconcileOperation, recheck } from './recovery.mjs'
import { previewRevision, preflightRevision, applyRevision } from './revise.mjs'
import { previewPromotion, preflightPromotion, applyPromotion } from './promote.mjs'
import { authorBundle } from '../bridge/author.mjs'

const secret = () => randomBytes(32).toString('hex')
const socket = p => p.socket + '.a'
const sameFields = (value, list) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === list.length && list.every(k => Object.hasOwn(value, k))
const allowed = ['revise', 'promote', 'preflight', 'review', 'reconcile', 'end', 'preview-revision', 'preview-promotion']
const write = action => action === 'revise' || action === 'promote'

function validate(command) {
  const action = command?.action
  if (sessionControl(action)) return validateControl(command)
  check(uuid(command?.session) && allowed.includes(action), 'invalid-author-command')
  const keys = ['action', 'session']
  if (action.startsWith('preview-')) {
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
  // An apply can take three 90-second tasks (observe, write, verify).
  const limits = { timeout: write(action) ? 305000 : 205000, bytes: 1024 * 1024 }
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
  return status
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
  if (action === 'review') {
    check(operation === from, 'author-target-mismatch')
    return recheck(root, from, runtime, 'explore')
  }
  if (action === 'reconcile') {
    belong(root, from, operation)
    return reconcileOperation(root, operation, runtime)
  }
  const row = belong(root, from, operation, action === 'preflight' ? undefined : action)
  check(write(row.action), 'wrong-operation-kind')
  check(row.status === 'prepared', 'operation-already-used')
  if (write(action)) {
    check(previous && previous.preflight === command.preflight && previous.session === command.session &&
      previous.action === action && previous.operation === operation, 'preflight-required')
    check(row.digest === previous.digest, 'plan-changed')
    check(previous.digest === grant.approve, 'independent-approval-required')
  }
  // The observer gets neither the grant nor edit instructions. An
  // intervening change must fail before apply* consumes the proposal.
  const observe = row.action === 'revise' ? preflightRevision : preflightPromotion
  const report = await observe(root, operation, runtime)
  check(report.digest === row.digest, 'plan-changed')
  if (action === 'preflight') return { ...report, preflight: randomUUID() }
  const apply = action === 'revise' ? applyRevision : applyPromotion
  return apply(root, operation, grant, { ...runtime, verifiedAt: previous.verifiedAt })
}

// One listener owns the registration. Each task still has its own ticket,
// proof, validated message sequence, timeout, precondition and evidence.
export async function startAuthor(root, from, {
  driver, number, codeFromEditor, signal, idle = persistent.idle, claimTimeout = 75000, backgroundKey,
  resident = false
}) {
  signal?.throwIfAborted()
  const binding = backgroundBinding(backgroundKey)
  const ctx = loadPlan(root, from)
  check(inspect(root, from).status === 'verified', 'invalid-review')
  const {pageId, frameIds} = creation(ctx)
  const {title, page, referenceId} = ctx.plan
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
  let closeControl, lastProofAt, preflight, attachments = 0
  let phase = 'opening', releasing = false, busy = true, expires, pending
  let until = Infinity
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
    preflight = undefined
    clearTimeout(timer)
    closeControl?.()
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
          try { stage?.reset() } finally { await server?.close() }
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
    if (!session) expires = until
    else if (renew) expires = Math.min(Date.now()+idle, until)
    timer = setTimeout(expire, Math.max(0,expires-Date.now()))
  }
  function expire() {
    clearTimeout(timer)
    preflight = undefined
    if (resident && session && Date.now() < until && !failure && !closing) {
      session = undefined
      available(false)
    } else close().catch(() => {})
  }
  // After suspension, a request can arrive before the scheduled timer runs.
  // Enforce the original wall-clock deadline without disturbing admitted work.
  function checkResidentExpiry() {
    if (resident && !busy && !closing && Date.now() >= expires) expire()
  }
  function residentInfo() {
    return { resident: owner, from, pageId, ...channel.status(), attached: Boolean(session),
      attachments, ...readiness(ctx.paths.binding), writeAuthority: false,
      expiresAt: new Date(until).toISOString(),
      ...(lastProofAt ? { lastProofAt } : {}),
      ...(session ? { idleExpiresAt: new Date(expires).toISOString() } : {}) }
  }
  // A control request is never a task. Only attach issues a handle.
  async function control(command) {
    const action = command?.action
    check(['status','attach','stop'].includes(action) && sameFields(command,
      action === 'status' ? ['action'] : action === 'stop' ? ['action','resident'] :
        ['action','resident','from']), 'invalid-resident-command')
    checkResidentExpiry()
    active()
    if (action === 'status') return residentInfo()
    check(command.resident === owner, 'resident-mismatch')
    check(!busy, 'author-busy')
    check(!session, 'resident-attached')
    check(action !== 'attach' || command.from === from, 'author-target-mismatch')
    busy = true
    clearTimeout(timer)
    if (action === 'stop') {
      await close()
      return { resident: owner, stopped:true }
    }
    try {
      // Only the bound plugin can return the challenge and then send a
      // fresh poll. A listening socket alone cannot open an author session.
      await channel.probe()
      active()
      stage.run(() => {
        const current = loadPlan(root, from)
        check(current.digest === ctx.digest, 'plan-changed')
        for (const id of unresolvedWrites(root, from)) pending.add(id)
      })
      active()
      lastProofAt = new Date().toISOString()
      attachments++
      session = randomUUID()
      available()
      return { ...residentInfo(), session, idleTimeoutMs: idle, verificationRequired: pending.size > 0 }
    } catch (error) {
      await close()
      throw failure ?? error
    }
  }
  const link = {
    instance: driver.instance,
    check(current) {
      active()
      ready(root)
      check(current.plan.title === title && current.plan.page === page &&
        (current.plan.parentOperation ?? current.plan.operation) === from, 'author-target-mismatch')
    },
    listen(handler, reject) {
      active()
      check(!task, 'author-busy')
      task = {handler, fail:reject}
      return {url:server.url+'/task', close:async () => { task = undefined }}
    },
    async submit(job) {
      active()
      await channel.ready()
      active()
      check(task && phase === 'bound' && job.request, 'bridge-disconnected')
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
          return { ended:true, resident:owner, detached:true }
        }
        await close()
        return {ended:true}
      }
      if (pending.size) check(command.action === 'reconcile' && pending.has(command.operation), 'write-unresolved')
      const report = await stage.run(() => execute(root, from, command,
        { link, signal: controller.signal, session, backgroundKey }, previous))
      if (command.action === 'preflight') preflight = { ...report, session, reconnects: channel.status().reconnects }
      if (command.action === 'reconcile' && report.status === 'verified') pending.delete(command.operation)
      renew = report.status === 'verified' || !!report.plan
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
        return reply({code})
      }
      if (req.url === '/bind' && phase === 'claimed') {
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
    server = await listen(receive, number)
    pending = unresolvedWrites(root, from)
    signal?.addEventListener('abort',cancel,{once:true})
    signal?.throwIfAborted()
    desktop = await driver.launch({title,...binding,command:'Pair',signal:launch.signal,onReady({documentKey}){
      active()
      check(['unavailable','unverified'].includes(documentKey),'document-mismatch')
      stage=stageAuthor(ctx.paths,authorBundle({url:server.url,ticket,proof,title,page,referenceId,
        sourceIds:ctx.plan.sources?.map(pin => pin.target), derive:ctx.plan.derive,
        parentOperation:from,pageId,frameIds,basePageId:ctx.index.pageId}, !!ctx.paths.binding))
      phase='armed'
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
    until=Date.now()+persistent.lifetime
    if (resident) {
      await channel.probe()
      active()
      lastProofAt = new Date().toISOString()
    }
    closeSocket=await openSocket(socket(ctx.paths),handle,65536)
    active()
    if (resident) {
      closeControl = await openSocket(ctx.paths.socket + '.r',control)
      active()
    }
    available()
    if (resident) return { ...residentInfo(), ...(backgroundKey ? {backgroundPaired:true} : {}) }
    return {session,from,title,pageId,...readiness(ctx.paths.binding),expiresAt:new Date(until).toISOString(),
      idleTimeoutMs:idle,writeAuthority:false,...(backgroundKey ? {backgroundPaired:true} : {})}
  } catch(error) {
    launched.reject(error)
    fail(error)
    await close()
    throw failure ?? error
  }
}
