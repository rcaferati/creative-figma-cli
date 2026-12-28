import { Worker } from 'node:worker_threads'
import { drawingProgram,maxProgram } from './print-program.mjs'

const messageBytes = 4 * 1024 * 1024
const limits = new Set(['invalid-recipe-syntax', 'invalid-draft-frames', 'recipe-runtime-failed',
  'recipe-runtime-timeout', 'recipe-runtime-stalled', 'recipe-runtime-limit'])

// One disposable guest per operation. The application only exchanges JSON
// with it. No ticket, host object, approval or document reference is shared.
export async function createRuntime(source, options = {}, sourceIds = [], derive = false) {
  if (typeof source !== 'string' || !source.length || Buffer.byteLength(source)>maxProgram ||
      (Buffer.byteLength(source)>1024*1024&&!drawingProgram(source))) {
    throw Error('invalid-recipe-size')
  }
  let input
  try { input = JSON.stringify([options, sourceIds, derive]) } catch { throw Error('invalid-recipe-options') }
  if (Buffer.byteLength(input) > 128 * 1024) throw Error('invalid-recipe-options')
  const counter = new Int32Array(new SharedArrayBuffer(4))
  let worker
  try {
    worker = new Worker(new URL('./recipe-worker.mjs', import.meta.url), {
      workerData: { source, input, counter, messageBytes }, env: {}, execArgv: [],
      stdout:true, stderr:true,
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 }
    })
  } catch { throw Error('recipe-runtime-failed') }
  let ended, pending, timer, turns = 0, traffic = 0
  function stop(code) {
    if (ended) return
    ended = code
    clearTimeout(timer)
    pending?.reject(Error(code))
    pending = undefined
    Atomics.store(counter, 0, -1)
    Atomics.notify(counter, 0)
    void worker.terminate()
  }
  function wait(timeout) {
    pending = Promise.withResolvers()
    timer = setTimeout(() => stop('recipe-runtime-timeout'), timeout)
    return pending.promise
  }
  function withinBudget(text) {
    const bytes = Buffer.byteLength(text)
    traffic += bytes
    return bytes <= messageBytes && traffic <= 64 * 1024 * 1024
  }
  const ready = wait(10000)
  worker.on('error', () => stop('recipe-runtime-failed'))
  worker.on('exit', () => stop('recipe-runtime-failed'))
  worker.on('message', ({ error, compiled, ops, frames }) => {
    if (ended) return
    if (limits.has(error)) return stop(error)
    if (!pending) return stop('recipe-runtime-failed')
    let result
    if (!turns) {
      if (!compiled) return stop('recipe-runtime-failed')
    } else if (typeof ops === 'string') {
      if (!withinBudget(ops)) return stop('recipe-runtime-limit')
      try { result = { ops: JSON.parse(ops) } } catch { return stop('recipe-runtime-failed') }
      if (!Array.isArray(result.ops) || !result.ops.length || result.ops.length > 256) {
        return stop('recipe-runtime-limit')
      }
    } else if (Array.isArray(frames)) {
      result = { frames }
    } else return stop('recipe-runtime-failed')
    clearTimeout(timer)
    pending.resolve(result)
    pending = undefined
    if (frames) stop('recipe-runtime-closed')
  })
  await ready
  return {
    async turn(response) {
      if (ended) throw Error(ended)
      if (pending || (turns === 0 ? response !== null : !response || typeof response !== 'object')) {
        throw Error('invalid-recipe-turn')
      }
      let text
      try { text = JSON.stringify(response) } catch { throw Error('invalid-recipe-turn') }
      if (typeof text !== 'string') throw Error('invalid-recipe-turn')
      if (++turns > 4096 || !withinBudget(text)) {
        stop('recipe-runtime-limit')
        throw Error(ended)
      }
      const next = wait(5000)
      // Publish before waking the guest. Only the guest thread ever waits.
      worker.postMessage(text)
      Atomics.add(counter, 0, 1)
      Atomics.notify(counter, 0)
      return next
    },
    close() { stop('recipe-runtime-closed') }
  }
}
