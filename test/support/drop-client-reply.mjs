// Only preload in a single test CLI. Lose the response from the owner, leaving
// the real operation and all journal records intact. Never record the payload.
import { Socket } from 'node:net'
import { appendFileSync } from 'node:fs'

const id = process.env.TEST_LOST_OPERATION
const log = process.env.TEST_LOST_EVENTS
const write = Socket.prototype.write
let dropped = false
Socket.prototype.write = function (chunk, ...rest) {
  if (id && log && typeof chunk === 'string' && chunk.startsWith('{') && chunk.includes(id)) {
    let request
    try { request = JSON.parse(chunk) } catch {}
    if (request?.operation === id && ['preflight','decide','explore','promote','revise','reconcile'].includes(request.action)) {
      appendFileSync(log, request.action+'\n',{mode:0o600})
      if (!dropped && request.grant && ['decide','explore','promote','revise'].includes(request.action)) {
        const emit = this.emit
        this.emit = function (event,...args) {
          if (event !== 'data') return emit.call(this,event,...args)
          dropped = true
          appendFileSync(log,'reply-dropped\n')
          this.emit = emit
          this.destroy()
          return true
        }
      }
    }
  }
  return write.call(this,chunk,...rest)
}
