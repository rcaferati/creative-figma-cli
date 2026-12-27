import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads'
import variant from '@jitl/quickjs-wasmfile-release-sync'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import { taskTimeout, phaseLimit } from './task-budget.mjs'
import { recipeFacade } from './recipe-facade.mjs'

const { source, input, counter, messageBytes } = workerData
let turn = 0, deadline, total, failed, resumed, activeMs = 120000
function stop(code) {
  failed ??= code
  throw Error(failed)
}

// A synchronous getter in the guest can wait for the real native value
// without blocking the CLI, the resident HTTP listener or Figma.
function receive(request) {
  if (failed) stop(failed)
  // Preserve the guest CPU limits. Waiting on Figma consumes the
  // enclosing wall clock only, including the initial native preflight.
  if (turn) activeMs -= performance.now() - resumed
  if (activeMs <= 0) stop('recipe-runtime-timeout')
  parentPort.postMessage(request)
  const until = turn ? total : performance.now() + taskTimeout
  while (Atomics.load(counter, 0) === turn) {
    if (Atomics.wait(counter, 0, turn, until - performance.now()) === 'timed-out') {
      stop('recipe-runtime-timeout')
    }
  }
  if (Atomics.load(counter, 0) !== ++turn) stop('recipe-runtime-failed')
  const { message } = receiveMessageOnPort(parentPort) ?? {}
  if (typeof message !== 'string') stop('recipe-runtime-failed')
  resumed = performance.now()
  if (turn === 1) total = resumed + phaseLimit
  deadline = Math.min(total, resumed + Math.min(activeMs, 2000))
  return message
}

function value(result, code = 'recipe-runtime-failed') {
  if (result.error) {
    result.error.dispose()
    stop(code)
  }
  return result.value
}

async function run() {
  // The WebAssembly realm has no Node globals, native module loader or
  // credentials. It receives one string-in/string-out function via the facade.
  const module = await newQuickJSWASMModuleFromVariant(variant)
  const guest = module.newContext()
  const runtime = guest.runtime
  runtime.setMemoryLimit(32 * 1024 * 1024)
  runtime.setMaxStackSize(512 * 1024)
  deadline = performance.now() + 2000
  runtime.setInterruptHandler(() => {
    if (performance.now() >= deadline) failed ??= 'recipe-runtime-timeout'
    return !!failed
  })
  const code = '(' + source + '\n)'
  const settings = { type:'global', strict:true }
  // Never call the recipe or evaluate its expression at preflight.
  value(guest.evalCode(code, 'draw.js', { ...settings, compileOnly:true }), 'invalid-recipe-syntax').dispose()
  if (receive({ compiled:true }) !== 'null') stop('recipe-runtime-failed')
  const exchange = guest.newFunction('exchange', data => {
    if (!data || guest.typeof(data) !== 'string') stop('recipe-runtime-failed')
    const ops = guest.getString(data)
    if (Buffer.byteLength(ops) > messageBytes) stop('recipe-runtime-limit')
    return guest.newString(receive({ ops }))
  })
  // Evaluate separately so the recipe has no lexical access to exchange.
  const facade = value(guest.evalCode('(async (send, draw, data) => JSON.stringify(await (' +
    recipeFacade.toString() + ')(send, draw, ...JSON.parse(data))))', 'facade.js', settings))
  const draw = value(guest.evalCode(code, 'draw.js', settings))
  const args = guest.newString(input)
  const promise = value(guest.callFunction(facade, guest.undefined, exchange, draw, args))
  let encoded
  for (;;) {
    if (failed || performance.now() >= deadline) stop('recipe-runtime-timeout')
    const state = guest.getPromiseState(promise)
    if (state.type === 'rejected') {
      state.error.dispose()
      stop('recipe-runtime-failed')
    }
    if (state.type === 'fulfilled') {
      if (guest.typeof(state.value) !== 'string') stop('invalid-draft-frames')
      encoded = guest.getString(state.value)
      state.value.dispose()
      break
    }
    if (!value(runtime.executePendingJobs(64))) stop('recipe-runtime-stalled')
  }
  if (encoded.length > 256) stop('invalid-draft-frames')
  const frames = JSON.parse(encoded)
  if (!Array.isArray(frames) || !frames.length || frames.length > 8 ||
      frames.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(frames).size !== frames.length) {
    stop('invalid-draft-frames')
  }
  for (const handle of [promise, args, draw, facade, exchange, guest]) handle.dispose()
  parentPort.postMessage({ frames })
}

// Never dump guest errors or source text to the host. Dispose the entire
// worker on every failure, including interruption or allocation failure.
run().catch(() => parentPort.postMessage({ error: failed ?? 'recipe-runtime-failed' }))
