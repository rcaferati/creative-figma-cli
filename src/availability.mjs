import { setTimeout as delay } from 'node:timers/promises'

// hrtime uses the same monotonic origin in the CLI and its local workers.
// Only the deadline crosses IPC. Never serialize a grant or an operation.
const now = () => Number(process.hrtime.bigint() / 1000000n)
export const deadline = (duration = 30000) => now() + duration
export const remaining = end => Math.max(0, Math.min(30000, end - now()))

export function waiting(reason, end) {
  const ms = remaining(end)
  if (!ms) return
  const event = {connection:'waiting',reason,deadline:new Date(Date.now()+ms).toISOString(),remainingMs:ms}
  if (process.stderr.isTTY) console.error(JSON.stringify(event))
  else if (process.connected && process.send) process.send({waiting:event},()=>{})
}

export function progress(message) {
  if (!message?.waiting) return false
  if (process.stderr.isTTY) console.error(JSON.stringify(message.waiting))
  return true
}

// Only passive status checks may be repeated. All callers provide the same
// per-invocation deadline, including time spent in the probe itself.
export async function available(end, inspect, signal) {
  let interval = 400, last
  for (;;) {
    signal?.throwIfAborted()
    if (!remaining(end)) throw Error(last ?? 'route-owner-busy')
    const reason = await inspect(remaining(end))
    signal?.throwIfAborted()
    if (!remaining(end)) throw Error(reason || last || 'route-owner-busy')
    if (!reason) return
    if (last !== reason) waiting(reason,end)
    last = reason
    await delay(Math.min(interval,remaining(end)),undefined,{signal})
    interval = Math.min(2500,interval*2)
  }
}
