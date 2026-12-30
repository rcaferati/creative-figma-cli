import { join } from 'node:path'
import { check } from './commands.mjs'
import { digest, privateDir } from './local.mjs'

export const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const validId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
export function poolDir(base, create = false) {
  const parent = process.platform === 'darwin' ? '/private/tmp' : '/tmp'
  const dir = join(parent,'cf-' + process.getuid() + '-' + digest(base).slice(0,24))
  check(privateDir(dir, create) === dir,'unsafe-private-directory')
  return dir
}

export function packets(socket, receive, lost) {
  let pending = ''
  socket.setEncoding('utf8')
  socket.on('error', () => socket.destroy())
  socket.once('close', lost)
  socket.on('data', chunk => {
    try {
      pending += chunk
      check(pending.length <= 16384,'invalid-pool-message')
      for (let i; (i = pending.indexOf('\n')) >= 0;) {
        const message = JSON.parse(pending.slice(0,i))
        pending = pending.slice(i+1)
        receive(message)
      }
    } catch { socket.destroy() }
  })
  return message => socket.write(JSON.stringify(message)+'\n')
}
