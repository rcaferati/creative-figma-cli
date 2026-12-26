import { createConnection, createServer } from 'node:net'
import { connect, createServer as createSecureServer } from 'node:tls'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, lstatSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { check } from './commands.mjs'
import { fontFields } from './font-diagnostics.mjs'
import { privateDir, readPrivate, windowsPath, writePrivate } from './private-platform.mjs'

export function reason(error) {
  if (typeof error?.code === 'string') {
    if (error.code.startsWith('ERR_PARSE_ARGS')) return 'invalid-arguments'
    if (/^[a-z][a-z-]{1,63}$/.test(error.code)) return error.code
    if (error.code === 'EPERM' || error.code === 'EACCES') return 'local-permission-denied'
  }
  if (typeof error?.message === 'string' && /^[a-z][a-z-]{1,63}$/.test(error.message)) return error.message
  return 'local-operation-failed'
}

function receive(socket, max, timeout) {
  return new Promise((resolve, reject) => {
    let data = ''
    function rejectInput() {
      reject(new Error('invalid-reader-message'))
      socket.destroy()
    }
    socket.setTimeout(timeout, rejectInput)
    socket.setEncoding('utf8')
    socket.on('error', reject)
    socket.once('close', () => reject(new Error('reader-disconnected')))
    socket.on('data', part => {
      data += part
      if (Buffer.byteLength(data) > max) return rejectInput()
      if (data.includes('\n')) {
        socket.setTimeout(0)
        socket.pause()
        try { resolve(JSON.parse(data)) } catch { rejectInput() }
      }
    })
  })
}

const windows = process.platform === 'win32'
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const unsafe = 'unsafe-reader-socket'
const busy = 'worker-already-running'

// Windows accepts multiple spellings of the same file. Hashing a raw path
// could let a second pipe publish a new key over a live owner's credential.
function channelPath(path) {
  if (windows) path = windowsPath(path)
  const parent = privateDir(dirname(path))
  return windows ? join(parent, basename(path)) : path
}

// Pipe names are discoverable. Require mutual proof of a fresh random key
// before either side sends any job or result. Restrict TLS to a PSK-only
// suite so an ordinary server certificate can never replace that proof.
const identity = 'creative-figma'
const marker = Buffer.from('creative-figma pipe v1\n')
const tls = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'ECDHE-PSK-CHACHA20-POLY1305' }
function endpoint(path) {
  if (!windows) return path + '.p'
  const hash = createHash('sha256').update(path.toLowerCase()).digest('hex')
  return '\\\\.\\pipe\\creative-figma-' + hash
}

function secret(path) {
  const contents = readPrivate(path, unsafe, marker.length + 32)
  check(contents.length === marker.length + 32 && contents.subarray(0, marker.length).equals(marker), unsafe)
  return contents.subarray(marker.length)
}

function ownedSocket(entry) {
  check(entry.isSocket() && entry.uid === process.getuid() && !(entry.mode & 0o077), unsafe)
}

// An independent browser worker does not have the Desktop bridge lock.
// Never unlink an active listener. Only remove the same dead socket after
// a refused connection. Binding the new socket still has to be exclusive.
async function clearStale(path, old) {
  ownedSocket(old)
  const probe = createConnection(path)
  try {
    await once(probe, 'connect')
    throw new Error(busy)
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error
  } finally { probe.destroy() }
  const entry = stat(path)
  check(entry?.dev === old.dev && entry.ino === old.ino, busy)
  unlinkSync(path)
}

export async function openSocket(path, handle, max = 4096, options = {}) {
  path = channelPath(path)
  const secure = windows || options.authenticated
  const address = secure ? endpoint(path) : path
  const old = stat(path)
  if (secure && old) secret(path)
  if (!windows) {
    const entry = stat(address)
    if (entry) await clearStale(address, entry)
  }
  const serve = async socket => {
    let job
    try {
      job = await receive(socket, max, 2000)
      const result = await handle(job)
      socket.end(JSON.stringify({ result }) + '\n')
    } catch (error) {
      // Send only a pointer to the private record. The author client can
      // validate it without putting arbitrary exception fields on the wire.
      const incident = error.operationFailure
      const failedAt = incident && incident.operation === job?.operation && Date.parse(incident.at)
      if (!socket.destroyed) socket.end(JSON.stringify({
        error: reason(error), ...fontFields(incident ?? error),
        ...(Number.isFinite(failedAt) && { failedAt })
      }) + '\n')
    }
  }
  const key = secure && randomBytes(32)
  const server = secure ? createSecureServer({ ...tls, handshakeTimeout: 3000,
    pskCallback: (_, id) => id === identity ? key : null }, serve) : createServer(serve)
  server.maxConnections = 4
  server.listen({ path: address, exclusive: true })
  try { await once(server, 'listening') } catch (error) {
    if (error.code === 'EADDRINUSE' || (windows && error.code === 'EACCES' && old)) throw new Error(busy)
    throw error
  }
  try {
    if (!windows) chmodSync(address, 0o600)
    if (secure) {
      // Publish the key only after binding. A losing startup cannot revoke
      // a live worker's credentials or make its own key visible.
      const tmp = path + '.' + randomUUID()
      writePrivate(tmp, Buffer.concat([marker, key]))
      try { renameSync(tmp, path) } finally { rmSync(tmp, { force: true }) }
    }
  } catch (error) { server.close(); throw error }
  // Closing removes the credential immediately. Windows can retain the
  // named pipe until close completes, so a replacement can await release.
  let closing
  return () => {
    if (closing) return closing
    try {
      if (secure && stat(path) && secret(path).equals(key)) unlinkSync(path)
    } finally {
      closing = new Promise(resolve => server.close(() => resolve()))
    }
    return closing
  }
}

export async function reuse(path, job, limits) {
  path = channelPath(path)
  const entry = stat(path)
  if (!entry) return null
  const secure = windows || limits?.authenticated
  if (!secure) ownedSocket(entry)
  const psk = secure && secret(path)
  const socket = secure ? connect({ ...tls, path: endpoint(path), rejectUnauthorized: false,
    pskCallback: () => ({ identity, psk }) }) : createConnection(path)
  try {
    const deadline = setTimeout(() => socket.destroy(new Error(unsafe)), 4000)
    try { await once(socket, secure ? 'secureConnect' : 'connect') } catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return null
      if (secure) throw new Error(unsafe)
      throw error
    } finally { clearTimeout(deadline) }
    // Pairing also includes the two native context checks and, for the
    // persistent reader, a confirmed handoff before publishing its handle.
    const response = receive(socket, limits?.bytes ?? 16384,
      limits?.timeout ?? (job.code !== undefined ? 90000 : 42000))
    socket.write(JSON.stringify(job) + '\n')
    const reply = await response
    if (reply.error) {
      const error = Object.assign(new Error(reply.error), fontFields(reply))
      if (Number.isFinite(reply.failedAt)) error.failedAt = reply.failedAt
      throw error
    }
    check(reply.result && typeof reply.result === 'object', 'invalid-reader-response')
    return reply.result
  } catch (error) {
    // The listener can unlink between connect and write. Only a passive
    // status query can treat a confirmed missing Unix socket as absent.
    if (!secure && job.action === 'status' &&
        (['EPIPE','ECONNRESET'].includes(error.code) || error.message === 'reader-disconnected') &&
        !stat(path)) return null
    throw error
  } finally { socket.destroy() }
}
