import { deadline, remaining, waiting, available } from './availability.mjs'
import { canAttemptPairing, waitForPairing } from './pair-readiness.mjs'
import { reuse } from './socket.mjs'
import { fork } from 'node:child_process'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { once } from 'node:events'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { check, parse, backgroundBinding, sessionControl } from './commands.mjs'
import { withRoute, currentRoute, paths, ready, read, digest, home, uuid } from './local.mjs'
import * as desktop from '../desktop/mac.mjs'
import { desktopTitle } from './desktop-home.mjs'
import { poolDir, validHash, validId, packets } from './pool-wire.mjs'

// A lease lasts exactly as long as this private connection. A lost response
// never resubmits a command. Only a passive directory lookup can be retried.
async function lease(directory, message, ms = 5000, signal) {
  signal?.throwIfAborted()
  check(ms > 0,'route-owner-busy')
  const socket = createConnection(join(directory,'control'))
  let pending = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const cancel = () => socket.destroy()
  const end = deadline(ms)
  const note = setTimeout(()=>waiting(message.action === 'lock' ? 'document-busy':'launcher-busy',end),400)
  const timer = setTimeout(()=>{ pending.reject(Error('route-owner-busy')); cancel() }, ms)
  signal?.addEventListener('abort',cancel,{once:true})
  socket.once('error',error=>pending.reject(error))
  const send = packets(socket, reply => {
    if (reply.error) pending.reject(Error(reply.error))
    else pending.resolve(reply)
  }, () => {
    pending.reject(Error('coordinator-disconnected'))
    closed.resolve()
  })
  try {
    send(message)
    const reply = await pending.promise
    async function exchange(action, until) {
      signal?.throwIfAborted()
      check(!socket.destroyed,'coordinator-disconnected')
      check(remaining(until)>0,'pairing-deferred')
      pending = Promise.withResolvers()
      const alarm = setTimeout(()=>{ pending.reject(Error('pairing-deferred')); cancel() },remaining(until))
      signal?.addEventListener('abort',cancel,{once:true})
      try {
        send({action})
        const response = await pending.promise
        signal?.throwIfAborted()
        check(remaining(until)>0,'pairing-deferred')
        return response
      } finally {
        clearTimeout(alarm)
        signal?.removeEventListener('abort',cancel)
      }
    }
    return {reply, send, exchange, socket, closed:closed.promise, close:cancel}
  } catch (error) { cancel(); throw error }
  finally {
    signal?.removeEventListener('abort',cancel)
    clearTimeout(timer)
    clearTimeout(note)
  }
}

export async function lookup(root, ms = 5000) {
  try {
    const link = await lease(poolDir(root),{action:'list'},ms)
    link.close()
    check(validHash(link.reply.generation) && Array.isArray(link.reply.entries),'invalid-coordinator')
    return link.reply
  } catch (error) { if (!['ENOENT','ECONNREFUSED'].includes(error.code)) throw error }
}

async function startHost(root) {
  const child = fork(new URL('./pool-worker.mjs',import.meta.url), [], {
    execArgv:[], env:{...process.env, CREATIVE_FIGMA_HOME:root}, detached:true,
    stdio:['ignore','ignore','ignore','ipc']
  })
  try {
    const [reply] = await once(child,'message',{signal:AbortSignal.timeout(8000)})
    if (!reply.ready && reply.error !== 'bridge-busy') throw Error(reply.error)
    for (let i=0;i<25;i++) {
      const live = await lookup(root)
      if (live) return live
      await delay(40)
    }
    throw Error('bridge-busy')
  } finally { child.unref() }
}

export async function locked(root,hash,generation,work,signal,end = deadline(),key) {
  const directory = poolDir(root)
  const inspect = key && inspectOwner(root,key)
  let link, route
  try {
    await available(end,async ms=>{
      link = await lease(directory,{action:'lock',hash,generation},ms,signal)
      const pin = link.reply.route
      check(pin?.hash === hash && pin.base === root && pin.directory === directory &&
        pin.generation === generation && validHash(pin.build), 'invalid-coordinator')
      route = {...pin,deadline:end}
      if (!inspect) return
      // An attached session needs this same lock to finish and detach.
      // Release it only between passive probes. Keep the successful probe
      // and the single dispatch under one uninterrupted lease.
      const busy = await withRoute(route,inspect)
      if (busy) link.close()
      return busy
    },signal)
    return await withRoute(route,work)
  } finally { link?.close() }
}

// Resolve only local identifiers. Never search a different home or borrow
// another worker just because its title, page, or layer IDs happen to match.
function operationHash(root, operation, parent = false) {
  if (!uuid(operation)) return
  for (const folder of parent ? ['operations'] : ['operations','promotions','revisions']) {
    const path = join(root,folder,operation,'plan.json')
    if (!existsSync(path)) continue
    const {plan,digest:expected} = read(path)
    check(plan?.operation === operation && digest(JSON.stringify(plan)) === expected,'plan-changed')
    if (folder !== 'operations') return operationHash(root,plan.parentOperation,true)
    if (plan.documentHash) check(validHash(plan.documentHash),'document-mismatch')
    return plan.documentHash
  }
}

function selector(args, live, root, job) {
  const [verb] = args
  const option = key => {
    const index = args.indexOf('--' + key)
    return index < 0 ? args.find(s=>s.startsWith('--'+key+'='))?.slice(key.length+3) : args[index+1]
  }
  const key = job.target?.fileKey ?? job.backgroundKey ?? option('background-key')
  const session = option('session'), resident = option('resident')
  let hash
  if (key) {
    backgroundBinding(key)
    hash = digest(key)
  }
  const operation = option('operation') ?? option('from') ?? option('apply') ?? option('verify')
  const expected = operationHash(root,operation)
  if (expected) {
    check(!hash || hash === expected,'document-mismatch')
    hash = expected
  }
  if (session || resident) {
    const item = live?.entries.find(e=>session ? e.session === session : e.resident === resident)
    if (item) {
      check(!hash || hash === item.hash,'document-mismatch')
      hash = item.hash
    }
  } else if (!hash && (verb === 'resident' && args[1] === 'status' || verb === 'end-reads')) {
    const rows = live?.entries.filter(e=>e.role === (verb === 'resident' ? 'author':'reader')) ?? []
    check(rows.length <= 1,'document-target-required')
    hash = rows[0]?.hash
  }
  return {hash,key, launch:key && !session && !resident && !job.code && !['health','probe'].includes(verb) &&
    (verb !== 'resident' || args.includes('--document'))}
}

// A warm owner may be finishing another attachment or renewing an idle
// poll. Wait on status only. Never borrow a session or consult AX here.
export async function revalidateRoute(root,key) {
  const route = currentRoute()
  if (!route) return
  check(route.base === root && digest(key) === route.hash,'document-mismatch')
  const live = await lookup(root,Math.min(remaining(route.deadline),5000))
  check(live?.generation === route.generation,'stale-coordinator')
  ready(root)
  return live.entries.find(entry=>entry.hash === route.hash)
}

function inspectOwner(root,key) {
  let owner
  return async () => {
    const entry = await revalidateRoute(root,key)
    if (!entry) return
    const id = entry.resident ?? entry.session
    check(!owner || owner === id,'resident-mismatch')
    owner = id
    const author = entry.role === 'author'
    const status = await reuse(paths(root).socket + (author ? '.r' : ''),
      author ? {action:'status'} : {action:'session-status',session:id},
      {timeout:Math.max(1,remaining(currentRoute().deadline))})
      .catch(error=>{
        if (error.message === 'reader-busy') return {busy:true}
        throw error
      })
    if (!status || status.busy) return author ? 'author-busy' : 'reader-busy'
    check((author ? status.resident : status.session) === id,'resident-mismatch')
    if (status.attached) return 'resident-attached'
    if (['renewing','reconnecting'].includes(status.state)) return 'session-reconnecting'
    if (status.state !== 'connected') return author ? 'author-busy' : 'reader-busy'
  }
}

export async function routeCommand(args, work) {
  const [verb] = args
  if (process.platform !== 'darwin' || !(['read','pair','health','probe','end-reads','resident',
    'explore','review','reconcile','revise','promote','apply','approve','end-author'].includes(verb) ||
    sessionControl(verb)) || !existsSync(join(home(),'bridge','manifest.json'))) return work()
  const p = paths(home())
  if (p.binding) return work()
  // A config file or a one-time pairing code on stdin must be read once.
  const job = ['read','pair','health','probe','end-reads'].includes(verb) || sessionControl(verb) ? parse(args) : undefined
  if (job?.target && !job.session && !job.code && (job.backgroundKey || job.target.fileKey)) {
    job.target.title = desktopTitle(job.target.title, job.backgroundKey ?? job.target.fileKey)
  }
  const dispatch = () => work(job)
  const end = deadline()
  let live = await lookup(p.base)
  const {hash,key,launch} = selector(args,live,p.base,job ?? {})
  if (!hash) {
    // An unkeyed, interactive pairing still needs the legacy entry. Wait
    // for an empty host to drain, never displace an active registration.
    if (live && !live.entries.length && (verb === 'pair' || verb === 'resident' && args[1] === 'start' ||
        verb === 'explore' && !args.some(s=>s === '--index' || s.startsWith('--index=')))) {
      for (let i=0; i<50 && existsSync(join(poolDir(p.base),'control')); i++) await delay(40)
    }
    return dispatch()
  }
  if (!live && launch) {
    desktop.registration?.(p.base,true)
    // A pre-upgrade exclusive resident may still own the manifest.
    // Don't stop it or attempt a fresh launch on each poll.
    await available(end,async ms=>{
      live = await lookup(p.base,Math.min(ms,5000))
      if (live) return
      try { ready(p.base) }
      catch (error) {
        if (error.message === 'bridge-not-idle') return 'route-owner-busy'
        throw error
      }
      // A cold index read on another Space shouldn't even need a host
      // until the editor is identifiable. Each passive probe starts with
      // discovery, so a matching owner can satisfy the request meanwhile.
      if (verb === 'read' && job.target.fileKey) {
        const signal = AbortSignal.timeout(ms)
        const probe = await desktop.health({title:job.target.title,backgroundKey:key,signal})
        if (probe.reason === 'editor-off-space') return probe.reason
        if (!remaining(end) || signal.aborted) return 'pairing-deferred'
        live = await lookup(p.base,Math.min(remaining(end),5000))
      }
    })
    live ??= await startHost(p.base)
  }
  if (!live) return dispatch()
  return locked(p.base,hash,live.generation,dispatch,undefined,end,launch && key)
}

// The private socket accepts HTTP only from this installation's coordinator.
// The actual session handler still checks every ticket, including /task.
export function documentListener({role,key,session,resident,signal,onFailure,driver,title}) {
  const route = currentRoute()
  if (!route) return
  check(key && route.hash === digest(key),'document-mismatch')
  return async handler => {
    const {directory,hash,build,generation,base} = route
    const end = route.deadline ?? deadline()
    if (driver?.health) {
      const health = await waitForPairing(driver,{title,backgroundKey:key,signal})
      check(canAttemptPairing(health),health.reason || 'editor-not-ready')
    }
    const link = await lease(directory,{action:'register',hash,build,generation,role,session,resident,
      writerIdentity:role === 'author'},remaining(end),signal)
    let server, configuration, closing = false
    link.closed.then(()=>{if (!closing) onFailure(Error('coordinator-disconnected'))})
    const {id,identity,origin} = link.reply
    async function close() {
      closing = true
      link.close()
      if (server) {
        server.closeAllConnections()
        await new Promise(resolve=>server.close(resolve))
      }
    }
    try {
      check(validId(id) && validHash(identity) && /^http:\/\/localhost:\d+$/.test(origin),'invalid-coordinator')
      signal?.throwIfAborted()
      server = createServer({requestTimeout:30000,headersTimeout:5000},(req,res)=>{
        if (req.url !== '/pair') {
          Promise.resolve().then(()=>handler(req,res)).catch(error=>{
            res.destroy()
            onFailure(error)
          })
          return
        }
        req.resume()
        if (!configuration || closing || req.method !== 'POST') return res.writeHead(403).end()
        const value = configuration
        configuration = undefined
        res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value))
      })
      server.listen(join(directory,id))
      await once(server,'listening')
      return {
        url:origin + '/' + id, close,
        async park() {
          check((await link.exchange('park',end)).parked,'unexpected-launch')
          return async () => {
            const result = await link.exchange('resume',end)
            check(result.id === id && result.identity === identity && result.origin === origin,'invalid-coordinator')
            withRoute(route,()=>ready(base))
          }
        },
        released:()=>link.send({action:'released'}),
        session:session=>link.send({action:'session',session}),
        arm(value) {
          const assertCurrent = () => {
            check(!closing && !link.socket.destroyed,'coordinator-disconnected')
            withRoute(route,()=>ready(base))
          }
          assertCurrent()
          configuration = {role,identity,route:id,...value}
          const reset = () => {configuration = undefined}
          reset.assertCurrent = assertCurrent
          return {reset,assertCurrent,run:fn=>{assertCurrent(); return withRoute(route,fn)}}
        }
      }
    } catch (error) { await close(); throw error }
  }
}
