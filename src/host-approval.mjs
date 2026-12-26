import { randomBytes } from 'node:crypto'
import { fstatSync, readSync } from 'node:fs'
import { Socket } from 'node:net'
import { check } from './commands.mjs'

// On POSIX the socket puts its descriptor in nonblocking mode. A byte or EOF
// may precede the first data event, even when ask() runs in the same turn.
function emptyPipe(fd) {
  try { readSync(fd, Buffer.alloc(1)) }
  catch (error) { return error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK' }
  return false
}

// Trusted hosts get a readiness event, then send one independent decision
// over a private, inherited pipe. A prewritten file cannot authorize startup.
export function approvalChannel(fd = 3, notify = receipt =>
  process.stderr.write(JSON.stringify({ approvalRequired: receipt }) + '\n')) {
  let input
  try {
    const stat = fstatSync(fd)
    // On Windows Node forces both Stats methods to false, even for a
    // named pipe. libuv still reports the CRT _S_IFIFO type in st_mode.
    const pipe = process.platform === 'win32'
      ? (stat.mode & 0o170000) === 0o010000
      : stat.isSocket() || stat.isFIFO()
    if (!pipe) throw Error()
    input = new Socket({ fd, readable: true, writable: false })
  } catch { throw Error('independent-approval-required') }
  const answer = Promise.withResolvers()
  answer.promise.catch(() => {})
  let accepting = false
  let bytes = 0
  const chunks = []
  function refuse() {
    answer.reject(new Error('independent-approval-required'))
    input.destroy()
  }
  input.on('error', refuse)
  input.on('data', chunk => {
    bytes += chunk.length
    if (!accepting || bytes >= 512) return refuse()
    chunks.push(chunk)
  })
  input.on('end', () => {
    if (!accepting || !bytes) return refuse()
    try { answer.resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))) }
    catch { refuse() }
  })
  return {
    async ask(receipt, signal) {
      signal.throwIfAborted()
      const windows = process.platform === 'win32'
      check(!accepting && !input.destroyed && !input.readableLength && (windows || emptyPipe(fd)),
        'independent-approval-required')
      // A synchronous empty-pipe probe can block on Windows. A grant queued
      // before this preflight cannot echo the fresh, one-use challenge.
      const challenge = windows ? randomBytes(16).toString('hex') : undefined
      accepting = true
      const cancel = () => { answer.reject(signal.reason); input.destroy() }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        notify(windows ? { ...receipt, challenge } : receipt)
        const grant = await answer.promise
        check(grant?.operation === receipt.operation && grant.approve === receipt.digest &&
          Object.keys(grant).length === (windows ? 3 : 2) && grant.challenge === challenge,
          'independent-approval-required')
        return { operation: grant.operation, approve: grant.approve }
      } finally { signal.removeEventListener('abort', cancel) }
    },
    close: refuse
  }
}
