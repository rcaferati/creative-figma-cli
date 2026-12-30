import { home, paths } from './local.mjs'
import { host } from './pool-host.mjs'
import { reason } from './socket.mjs'

try {
  const pool = await host(paths(home()).base)
  for (const event of ['SIGTERM','SIGINT']) process.once(event,pool.stop)
  if (process.connected) process.send({ready:true})
} catch (error) {
  if (process.connected) process.send({error:reason(error)})
} finally {
  if (process.connected) process.disconnect()
}
