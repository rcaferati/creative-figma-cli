import { createServer } from 'node:http'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { check } from './commands.mjs'
import { idleChannel } from './continuity.mjs'
import { port, stage } from './local.mjs'
import { nativeReadLimit } from './task-budget.mjs'
import { fontFields, maxFontWait } from './font-diagnostics.mjs'

const secret = () => randomBytes(32).toString('hex')
const signals = ['matching', 'unavailable', 'unverified', 'mismatch']

// One listener is also the exclusive lock on the development registration.
// The body of a message is read only after the per-launch ticket checks out.
export async function listen(handler, number = port, maxConnections = 12) {
  // Browser sessions exchange the same fixed envelopes entirely in memory.
  if (typeof number === 'function') return number(handler)
  const server = createServer({ requestTimeout: 30000, headersTimeout: 5000 }, handler)
  server.maxConnections = maxConnections
  server.listen(number, '127.0.0.1')
  try { await once(server, 'listening') } catch (e) {
    if (e.code === 'EADDRINUSE') throw new Error('bridge-busy')
    throw e
  }
  return {
    url: 'http://localhost:' + server.address().port,
    close: () => new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    })
  }
}

async function body(req) {
  const max = req.url === '/result' ? 32 * 1024 * 1024 : req.url === '/blocked' ? 16384 : 1024
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    check(size <= max, 'payload-too-large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function receiver({ paths, job, number, onFailure, maxReads = 4 }) {
  const ticket = secret()
  const proof = secret()
  const pair = job.action === 'pair'
  const code = pair ? String(randomInt(100000000)).padStart(8, '0') : undefined
  let phase = 'idle'
  let reset = () => {}
  let desktopKey, pluginKey, poll, inflight, binding
  let channel
  const stopped = Promise.withResolvers()
  const failed = Promise.withResolvers()
  failed.promise.catch(() => {})
  let waiting = Promise.withResolvers()
  function fail(error) {
    if (phase === 'failed' || phase === 'closed') return
    channel?.close()
    phase = 'failed'
    failed.reject(error)
    onFailure(error)
  }
  async function wait(promise, ms) {
    let timer
    try {
      return await Promise.race([promise, failed.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('bridge-timeout')), ms)
      })])
    } finally { clearTimeout(timer) }
  }

  const server = await listen(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Creative-Figma')
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    if (req.method !== 'POST' || req.headers['x-creative-figma'] !== ticket ||
        !['/claim', '/next', '/result', '/stopped', '/blocked'].includes(req.url)) {
      return res.writeHead(403).end()
    }
    function reply(data = {}) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ proof, ...data }))
    }
    try {
      const data = await body(req)
      if (req.url === '/claim' && phase === 'armed') {
        pluginKey = data.pluginKey
        check(data.context === true && signals.includes(pluginKey), 'plugin-context-mismatch')
        check(pluginKey !== 'mismatch' && desktopKey !== 'mismatch', 'document-mismatch')
        check(job.target.fileKey ? pluginKey !== 'unverified' : pluginKey !== 'matching', 'invalid-key-signal')
        binding = pair ? 'pending' : pluginKey === 'matching' ? 'plugin-key' :
          desktopKey === 'matching' ? 'desktop-key' : 'unverified'
        check(binding !== 'unverified' || job.action === 'probe', 'pairing-required')
        phase = 'claimed'
        return reply({ accepted: true, code })
      }
      if (req.url === '/next' && channel && phase === 'attached') {
        channel.accept(res, data, reply)
        return
      }
      if (req.url === '/next' && phase === 'claimed') {
        phase = 'waiting'
        poll = reply
        res.on('close', () => {
          if (!res.writableEnded && phase !== 'closed') fail(new Error('bridge-disconnected'))
        })
        waiting.resolve()
        return
      }
      if (req.url === '/result' && phase === 'reading' && data.id === inflight.id) {
        if (channel) {
          channel.complete()
          phase = 'attached'
          reply()
        } else if (job.persistent && binding === 'paired-instance') {
          channel = idleChannel(fail, wait)
          phase = 'attached'
          reply({ continuation: channel.token })
        } else {
          phase = 'claimed'
          reply()
        }
        return inflight.resolve(data.result)
      }
      if (req.url === '/stopped' && phase === 'stopping') {
        phase = 'stopped'
        reply()
        return stopped.resolve()
      }
      if (paths.binding && req.url === '/blocked' && phase === 'reading' && data?.reason === 'browser-font-unavailable') {
        throw Object.assign(Error(data.reason), fontFields(data))
      }
      throw new Error(req.url === '/blocked' ? 'plugin-read-refused' : 'unexpected-bridge-message')
    } catch (error) {
      if (!res.headersSent) res.writeHead(409).end()
      fail(error)
    }
  }, number)

  return {
    park:server.park,
    released() { server.released?.() },
    arm(signal) {
      check(phase === 'idle' && signals.includes(signal) && signal !== 'mismatch', 'unsafe-desktop-signal')
      check(job.target.fileKey && !pair ? signal !== 'unverified' : signal !== 'matching', 'invalid-desktop-signal')
      desktopKey = signal
      reset = server.arm ? server.arm({ticket,proof,title:job.target.title,fileKey:job.target.fileKey,
        desktopKey,persistent:!!job.persistent,maxReads}).reset : stage(paths, { url: server.url, proof, ticket, target: job.target, desktopKey,
        command: pair ? 'pair' : 'read', probe: job.action === 'probe',
        ...(job.persistent ? { persistent: true, maxReads } : {}) })
      phase = 'armed'
      if (reset.assertCurrent) return () => {
        check(phase === 'armed', 'background-plugin-unconfirmed')
        reset.assertCurrent()
      }
    },
    async claim(timeout = 12000) {
      await wait(waiting.promise, timeout)
      return { desktopKey, pluginKey, binding }
    },
    settleRenewal(signal) { return channel.settleRenewal(signal) },
    status() { return channel.status() },
    reconnect() { return channel.reconnect() },
    async read(request, supplied, until = Infinity) {
      if (channel) await channel.ready(5000)
      check(Date.now() < until, 'reader-expired')
      check(phase === (channel ? 'attached' : 'waiting') && job.action !== 'probe', 'reader-unavailable')
      if (binding === 'pending') {
        check(supplied === code, 'pairing-failed')
        binding = 'paired-instance'
      } else check(supplied === undefined, 'unexpected-code')
      waiting = Promise.withResolvers()
      inflight = { ...Promise.withResolvers(), id: randomUUID() }
      phase = 'reading'
      const task = { id: inflight.id, request }
      if (channel) channel.send(task)
      else poll(task)
      const native = ['layers', 'sources', 'render'].includes(request.kind)
      const result = await wait(inflight.promise, native ? nativeReadLimit + (paths.binding ? maxFontWait : 0) : 30000)
      if (channel) await channel.ready(5000)
      else await wait(waiting.promise, 5000)
      return { result, binding, id: inflight.id }
    },
    fail,
    async close(releaseDesktop) {
      try {
        if (phase === 'attached') await channel.ready(2000)
        if (phase === 'waiting' || phase === 'attached') {
          phase = 'stopping'
          if (channel) channel.send({ stop: true })
          else poll({ stop: true })
          await wait(stopped.promise, 2000)
        }
      } finally {
        channel?.close()
        phase = 'closed'
        // Rewriting an active development plugin can make Desktop unload it.
        try { await releaseDesktop?.() }
        finally { try { reset() } finally { await server.close() } }
      }
    }
  }
}
