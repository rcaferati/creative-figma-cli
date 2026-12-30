import { readFileSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline'
import { backgroundBinding, check, sourceRequest } from './commands.mjs'
import { home } from './local.mjs'
import { desktopTitle } from './desktop-home.mjs'
import { browserHome } from './browser-home.mjs'
import { browserRequest } from './browser-client.mjs'
import { dispatch } from './one-shot.mjs'
import { loadPlan, preview, recipe, uuid, validateExplore } from './plan.mjs'
import { resolveRecipe } from './onboarding.mjs'
import { captureBaseline } from './session.mjs'
import { context } from './context.mjs'
import { focus } from './focus.mjs'
import { focusReceipt } from './focus-receipt.mjs'
import { browserDocument, prepareDocument, observeDocument, targetFor } from './document.mjs'
import { review } from './drafts.mjs'
import { recheck, reconcileOperation } from './recovery.mjs'
import { history, inspect, status } from './journal.mjs'
import { approvalChannel } from './host-approval.mjs'
import { writeAttempt } from './write-attempt.mjs'
import { previewRevision } from './revise.mjs'
import { previewPromotion, promotionStatus } from './promote.mjs'
import * as desktop from '../desktop/mac.mjs'

export { review }

export async function apply(root, operation, recipePath, grant, runtime) {
  const ctx = loadPlan(root, operation)
  const { source, sha256 } = recipe(recipePath)
  check(sha256 === ctx.plan.recipeHash, 'recipe-changed')
  return writeAttempt(ctx, grant, () => {
    check(recipe(recipePath).sha256 === sha256, 'recipe-changed')
    return loadPlan(root, operation)
  }, async (permission, startAppend) => {
    await dispatch(ctx, { ...runtime, grant: permission, source, startAppend })
    return review(root, operation, runtime)
  }, runtime)
}

export function codeFromEditor(role, signal) {
  process.stderr.write(JSON.stringify({ pairingRequired: role, expiresInMs: 60000 }) + '\n')
  return new Promise((resolve, reject) => {
    process.stdin.ref?.()
    const lines = createInterface({ input: process.stdin, terminal: false, signal })
    lines.once('line', text => {
      resolve(text.trim())
      lines.close()
    })
    lines.once('close', () => {
      process.stdin.pause()
      process.stdin.unref?.()
      reject(new Error('pairing-cancelled'))
    })
  })
}

export async function prepareExplore(root, values, runtime, checked) {
  const { title, page, destination: appendTo, index, reference, blank, 'from-node': node, sources } = values
  const explicit = index !== undefined || reference !== undefined
  const { needsPreview, previewProposal } = await import('./cape-preview.mjs')
  const noInputs = !explicit && node === undefined && sources === undefined
  const independentPage = noInputs && page !== undefined && !blank && !values.derive &&
    (!!checked || needsPreview(values, checked))
  const withoutSource = noInputs && (appendTo !== undefined || independentPage)
  check(!(appendTo !== undefined && (page !== undefined || blank)), 'invalid-destination')
  check(Number(explicit) + Number(blank === true || withoutSource) + Number(node !== undefined) + Number(sources !== undefined) === 1 &&
    (!explicit || (index && reference)), 'invalid-reference-mode')
  check(values.recipe !== 'stack-sources' || values.derive, 'invalid-reference-mode')
  check(!values.derive || values.recipe !== 'last-light', 'invalid-reference-mode')
  let options
  try { options = JSON.parse(values.options ?? '{}') } catch { throw new Error('invalid-recipe-options') }
  check(values.derive === undefined || (values.derive === true && (explicit || sources !== undefined)),
    'invalid-reference-mode')
  const input = { title, page, ...(appendTo !== undefined && { appendTo }), options, recipe: resolveRecipe(values.recipe), ...(values.derive && { derive: true }) }
  validateExplore(input)
  if (explicit) return preview(root, { ...input, index, reference })
  if (process.platform === 'darwin' && runtime.driver === desktop && runtime.backgroundKey && !browserHome(root))
    input.title = desktopTitle(title, runtime.backgroundKey)

  // Rendering is local and precedes any editor connection. Only an explicit
  // write command may submit a proposal. Never render again during recovery.
  const set = sources === undefined ? undefined : sourceRequest(sources, {}, values.derive)
  let local
  if (needsPreview(values, checked)) {
    local = await previewProposal(input, values, set?.targets ?? [], runtime.signal)
    checked = local.checked
    input.recipe = local.execution
  }
  if (independentPage) {
    check(checked?.references === 0, 'invalid-reference-mode')
    input.independentPage = true
  }
  try {
    const result = await prepareNative(root, input, node, set, runtime, checked)
    if (!checked) return result
    return { ...result, ...(local && {preview:local.report}), printFidelity:checked.fidelity,
      handoff:{ recipe:checked.recipePath, print:checked.printPath } }
  } catch (error) {
    if (local) error.localPreview = local.report
    throw error
  }
}

async function prepareNative(root, input, node, set, runtime, checked) {
  const { title } = input
  const expected = recipe(input.recipe).sha256
  if(checked) check(expected===checked.executionHash,'recipe-changed')
  const paired = browserHome(root) && await browserDocument(root)
  if (paired || (!browserHome(root) && (runtime.driver === desktop || runtime.launchResident))) {
    const request = set ?? (node === undefined ? undefined : { kind:'layers', target:node })
    return prepareDocument(root, { ...input, expectedRecipeHash:expected }, request, paired ? {...runtime,backgroundKey:paired} : runtime)
  }
  const evidence = browserHome(root)
    ? await browserRequest(root, { action: 'capture', title, node, sources: set })
    : await captureBaseline(title, node, { ...runtime, root }, set)
  return preview(root, { ...input, ...evidence, expectedRecipeHash: expected })
}

async function author(root, from, backgroundKey) {
  check(uuid(from), 'invalid-operation')
  if (browserHome(root)) {
    check(!backgroundKey, 'unexpected-options')
    return browserRequest(root, { action: 'author', from })
  }
  const binding = backgroundBinding(backgroundKey)
  const { startAuthor } = await import('./author.mjs')
  const controller = new AbortController()
  const cancel = () => controller.abort()
  // This process owns the session after it prints its ready message. The
  // sockets keep it alive until shutdown. Interactive pairing consumes one line.
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    return await startAuthor(root, from, { driver: desktop, codeFromEditor, signal: controller.signal, ...binding })
  } catch (error) {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    throw error
  }
}

export async function exploreCommand([action, ...args],checked) {
  if (action === 'status' || action === 'history') {
    check(!args.length, 'unexpected-options')
    const result = action === 'status' ? status(home()) : { operations: history(home()) }
    if (browserHome(home())) return { backend: 'browser', ...result }
    return result
  }
  const reviewing = action === 'review'
  const revising = action === 'revise'
  const promoting = action === 'promote'
  const reconciling = action === 'reconcile'
  const flags = action === 'author' ? ['from', 'background-key'] : action === 'end-author' ? ['session']
    : action === 'focus' ? ['operation', 'receipt', 'node', 'frame', 'changed', 'name', 'depth', 'limit', 'offset']
    : promoting ? ['from', 'baseline', 'frame', 'new-page', 'destination', 'apply', 'status']
    : revising ? ['from', 'baseline', 'frame', 'node', 'property', 'value', 'edits', 'edits-file', 'apply', 'verify']
    : reviewing || reconciling || action === 'inspect' || action === 'context' ? ['operation']
    : ['title', 'page', 'destination', 'index', 'reference', 'recipe', 'options', 'apply', 'blank', 'from-node', 'sources', 'derive', 'native-only']
  if (promoting || revising || reviewing || reconciling) flags.push('session')
  if (action === 'explore' || promoting || revising || reviewing || reconciling) flags.push('background-key')
  const { values: parsed, tokens } = parseArgs({ args, tokens: true, allowPositionals: false,
    options: Object.fromEntries(flags.map(name => [name, { type: ['blank', 'changed', 'derive', 'native-only'].includes(name) ? 'boolean' : 'string' }])) })
  check(tokens.every(t => t.kind === 'option') && Object.keys(parsed).length === tokens.length, 'unexpected-options')
  const { session, 'background-key': key, ...values } = parsed
  const { backgroundKey } = backgroundBinding(key)
  check(!values['native-only'] || (action==='explore' && !checked && values.apply===undefined), 'unexpected-options')
  const count = Object.keys(values).length
  const root = home()
  if (action === 'author') return author(root, values.from, backgroundKey)
  if (backgroundKey) check(!session && !browserHome(root) && values.index === undefined &&
    values.reference === undefined && values.status === undefined &&
    (!revising || values.verify !== undefined || values.apply !== undefined), 'unexpected-options')
  if (action === 'inspect') return inspect(root, values.operation)
  if (action === 'context') return context(root, values.operation)
  if (action === 'focus') {
    check((values.receipt === undefined) !== (values.operation === undefined), 'invalid-focus-source')
    return values.receipt !== undefined ? focusReceipt(root, values) : focus(root, values)
  }
  if (session !== undefined || action === 'end-author') {
    check(uuid(session), 'invalid-author-session')
    check(values.verify === undefined && values.status === undefined, 'unexpected-options')
  }
  async function send(job) {
    const { sendAuthor } = await import('./author.mjs')
    const result = await sendAuthor(root, { ...job, session })
    // Keep the selected transport out of the proposal and its digest.
    return job.input ? { ...result, session } : result
  }
  if (action === 'end-author') return send({ action: 'end' })
  if (session && (reviewing || reconciling)) {
    check(uuid(values.operation), 'invalid-operation')
    return send({ action, operation: values.operation })
  }
  if (values.apply !== undefined) {
    const drawing = action === 'explore'
    check(drawing ? values.recipe && count === 2 : count === 1, 'unexpected-options')
    const channel = approvalChannel()
    const controller = new AbortController()
    const cancel = () => controller.abort(new Error('operation-cancelled'))
    process.once('SIGINT', cancel)
    process.once('SIGTERM', cancel)
    try {
      const { runReadyWrite } = await import('./ready-write.mjs')
      return await runReadyWrite(root, { operation: values.apply, session, backgroundKey,
        recipe: drawing ? resolveRecipe(values.recipe) : undefined },
      { driver: desktop, codeFromEditor, signal: controller.signal }, (ready, signal) => {
        check(ready.action === action, 'wrong-operation-kind')
        return channel.ask(ready, signal)
      })
    } finally {
      channel.close()
      process.off('SIGINT', cancel)
      process.off('SIGTERM', cancel)
    }
  }
  if (revising && values.apply === undefined && values.verify === undefined) {
    if (values.edits !== undefined || values['edits-file'] !== undefined) {
      check(count === 3 && values.from && values.baseline, 'unexpected-options')
      const file = values['edits-file']
      if (file !== undefined) {
        const stat = statSync(file)
        check(stat.isFile() && stat.size <= 49152, 'invalid-edits')
        values.edits = readFileSync(file, 'utf8')
        delete values['edits-file']
      }
      check(Buffer.byteLength(values.edits) <= 49152, 'invalid-edits')
      try { values.edits = JSON.parse(values.edits) } catch { throw new Error('invalid-edits') }
    } else {
      check(count === 6, 'unexpected-options')
      try { values.value = JSON.parse(values.value) } catch { throw new Error('invalid-edit-value') }
    }
    if (session) return send({ action: 'preview-revision', input: values })
    if (!browserHome(root)) {
      const target = targetFor(root, values.from)
      const local = await observeDocument(root, { ...target, optional:true }, {},
        { action:'preview-revision', input:values })
      if (local) return local
    }
    return previewRevision(root, values)
  }
  if (promoting && values.apply === undefined && values.status === undefined) {
    check(count === 4 && values.from && values.baseline && values.frame, 'unexpected-options')
    if (session) {
      const { 'new-page': newPage, ...input } = values
      if (newPage !== undefined) input.newPage = newPage
      return send({ action: 'preview-promotion', input })
    }
  }
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const runtime = { driver: desktop, codeFromEditor, signal: controller.signal, backgroundKey }
    if (action === 'explore' && values.apply === undefined) return await prepareExplore(root, values, runtime, checked)
    const paired = browserHome(root) && await browserDocument(root)
    if (paired) runtime.backgroundKey = paired
    if (browserHome(root) && !paired) {
      if (reviewing || reconciling) return await browserRequest(root, { action, operation: values.operation })
      if (revising) {
        check(count === 1, 'unexpected-options')
        return await browserRequest(root, { action: 'verify', operation: values.verify })
      }
      if (promoting && values.status === undefined) {
        return await browserRequest(root, { action: 'destination', input: values })
      }
    }
    if ((paired || !browserHome(root)) && !values.status) {
      const operation = values.operation ?? values.verify ?? values.from
      if (revising) check(count === 1, 'unexpected-options')
      const target = targetFor(root, operation)
      if (promoting) {
        const { 'new-page': newPage, ...input } = values
        if (newPage !== undefined) input.newPage = newPage
        return await observeDocument(root, target, runtime, { action:'preview-promotion', input })
      }
      const row = inspect(root, operation, { rechecking:true })
      check(row.issued, 'operation-not-issued')
      if (reviewing || revising) check(row.action === (reviewing ? 'explore' : 'revise'), 'wrong-operation-kind')
      if (!row.supersededBy) return await observeDocument(root, target, runtime,
        { action:revising ? 'verify' : action, operation })
    }
    if (reconciling) return await reconcileOperation(root, values.operation, runtime)
    if (promoting) {
      if (values.status !== undefined) {
        check(count === 1, 'unexpected-options')
        return promotionStatus(root, values.status)
      }
      return await previewPromotion(root, { ...values, newPage: values['new-page'] }, runtime)
    }
    if (revising) {
      check(count === 1, 'unexpected-options')
      return await recheck(root, values.verify, runtime, 'revise')
    }
    if (reviewing) return await recheck(root, values.operation, runtime, 'explore')
    throw Error('unexpected-options')
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    process.stdin.destroy()
  }
}
