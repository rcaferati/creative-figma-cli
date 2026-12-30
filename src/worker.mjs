import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as desktop from '../desktop/mac.mjs'
import { home, withRoute } from './local.mjs'
import { start } from './session.mjs'
import { reason } from './socket.mjs'

const controller = new AbortController()
const cancel = () => controller.abort()
process.once('SIGTERM', cancel)
process.once('SIGINT', cancel)
process.once('disconnect', cancel)

process.once('message', packet => withRoute(packet.route, () => run(packet.route ? packet.job : packet)))
async function run(job) {
  let reply
  try {
    const root = home()
    const onError = error => {
      try {
        const info = { error: reason(error), at: new Date().toISOString() }
        writeFileSync(join(root, 'reader-' + Date.now() + '.json'), JSON.stringify(info), { mode: 0o600, flag: 'wx' })
      } catch { /* the worker has no remaining client */ }
    }
    reply = { result: await start(job, { root, driver: desktop, signal: controller.signal, onError,
      autoReader:job.action === 'read' && !!job.target?.fileKey }) }
  } catch (error) {
    reply = { error: reason(error), navigation:error.navigation }
  }
  if (!process.connected) return cancel()
  process.send(reply, error => {
    if (error) cancel()
    process.off('disconnect', cancel)
    if (process.connected) process.disconnect()
  })
}
