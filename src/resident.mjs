import { progress } from './availability.mjs'
import { browserHome } from './browser-home.mjs'
import { browserRequest } from './browser-client.mjs'
import { fork } from 'node:child_process'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { backgroundBinding, check } from './commands.mjs'
import { codeFromEditor } from './explore.mjs'
import { currentRoute, home, paths } from './local.mjs'
import { uuid } from './plan.mjs'
import { reuse } from './socket.mjs'

function request([action, ...args]) {
  const flags = {
    start: ['from', 'background-key', 'document'], status: ['background-key'], attach: ['resident', 'from'], stop: ['resident'],
    hold: ['resident'], release: ['resident']
  }
  check(Object.hasOwn(flags, action), 'invalid-resident-command')
  const { values, tokens } = parseArgs({ args, tokens: true, allowPositionals: false,
    options: Object.fromEntries(flags[action].map(name => [name, { type:name === 'document' ? 'boolean' : 'string' }])) })
  check(tokens.every(t => t.kind === 'option') && Object.keys(values).length === tokens.length, 'unexpected-options')
  const { from, resident } = values
  if (action === 'status') {
    const {backgroundKey} = backgroundBinding(values['background-key'])
    if (backgroundKey) check(currentRoute(), 'resident-unavailable')
    return {action}
  }
  if (action !== 'start') check(uuid(resident), 'invalid-resident')
  if (['stop','hold','release'].includes(action)) return { action, resident }
  check(uuid(from), 'invalid-operation')
  if (action === 'attach') return { action, resident, from }
  return { action, from, ...(values.document && {document:true}), ...backgroundBinding(values['background-key']) }
}

// Only start can fork. Keep the target and the optional one-time challenge
// off the owner's command line. The CLI owns stdin until the handoff.
export function start(job) {
  const child = fork(new URL('./resident-worker.mjs', import.meta.url), [], {
    // Windows retains a directory handle for a detached process's cwd.
    // Keep the caller's workspace removable while a refused worker exits.
    cwd: process.platform === 'win32' ? dirname(process.execPath) : undefined,
    execArgv: [], windowsHide: true, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  })
  const controller = new AbortController()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  return new Promise((resolve, reject) => {
    let done = false, prompted = false, receipt
    const cancel = () => finish(new Error('operation-cancelled'))
    const lost = () => finish(new Error('worker-disconnected'))
    const timer = setTimeout(() => finish(new Error('worker-timeout')), 330000)
    function finish(error) {
      if (done) return
      done = true
      clearTimeout(timer)
      for (const signal of signals) process.off(signal, cancel)
      controller.abort()
      if (error && child.connected) child.disconnect()
      child.unref()
      if (error) reject(error)
      else resolve(receipt)
    }
    function send(message) {
      if (done) return
      if (!child.connected) return lost()
      child.send(message, error => { if (error) lost() })
    }
    async function receive(message) {
      if (progress(message)) return
      if (done) return
      if (message?.error) throw Object.assign(new Error(message.error),{navigation:message.navigation})
      if (message?.prompt === true) {
        check(!job.backgroundKey && !prompted && !receipt, 'unexpected-worker-message')
        prompted = true
        const code = await codeFromEditor('author', controller.signal)
        check(/^\d{8}$/.test(code), 'pairing-failed')
        return send({ code })
      }
      if (message?.ready) {
        const info = message.ready
        check(!receipt && uuid(info.resident) && info.from === job.from && info.attached === false &&
          info.session === undefined && info.desktopReleased === true && info.writeAuthority === false,
        'invalid-resident-receipt')
        receipt = info
        return send({ accept: info.resident })
      }
      check(receipt && message?.started === receipt.resident, 'unexpected-worker-message')
      finish()
    }
    for (const signal of signals) process.once(signal, cancel)
    child.once('disconnect', lost)
    child.once('error', lost)
    child.on('message', message => receive(message).catch(finish))
    send(currentRoute() ? { route:currentRoute(), job } : job)
  })
}

export async function residentCommand(args) {
  const job = request(args)
  if (job.action === 'start' && browserHome(home())) {
    check(!job.backgroundKey, 'unexpected-options')
    return browserRequest(home(), { action:job.document ? 'document' : 'resident', from:job.from })
  }
  if (job.action === 'start') {
    if (job.document) {
      check(job.backgroundKey, 'pairing-required')
      delete job.document
      job.managed = true
    }
    return start(job)
  }
  let socket
  try { socket = paths(home()).socket + '.r' } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  // Missing, busy and interrupted owners are terminal for this request.
  // Do not launch another plugin or replay a lost attach/stop response.
  const reply = socket && await reuse(socket, job, { timeout: 45000 })
  check(reply, 'resident-unavailable')
  return reply
}
