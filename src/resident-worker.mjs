import { retryingObserver } from './session.mjs'
import { once } from 'node:events'
import * as desktop from '../desktop/mac.mjs'
import { startAuthor } from './author.mjs'
import { backgroundBinding, check } from './commands.mjs'
import { home, withRoute } from './local.mjs'
import { uuid } from './plan.mjs'
import { reason } from './socket.mjs'

const controller = new AbortController()
const { signal } = controller
const cancel = () => controller.abort()
process.once('SIGTERM', cancel)
process.once('SIGINT', cancel)
process.once('disconnect', cancel)

function send(message) {
  if (!process.connected) return cancel()
  process.send(message, error => { if (error) cancel() })
}

async function next(message) {
  signal.throwIfAborted()
  check(process.connected, 'worker-disconnected')
  const reply = once(process, 'message', { signal })
  if (message) send(message)
  const [answer] = await reply
  return answer
}

async function run(job) {
  check(job?.action === 'start' && uuid(job.from) &&
    Object.keys(job).every(k => ['action', 'from', 'backgroundKey', 'managed', 'capture', 'recipePath'].includes(k)), 'invalid-resident-command')
  const binding = backgroundBinding(job.backgroundKey)
  let prompted = false
  async function codeFromEditor() {
    check(!prompted && !job.backgroundKey, 'unexpected-pairing-request')
    prompted = true
    const answer = await next({ prompt: true })
    check(typeof answer?.code === 'string' && /^\d{8}$/.test(answer.code), 'pairing-failed')
    return answer.code
  }
  const info = await startAuthor(home(), job.from, {
    driver: retryingObserver(desktop), signal, codeFromEditor, ...binding, resident: true,
    managed: job.managed === true, capture:job.capture, recipePath:job.recipePath
  })
  // A successful pairing still belongs to the launching CLI until it has
  // acknowledged the exact resident. Loss of IPC before then retires it.
  const reply = await next({ ready: info })
  check(reply?.accept === info.resident && uuid(reply.accept), 'invalid-resident-receipt')
  signal.throwIfAborted()
  process.off('disconnect', cancel)
  send({ started: info.resident })
}

try {
  const packet = await next()
  await withRoute(packet?.route, () => run(packet?.route ? packet.job : packet))
} catch (error) {
  cancel()
  if (process.connected) send({ error: reason(error), navigation:error.navigation })
} finally {
  if (process.connected) process.disconnect()
}
