import { resolve, join } from 'node:path'
import { backgroundBinding, check } from './commands.mjs'
import { inspect } from './journal.mjs'
import { kinds } from './outcomes.mjs'
import { checkGrant, read, uuid } from './plan.mjs'
import { digest } from './local.mjs'
import { apply } from './explore.mjs'
import { applyRevision } from './revise.mjs'
import { applyPromotion } from './promote.mjs'
import { browserHome, checkBinding, readiness } from './browser-home.mjs'
import { browserRequest } from './browser-client.mjs'
import * as desktop from '../desktop/mac.mjs'
import { withDocument, recoverWrite } from './document.mjs'
import { sendAuthor } from './author.mjs'

// Single entry for policy decisions, the operator terminal and trusted hosts.
// Never expose a plugin ticket to a decision maker.
export async function runReadyWrite(root, { operation, recipe, session, backgroundKey }, runtime, ask) {
  check(uuid(operation) && typeof ask === 'function', 'independent-approval-required')
  const { action, status } = inspect(root, operation)
  check(status === 'prepared', 'operation-not-prepared')
  check(session === undefined || (uuid(session) && !backgroundKey && action !== 'explore'), 'unexpected-options')
  check(action === 'explore' ? !!recipe : recipe === undefined, 'unexpected-options')
  const path = join(root, kinds[action].folder, operation, 'plan.json')
  const ctx = read(path)
  const browser = browserHome(root)
  checkBinding(ctx.plan.binding, browser?.binding)
  if (browser) check(browser.binding && !backgroundKey, 'backend-target-mismatch')
  const expires = Date.parse(ctx.plan.expiresAt)
  const began = Date.now()
  function current() {
    runtime.signal?.throwIfAborted()
    checkBinding(ctx.plan.binding, browserHome(root)?.binding)
    const fresh = read(path)
    check(fresh.digest === ctx.digest && digest(JSON.stringify(fresh.plan)) === ctx.digest &&
      fresh.plan.operation === operation && fresh.plan.action === action, 'plan-changed')
    check(Date.now() < expires, 'approval-expired')
    check(inspect(root, operation).status === 'prepared', 'operation-not-prepared')
  }
  current()
  let prompted = false
  async function request(receipt, cancelled) {
    current()
    const { verifiedAt, desktopReleased, writeAuthority } = receipt
    checkBinding(receipt.binding, ctx.plan.binding)
    const verified = browser ? receipt.browserVerified === true && desktopReleased === undefined &&
      receipt.backend === 'browser' : desktopReleased === true
    check(!prompted && receipt.action === action && receipt.operation === operation &&
      receipt.digest === ctx.digest && verified && writeAuthority === false &&
      Date.parse(verifiedAt) >= began && Date.parse(verifiedAt) <= Date.now(), 'invalid-write-preflight')
    prompted = true
    const expiry = new AbortController()
    const timer = setTimeout(() => expiry.abort(new Error('approval-expired')), Math.max(1, expires - Date.now()))
    const signal = AbortSignal.any([expiry.signal, runtime.signal, cancelled].filter(Boolean))
    const stop = Promise.withResolvers()
    // A synchronous host can both abort and throw before race() attaches.
    stop.promise.catch(() => {})
    const abort = () => stop.reject(signal.reason)
    try {
      signal.throwIfAborted()
      signal.addEventListener('abort', abort, { once: true })
      const grant = await Promise.race([stop.promise, ask(Object.freeze({ operation, action,
        digest: ctx.digest, verifiedAt, ...readiness(ctx.plan.binding), writeAuthority,
        ...(browser && { target: ctx.plan.title, expiresAt: ctx.plan.expiresAt, effect: ctx.plan.effect,
          changes: action === 'explore' ? { page: ctx.plan.page, recipeHash: ctx.plan.recipeHash,
            options: ctx.plan.options, derive: !!ctx.plan.derive, sourceIds: ctx.plan.sources?.map(pin => pin.target) }
            : action === 'revise' ? { pageId: ctx.plan.pageId, edit: ctx.plan.edit }
              : { destination: ctx.plan.destination, picks: ctx.plan.picks },
          protected: 'Only the effects in the approved digest. Preserve all other artwork and the current view.',
          visibility: 'Visible to file collaborators.' }) }), signal)])
      signal.throwIfAborted()
      current()
      checkGrant({ ...ctx, paths: { base: root } }, grant, { session, backgroundKey })
      return grant
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }
  if (!session && !browser && (runtime.driver === desktop || runtime.launchResident)) {
    const target = { title:ctx.plan.title, from:ctx.plan.parentOperation ?? operation, backgroundKey, recipe }
    let submitted = false
    try {
      return await withDocument(root, target, runtime, async handle => {
        const proof = await sendAuthor(root, { session:handle, operation, action:'preflight' })
        const grant = await request(proof)
        submitted = true
        return sendAuthor(root, { action, session:handle, operation, grant, preflight:proof.preflight })
      })
    } catch (error) {
      if (!submitted) throw error
      return recoverWrite(root, operation, { ...runtime, backgroundKey }, error)
    }
  }
  if (session !== undefined) {
    if (browser) {
      const info = await browserRequest(root, { action: 'status', target: { title: ctx.plan.title, fileKey: ctx.plan.binding.fileKey } })
      check(info.ready && info.writeCapable, info.error ?? 'browser-capability-missing')
    }
    const proof = await sendAuthor(root, { session, operation, action: 'preflight' })
    const grant = await request(proof)
    return sendAuthor(root, { action, session, operation, grant, preflight: proof.preflight })
  }
  if (browser && !runtime.driver?.instance) {
    const { challenge, receipt } = await browserRequest(root, { action: 'preflight', operation,
      ...(recipe && { recipe: resolve(recipe) }) })
    check(uuid(challenge), 'invalid-write-preflight')
    let grant
    try { grant = await request(receipt) }
    catch (error) {
      await browserRequest(root, { action: 'decline', operation, challenge }).catch(() => {})
      throw error
    }
    return browserRequest(root, { action: 'decide', operation, challenge, grant }, 320000)
  }
  const transport = { driver: runtime.driver, codeFromEditor: runtime.codeFromEditor,
    signal: runtime.signal, number: runtime.number, ...backgroundBinding(backgroundKey) }
  if (action === 'explore') return apply(root, operation, recipe, request, transport)
  const execute = action === 'revise' ? applyRevision : applyPromotion
  return execute(root, operation, request, transport)
}
