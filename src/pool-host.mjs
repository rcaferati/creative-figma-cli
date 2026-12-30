// The coordinator owns the fixed Desktop registration. It cannot submit a
// task or issue a permit. Each worker remains the sole owner of its protocol.
import { createServer } from 'node:net'
import { request } from 'node:http'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { desktopEntry } from '../bridge/desktop.mjs'
import { check } from './commands.mjs'
import { digest, marker, ready, stageEntry, uuid } from './local.mjs'
import { listen } from './receiver.mjs'
import { poolDir, packets, validHash } from './pool-wire.mjs'

const token = (size = 32) => randomBytes(size).toString('hex')

export async function host(root, { number, idle = 1500 } = {}) {
  const channels = new Map(), locks = new Map(), clients = new Set(), launches = []
  const code = token(), identity = token(), generation = token()
  const directory = poolDir(root,true)
  const path = join(directory,'control')
  let reset, closing, timer, build
  const closed = Promise.withResolvers()
  function forward(req,res) {
    res.setHeader('Access-Control-Allow-Origin','*')
    res.setHeader('Access-Control-Allow-Headers','Content-Type, X-Creative-Figma')
    res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS')
    res.setHeader('Cache-Control','no-store')
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    const pairing = req.url === '/pair'
    const match = /^\/([0-9a-f]{32})(\/(?:task\/)?[a-z-]{1,32})$/.exec(req.url)
    const entry = pairing ? launches[0] : match && channels.get(match[1])
    const ticket = req.headers['x-creative-figma']
    if (req.method !== 'POST' || !entry?.active || !validHash(ticket) ||
        (pairing && (entry.claimed || ticket !== code)) || (!pairing && match[2] === '/pair'))
      return res.writeHead(403).end()
    // Never retry an interrupted exchange, including a failed bootstrap.
    if (pairing) entry.claimed = true
    const upstream = request({socketPath:join(directory,entry.id), agent:false,
      path:pairing ? '/pair' : match[2], method:'POST',
      headers:{'content-type':'application/json','x-creative-figma':ticket}}, response => {
      res.writeHead(response.statusCode,{'Content-Type':'application/json'})
      response.on('error',()=>res.destroy())
      response.pipe(res)
    })
    // A broken idle poll must reach fetch as a transport failure. Turning
    // it into an HTTP refusal would retire a healthy reconnecting plugin.
    upstream.on('error',error=>{
      if (res.headersSent || (!pairing && match[2] === '/next' && error.code === 'ECONNRESET')) res.destroy()
      else res.writeHead(502).end()
    })
    res.on('close',()=>upstream.destroy())
    req.on('error',()=>upstream.destroy())
    req.pipe(upstream)
  }

  // Keep space for a long poll and a simultaneous response per channel.
  const transport = await listen(forward,number,64)
  const control = createServer(socket => {
    clearTimeout(timer)
    clients.add(socket)
    let state
    socket.setTimeout(5000,()=>socket.destroy())
    const send = packets(socket, message => {
      if (state) {
        check(state.action === 'register','invalid-pool-command')
        if (message.action === 'resume') {
          check(!state.active && !state.claimed && !launches.includes(state),'unexpected-launch')
          launches.push(state)
          if (launches.length === 1) state.grant()
          return
        }
        check(state.active,'invalid-pool-command')
        if (message.action === 'park') {
          check(launches[0] === state && !state.claimed,'unexpected-launch')
          state.active = false
          remove(launches,state)
          send({parked:true})
          return
        }
        if (message.action === 'released') {
          check(launches[0] === state && state.claimed, 'unexpected-launch')
          remove(launches,state)
        } else {
          check(message.action === 'session' && (!message.session || uuid(message.session)), 'invalid-session')
          state.session = message.session
        }
        return
      }
      const {action,hash,role,resident,session} = message
      reset.assertCurrent()
      if (action === 'list') {
        const entries = [...channels.values()].map(({hash,role,session,resident})=>({hash,role,session,resident}))
        send({entries,generation})
        socket.end()
        return
      }
      check(validHash(hash) && message.generation === generation,'stale-coordinator')
      socket.setTimeout(0)
      const route = {base:root, directory, generation, hash, build, writerIdentity:true}
      if (action === 'lock') {
        const queue = locks.get(hash) ?? []
        check(queue.length < 32,'route-owner-busy')
        locks.set(hash,queue)
        state = {action,hash,grant:()=>send({route})}
        queue.push(state)
        if (queue.length === 1) state.grant()
        return
      }
      check(action === 'register' && message.build === build &&
        (role === 'author' ? uuid(resident) : role === 'reader' && uuid(session)), 'invalid-registration')
      // Older clients echo the coordinator build, even if their author
      // cannot check a file key. Require the worker's own capability.
      if (role === 'author' && message.writerIdentity !== true) {
        send({error:'resident-handoff-required'})
        socket.end()
        return
      }
      if (channels.size >= 24 || [...channels.values()].some(c=>c.hash === hash)) {
        send({error:'route-owner-busy'})
        socket.end()
        return
      }
      const id = token(16)
      state = {id,action,hash,role,resident,session,grant() {
        this.active = true
        send({id,origin:transport.url,identity})
      }}
      channels.set(id,state)
      launches.push(state)
      if (launches.length === 1) state.grant()
    }, () => {
      clients.delete(socket)
      if (state?.action === 'register') {
        channels.delete(state.id)
        remove(launches,state)
      } else if (state) {
        const queue = locks.get(state.hash)
        remove(queue,state)
        if (!queue.length) locks.delete(state.hash)
      }
      retire()
    })
  })
  function remove(queue,entry) {
    const i = queue.indexOf(entry)
    if (i < 0) return
    queue.splice(i,1)
    if (!i && !closing) queue[0]?.grant()
  }
  function retire() {
    if (!closing && !clients.size) {
      clearTimeout(timer)
      timer = setTimeout(stop,idle)
    }
  }
  async function stop() {
    if (closing) return closed.promise
    closing = true
    clearTimeout(timer)
    control.close()
    for (const client of clients) client.destroy()
    try { reset?.() } catch { /* never overwrite a changed registration */ }
    await transport.close()
    closed.resolve()
  }
  try {
    // Holding the manifest port prevents another host from clearing a live socket.
    const installation = ready(root)
    const old = lstatSync(path,{throwIfNoEntry:false})
    if (old) {
      check(old.isSocket() && old.uid === process.getuid(),'unsafe-reader-socket')
      unlinkSync(path)
    }
    const entry = desktopEntry(transport.url,code,identity)
    build = digest(marker + entry)
    reset = stageEntry(installation,entry)
    control.listen(path)
    await once(control,'listening')
    chmodSync(path,0o600)
    retire()
    return {closed:closed.promise,stop}
  } catch (error) { await stop(); throw error }
}
