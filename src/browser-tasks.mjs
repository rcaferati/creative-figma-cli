import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { check, validate } from './commands.mjs'
import { start, captureBaseline } from './session.mjs'
import { startAuthor } from './author.mjs'
import { previewPromotion } from './promote.mjs'
import { uuid } from './plan.mjs'
import { runReadyWrite } from './ready-write.mjs'
import { recheck, reconcileOperation } from './recovery.mjs'
import { reason } from './socket.mjs'
import { fontFields } from './font-diagnostics.mjs'
import { browserRuntime } from './browser-runtime.mjs'
import { browserHome, checkBinding } from './browser-home.mjs'

function fields(job, allowed) {
  check(Object.keys(job).every(k => ['action', 'binding', 'workspace', 'build', ...allowed].includes(k)), 'unexpected-options')
}

function failure(error) {
  return { failure: reason(error), ...fontFields(error), ...(error.operationFailure && { operationFailure: error.operationFailure }) }
}

// The pipe owner builds all code from the installed package. The only
// executable input is an approved recipe file, reopened by runReadyWrite.
// Neither a profile, a reader handle nor an idle author conveys a grant.
export function ownerTasks(root, editor, noteWrite) {
  let active, held = false, pending
  const busy = () => held || !!pending || !!active?.runtime.active()
  const binding = browserHome(root).binding

  function preflight(message, runtime) {
    fields(message, ['operation', 'recipe'])
    const { operation, recipe } = message
    check(uuid(operation) && (recipe === undefined ||
      (typeof recipe === 'string' && isAbsolute(recipe))), 'invalid-operation')
    const ready = Promise.withResolvers()
    const answer = Promise.withResolvers()
    const challenge = randomUUID()
    const task = { challenge, operation, answer }
    pending = task
    task.result = runReadyWrite(root, { operation, recipe }, runtime, async (receipt, signal) => {
      await editor.verify(receipt.target, true)
      signal.throwIfAborted()
      task.waiting = true
      ready.resolve({ challenge, receipt })
      return answer.promise
    }).catch(failure).then(result => {
      pending = undefined
      ready.resolve(result)
      return result
    })
    return ready.promise
  }

  async function handle(message) {
    checkBinding(message.binding, binding)
    const { action, operation, from } = message
    if (action === 'decide' || action === 'decline') {
      fields(message, action === 'decide' ? ['operation', 'challenge', 'grant'] : ['operation', 'challenge'])
      const task = pending
      check(task?.waiting && task.challenge === message.challenge && task.operation === operation, 'preflight-required')
      task.waiting = false
      if (action === 'decide') task.answer.resolve(message.grant)
      else task.answer.reject(new Error('approval-declined'))
      return task.result
    }
    check(!busy(), 'browser-busy')
    held = true
    const lifetime = new AbortController()
    const runtime = browserRuntime(root, editor, binding, lifetime, noteWrite)
    active = { lifetime, runtime }
    try {
      switch (action) {
        case 'reader': {
          fields(message, ['job'])
          const job = validate(message.job)
          check(['read', 'probe', 'pair'].includes(job.action) && !job.backgroundKey && !job.session && !job.code,
            'read-only-session')
          return await start(job, { root, ...runtime })
        }
        case 'capture':
          fields(message, ['title', 'node', 'sources'])
          return await captureBaseline(message.title, message.node, { root, ...runtime }, message.sources)
        case 'document':
        case 'author':
        case 'resident':
          fields(message, ['from'])
          check(uuid(from), 'invalid-operation')
          return await startAuthor(root, from, { ...runtime, resident:action !== 'author', managed:action === 'document' })
        case 'destination': {
          fields(message, ['input'])
          const { from, baseline, frame, destination, 'new-page': newPage } = message.input
          return await previewPromotion(root, { from, baseline, frame, destination, newPage }, runtime)
        }
        case 'review':
        case 'verify':
        case 'reconcile':
          fields(message, ['operation'])
          check(uuid(operation), 'invalid-operation')
          return action === 'reconcile' ? await reconcileOperation(root, operation, runtime) :
            await recheck(root, operation, runtime, action === 'verify' ? 'revise' : 'explore')
        case 'preflight':
          return await preflight(message, runtime)
        default:
          throw Error('invalid-browser-command')
      }
    } catch (error) { return failure(error) } finally { held = false }
  }
  return { handle, busy, cancel() { active?.lifetime.abort(new Error('browser-disconnected')) } }
}
