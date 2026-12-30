import { taskBudget } from './task-budget.mjs'
import { inlineAppendRecheck } from './write-attempt.mjs'
import { join } from 'node:path'
import { checkReference, pinReference } from './reference-ink.mjs'
import { verify } from './verify.mjs'
import { inspect as journalEntry, checkBrowserWrites, checkDesktopWrites } from './journal.mjs'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import { check, checkWriterIdentity } from './commands.mjs'
import { fontFields } from './font-diagnostics.mjs'
import { assertDecodable } from './pixel-diff.mjs'
import { copyFields, protectedInk } from './verify-copy.mjs'
import { digest, stageAuthor } from './local.mjs'
import { checkpoint as retainCheckpoint } from './browser-proof.mjs'
import { listen } from './receiver.mjs'
import { checkGrant, once, read, stamp } from './plan.mjs'
import { derivationTools } from '../bridge/derive.mjs'
import { roundStamps } from '../bridge/rounds.mjs'
import { checkDerivedParent, extendIndexChildren, extendRounds, roundBases } from './rounds.mjs'
import { checkClaims } from './derive-proof.mjs'
import { stagedTransfer } from '../bridge/transfer.mjs'
import { checkAdmission, checkReceipt, limits, jsonSize } from './evidence-limits.mjs'
import { evidenceTransfer, destinationStream } from './evidence-transfer.mjs'
import { oneShot, draw, inspect, appendEvidence, referenceImages } from '../bridge/once.mjs'
import { readers as stagedReaders } from '../bridge/readers.mjs'
import { expectedRevision } from './layout-report.mjs'
import { recordWriterView } from './revision-evidence.mjs'
import { capture, revise } from '../bridge/revise.mjs'
import { promote, readPromotion, inspectPromotion } from '../bridge/promote.mjs'

const secret = () => randomBytes(32).toString('hex')
const blockedReasons = ['index-changed', 'browser-font-unavailable', 'context-changed', 'stale-baseline', 'permit-expired', 'bridge-timeout', 'destination-exists', 'placement-failed', 'payload-too-large',
  'wrong-draft', 'invalid-draft-frames', 'invalid-order', 'draft-changed', 'reference-changed',
  'stale-target', 'locked-target', 'unsafe-target', 'invalid-destination', 'destination-changed',
  'invalid-derivation', 'stale-source', 'placement-uncertain',
  'protected-reference', 'draft-ambiguous', 'draft-checkpoint-missing', 'draft-checkpoint-invalid']

const commonSteps = ['context', 'claim', 'pair', 'capture-result', 'confirm']
const writerSteps = ['capture-baseline', 'authorize', 'recheck-baseline', 'create-page',
  'initialize-page', 'load-page', 'run-recipe', 'validate-draft', 'finalizing-draft',
  'validate-target', 'load-font', 'assign-property', 'validate-destination', 'clone-frame', 'place-copy']
const hostSteps = ['prepare', 'listen', 'launch', 'stage-entry', 'wait-for-claim',
  'wait-for-task', 'wait-for-result', 'cleanup', 'verify']
const stages = new Set([...commonSteps, ...writerSteps, ...hostSteps, 'observe'])
export const validStage = value => stages.has(value)

// Use the same finite vocabulary for exceptions, journal entries and reports.
// A diagnostic has no bearing on whether a write took effect.
export function diagnosticFields(error) {
  const { stage, role } = error ?? {}
  return { ...fontFields(error),
    ...((error?.reason ?? error?.message) === 'copy-layer-mismatch' && copyFields(error.copyMismatch)),
    ...(validStage(stage) ? { stage } : {}),
    ...(role === 'writer' || role === 'observer' ? { role } : {}) }
}
const encode = job => JSON.stringify(job).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

// In particular the review source does not include a copy of the recipe,
// the authorization path, or any command provided over the reader socket.
export function bundle(job, source, browser = false) {
  const { observe, inspectDrafts } = stagedReaders(browser)
  let task = source
    ? '(...args) => (' + draw + ')(...args, (...values) => {const fn = (' + source + '\n);return fn(...values)},' +
      (job.derive ? derivationTools : 'undefined') + ')'
    : '(f,j,s,p,c) => (' + inspect + ')(f,j,s,p,c,' + inspectDrafts + ')'
  if (job.destination) {
    check(!source && !job.edit, 'invalid-task')
    const readers = [inspectPromotion, capture, observe, inspectDrafts].join(',')
    task = job.picks
      ? '(...args) => (' + promote + ')(...args,' + readers + ')'
      : '(f,j,s,p,c) => (' + readPromotion + ')(f,j,c,' + readers + ')'
  } else if (job.parentOperation) {
    check(!source, 'invalid-task')
    task = job.edit
      ? '(...args) => (' + revise + ')(...args,' + capture + ',' + observe + ',' + inspectDrafts + ')'
      : '(f,j,s,p,c) => (' + capture + ')(f,j,c,' + observe + ',' + inspectDrafts + ')'
  }
  return '(' + oneShot + ')(figma,JSON.parse(' + encode(encode(job)) + '),' + observe + ',' + task +
    ',' + encode(blockedReasons) + ',' + roundStamps + ',' + stagedTransfer + ',' + appendEvidence + ',' + referenceImages + (browser ? ',transport' : '') + ')\n'
}

async function readBody(req) {
  const parts = []
  let size = 0
  for await (const part of req) {
    size += part.length
    check(size <= 32 * 1024 * 1024, 'payload-too-large')
    parts.push(part)
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}

// Page labels outside the dependency set may change between sessions.
// Keep page IDs, order, pinned names and *all* titles during a write exact.
export function checkedIndex(ctx, actual) {
  const { index, plan } = ctx
  if ((!ctx.documentHash && !plan.binding) || !Array.isArray(actual?.pages)) return actual
  const ids = new Set([index.pageId, plan.pageId, plan.destination?.id,
    ...(plan.sources ?? []).map(pin => pin.path[0].id), ...(ctx.registered ?? []).map(p => p.id)])
  const names = new Set([plan.page, plan.destination?.name, ...index.pages.filter(p => ids.has(p.id)).map(p => p.name),
    ...(ctx.registered ?? []).map(p => p.name)])
  const pages = actual.pages.map((page, i) => {
    const saved = index.pages[i]
    if (!saved || saved.id !== page?.id || ids.has(page.id) || names.has(page.name) || names.has(saved.name) ||
        typeof page.name !== 'string' || !page.name.length) return page
    return { ...page, name: saved.name }
  })
  return { ...actual, pages }
}

// A recipe on a shared page owns only the roots it returned. Pin the
// complete original sibling trees and order before issuing the sole permit.
// Compare them on completion AND independent read (also after a lost reply).
function siblingImageBytes(images) {
  check(Array.isArray(images), 'destination-changed')
  let bytes = 0
  for (const image of images) {
    if (image === null) continue
    check(typeof image === 'string' && image.length <= 16 * 1024 * 1024 &&
      Buffer.byteLength(image) === image.length, 'invalid-draft-frames')
    bytes += image.length
  }
  // Up to two padding bytes per independent base64 string.
  check(bytes <= 32 * 1024 * 1024 + 4 * images.length, 'payload-too-large')
  return bytes
}

function appendSnapshot(ctx, state, result) {
  const { roots, trees } = state.append ?? {}
  const order = result?.order ?? []
  const id = ctx.plan.appendTo
  verify({ kind:'children', target:id }, { kind:'children', target:id, children:roots })
  if (state.index.pageId === id) check(equal(state.index.children, roots), 'destination-changed')
  const members = result?.members ?? []
  const previous = roots.slice(0, roots.length - members.length)
  const added = roots.slice(previous.length)
  check(Array.isArray(trees) && previous.length === trees.length &&
    equal(added.map(n => n.id), members) && equal(added.filter(n => n.type === 'FRAME').map(n => n.id), order) &&
    added.every(n => ['FRAME','COMPONENT','COMPONENT_SET'].includes(n.type)), 'destination-changed')
  for (const [i, tree] of trees.entries()) {
    verify({ kind:'layers', target:previous[i].id }, tree)
    check(tree.layers[0].name === previous[i].name && tree.layers[0].type === previous[i].type, 'destination-changed')
  }
  const images = state.append.images ?? trees.map(() => null)
  check(Array.isArray(images) && images.length === trees.length, 'destination-changed')
  siblingImageBytes(images)
  return { roots:previous, trees, images }
}

const appendHash = ({ roots, trees }) => digest(JSON.stringify({ roots, trees }))

function sameSiblings(before, after, reason) {
  check(equal(before.roots, after.roots) && before.trees.length === after.trees.length, reason)
  for (const [i, tree] of before.trees.entries()) {
    const other = after.trees[i]
    const a = before.images[i], b = after.images[i]
    if (equal(tree, other) && (!a || !b || a === b)) continue
    // Only a freshly witnessed root can explain a remeasurement.
    try {
      const request = { kind:'render', target:tree.target }
      const render = (t, png) => verify(request, { ...t, kind:'render', png }).png
      const left = render(tree, a), right = render(other, b)
      assertDecodable(left)
      const scope = t => ({ frames:[{ id:t.target, layers:t.layers }] })
      protectedInk(scope(tree), scope(other), [left], [right], reason)
    } catch { throw new Error(reason) }
  }
}

export function expandSiblings(pinned, append) {
  check(Array.isArray(append?.trees) && append.trees.length === pinned.trees.length &&
    Array.isArray(append.images) && append.images.length === pinned.images.length, 'destination-changed')
  for (const [i, entry] of append.trees.entries()) {
    if (!Object.hasOwn(entry ?? {}, 'unchanged')) continue
    check(equal(entry, { unchanged:pinned.roots[i].id }) && append.images[i] === null &&
      equal(pinned.roots[i], append.roots?.[i]), 'destination-changed')
    append.trees[i] = pinned.trees[i]
    append.images[i] = null // no synthetic second PNG
  }
}

function pinSiblings(ctx, snapshot) {
  const bytes = JSON.stringify(snapshot)
  checkReceipt('siblings.json', bytes)
  once(ctx.dir, 'siblings.json', bytes)
  return { appendHash:appendHash(snapshot), siblingHash:digest(bytes) }
}

function checkSiblings(ctx, state, result, permit) {
  const current = appendSnapshot(ctx, state, result)
  if (permit.siblingHash === undefined) {
    // Earlier versions saved no images. Their exact pins remain mandatory.
    check(appendHash(current) === permit.appendHash, 'destination-changed')
    return
  }
  const saved = read(join(ctx.dir, 'siblings.json'))
  check(digest(JSON.stringify(saved)) === permit.siblingHash &&
    appendHash(saved) === permit.appendHash, 'destination-changed')
  sameSiblings(saved, current, 'destination-changed')
}

function checkState(ctx, state, newPage, destination, reviewRequest, result) {
  let siblings
  if (!equal(state?.reference, ctx.reference)) {
    if (ctx.plan.action === 'explore') {
      ctx.referenceChanges = []
      ctx.roundedReferenceInk = checkReference(ctx, state?.reference, state?.referenceImages, ctx.referenceChanges)
    } else {
      const capture = state?.before ?? result
      const renders = (capture?.source ?? capture)?.reference
      if (renders) {
        const inputs = Array.isArray(renders) ? renders : [renders]
        const trees = state.reference?.sources ?? [state.reference]
        check(inputs.length === trees.length && inputs.every((r,i) => r.target === trees[i]?.target &&
          equal(r.layers,trees[i].layers)), 'reference-changed')
        checkReference(ctx, state.reference, inputs.map(r => r.png))
      } else {
        // A writer's final snapshot has no PNG. Only the exact previously
        // witnessed preflight state can stand until the independent read.
        check(ctx.issuedReference && equal(ctx.issuedReference,state.reference), 'reference-changed')
      }
    }
  }
  if (ctx.history) ctx.batchStamps = state.rounds?.filter(s => s.kind === 'batch') ?? []
  state = { ...state, index: checkedIndex(ctx, state.index) }
  const expected = structuredClone(ctx.index)
  const { plan } = ctx
  if (plan.appendTo) {
    check(!newPage || newPage === plan.appendTo, 'wrong-draft')
    if (plan.action === 'explore') {
      if (!newPage) siblings = appendSnapshot(ctx, state)
      else if (!reviewRequest || journalEntry(ctx.paths.base, plan.operation).status !== 'verified') {
        const permit = read(join(ctx.dir, 'issued.json'))
        checkSiblings(ctx, state, result, permit)
      }
    }
    // The pinned index is the state *before* this batch. Follow-up tasks
    // capture all siblings independently and protect them during each edit.
    if (newPage && plan.appendTo === expected.pageId) {
      const keys = result?.order ?? plan.order
      check(equal(state.index.children.filter(n => keys.includes(n.id)).map(n => n.id), keys), 'draft-changed')
      expected.children = state.index.children
    }
  } else if (newPage) expected.pages.push({ id: newPage, name: plan.page })
  if (newPage && ctx.registered) expected.pages.push(...ctx.registered)
  if (ctx.plan.destination?.create && destination) {
    check(/^\d+:\d+$/.test(destination.id) && !expected.pages.some(p => p.id === destination.id) &&
      destination.name === ctx.plan.destination.name, 'invalid-destination')
    expected.pages.push({ id: destination.id, name: destination.name })
  }
  if (newPage && plan.appendTo !== expected.pageId) extendIndexChildren(ctx, expected, state.index.children)
  if (plan.destination?.id === expected.pageId && (plan.referenceId !== null || plan.appendTo) && plan.action === 'promote') {
    // An explicitly chosen destination can also be the indexed page. Admit exactly
    // the planned suffix. All preceding frames still have full layer/PNG checks.
    const copies = result?.copies
    const extra = state.index.children.slice(expected.children.length)
    if (extra.length) {
      check(extra.length === plan.picks.length && extra.every((n,i) => n.type === 'FRAME' &&
        n.name === plan.picks[i].name && (copies ? copies[i].copy === n.id :
          destination?.tags?.[i + expected.children.length]?.id === n.id &&
          destination.tags[i + expected.children.length].operation === plan.operation)), 'destination-changed')
      expected.children.push(...extra)
    }
  }
  if (newPage && state.index?.pages?.length > expected.pages.length) {
    extendRounds(ctx, state, expected, newPage, reviewRequest)
  } else if ((plan.appendTo || plan.derive) && plan.parentOperation) {
    checkDerivedParent(ctx, state)
  }
  check(equal(state.index, expected), 'index-changed')
  if (state.before) {
    const view = ctx.plan.action === 'promote' ? state.before.source?.view : state.before.view
    check(state.index.pages.some(page => page.id === view?.page), 'invalid-view')
  }
  return siblings
}

function validateCreation(plan, result) {
  const id = s => typeof s === 'string' && /^\d+:\d+$/.test(s)
  check(id(result?.pageId) && Array.isArray(result.frameIds) && result.frameIds.length > 0 &&
    result.frameIds.length <= 8 && result.frameIds.every(id) &&
    new Set([result.pageId, ...result.frameIds]).size === result.frameIds.length + 1 &&
    equal(result.order, plan.options.reverse ? result.frameIds.slice().reverse() : result.frameIds),
  'invalid-creation')
  if (plan.appendTo) check(result.pageId === plan.appendTo && Array.isArray(result.members) &&
    result.members.every(id) && new Set(result.members).size === result.members.length &&
    equal(result.members.filter(n => result.frameIds.includes(n)), result.order), 'invalid-creation')
  checkClaims(plan, result)
}

// Every dispatch owns fresh credentials and at most one commit permission.
// A bound author transport can replace launch, never the checks below.
export async function dispatch(ctx, options) {
  const role = options.source || options.prepare ? 'writer' : 'observer'
  let stage = 'prepare'
  try {
    return await runOnce(ctx, options, name => { stage = name })
  } catch (error) {
    const failure = new Error(error?.message ?? 'local-operation-failed', { cause: error })
    if (typeof error?.code === 'string') failure.code = error.code
    throw Object.assign(failure, diagnosticFields({ stage, role }), fontFields(error))
  }
}

async function runOnce(ctx, { driver, number, codeFromEditor, signal, source, grant, request, prepare, link, backgroundKey, session, startAppend }, step) {
  const revision = ctx.plan.action === 'revise'
  const promotion = ctx.plan.action === 'promote'
  const write = Boolean(source || prepare)
  const { plan, paths, dir } = ctx
  if (plan.binding) {
    ctx.instance = link?.instance ?? driver?.instance
    check(ctx.instance, 'browser-target-required')
  }
  const privateProof = !!(plan.binding && write && !revision)
  const budget = taskBudget(plan)
  let checkpointResult, refusal, writerPages, pinned
  const deferred = write && typeof grant === 'function'
  const split = link?.resident && !write && plan.action === 'explore' && request?.frameIds?.length > 2
  const images = []
  let transferred = 0, discarded = 0
  check(!write || deferred === !link, 'invalid-task')
  let runner, turn = 0, finished = false
  let staged, detached = false, baseline, baselineSiblings, decision, poll = 0, waiting = false
  const baselineHash = data => digest(JSON.stringify(source && plan.appendTo
    ? { ...data, append:{ marker:data.append.marker } } : data))
  const approval = new AbortController()
  if (link) check(!driver && (source ? link.recipeHash === plan.recipeHash && link.stagedSource === source : request), 'invalid-task')
  check(revision || promotion ? request && !source && plan.parentOperation && Boolean(prepare) === Boolean(grant)
    : !prepare && write !== Boolean(request), 'invalid-task')
  const ticket = secret()
  const proof = secret()
  const code = String(randomInt(100000000)).padStart(8, '0')
  const started = Promise.withResolvers()
  const outcome = Promise.withResolvers()
  outcome.promise.catch(() => {})
  started.promise.catch(() => {})
  const cancel = new AbortController()
  let phase = 'opening'
  let desktop, timer, error
  function fail(err) {
    if (error || phase === 'closed') return
    error = err
    phase = 'failed'
    approval.abort(err)
    outcome.reject(err)
    if (!desktop) cancel.abort()
  }
  const abort = () => fail(paths.binding && signal?.reason instanceof Error ? signal.reason : new Error('operation-cancelled'))
  function deadline(ms) {
    clearTimeout(timer)
    timer = setTimeout(() => fail(new Error('bridge-timeout')), ms)
  }
  function active(expected) {
    if (error) throw error
    check(phase === expected, 'unexpected-bridge-message')
  }
  step('listen')
  const assemble = evidenceTransfer({
    batch:!write && plan.action === 'explore' && !!plan.appendTo,
    captures:(revision || promotion) && (!write ? 'read' : deferred ? 'deferred' : 'direct')
  })
  const destination = destinationStream(plan.destination)
  const counts = new Map()
  function progress(kind, completed, total) {
    const prior = counts.get(kind)
    check(Number.isSafeInteger(completed) && Number.isSafeInteger(total) &&
      completed > (prior?.completed ?? 0) && completed <= total && total <= 10000 &&
      (!prior || total === prior.total), 'unexpected-bridge-message')
    counts.set(kind, { completed, total })
    link?.progress?.(completed, total)
    deadline(budget.progress(kind, completed === total))
    if (write && phase === 'bound' && kind === 'append') step('capture-baseline')
  }
  const receive = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Creative-Figma')
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    if (req.method !== 'POST' || req.headers['x-creative-figma'] !== ticket) return res.writeHead(403).end()
    const reply = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ proof, ...data }))
    res.once('close', () => {
      if (!res.writableEnded) fail(new Error('bridge-disconnected'))
    })
    try {
      const { body: data, received, accepted } = assemble(req.url, await readBody(req), phase)
      if (accepted) {
        deadline(budget.progress())
        return reply({ accepted })
      }
      if (received) {
        deadline(budget.progress())
        return reply({ received })
      }
      if (req.url === '/progress') {
        check(['bound','rechecking','issued','witnessed'].includes(phase) && Object.keys(data).length === 3 &&
          (data.kind === 'append' ? plan.appendTo && !plan.parentOperation :
            (revision || promotion) && (data.kind === 'additional' ||
              (data.kind === 'reference' && data.total === plan.sources?.length))), 'unexpected-bridge-message')
        progress(data.kind, data.completed, data.total)
        return reply({ completed:data.completed })
      }
      if (promotion && req.url === '/entry') {
        check(phase === 'bound' || phase === 'rechecking', 'unexpected-bridge-message')
        const accepted = destination.add(data)
        progress('destination', data.index + 1, data.total)
        return reply(accepted)
      }
      if (['/preflight', '/authorize', '/complete', '/checkpoint'].includes(req.url)) {
        if (promotion) destination.finish((write ? data.before : data.result)?.destination, data)
        counts.clear()
        if (write && ['/preflight', '/authorize'].includes(req.url)) {
          checkAdmission(data, source && plan.appendTo)
        }
      }
      if (link?.resident && !write && req.url === '/view-moved') {
        active('bound')
        check(equal(data, {}), 'unexpected-bridge-message')
        link.check(ctx)
        link.complete()
        reply({ discarded:true })
        return fail(new Error('context-changed'))
      }
      if (link?.resident && !write && (split || promotion || revision || plan.appendTo) && req.url === '/discard-frames') {
        active('bound')
        check(discarded < 2 && data?.attempt === discarded + 1 &&
          Object.keys(data).length === 1, 'invalid-draft-frames')
        images.length = 0
        transferred = 0
        counts.clear()
        destination.reset()
        if (split) link.progress(0, request.frameIds.length)
        return reply({ discarded:++discarded })
      }
      if (split && req.url === '/frame') {
        active('bound')
        const { id, png } = data
        check(Object.keys(data).length === 2 && typeof id === 'string' &&
          request.frameIds[images.length] === id && typeof png === 'string' && png.length &&
          png.length <= 16 * 1024 * 1024, 'invalid-draft-frames')
        transferred += Buffer.byteLength(png)
        check(transferred <= 30 * 1024 * 1024, 'payload-too-large')
        images.push(png)
        link.progress(images.length, request.frameIds.length)
        deadline(budget.progress())
        return reply({ accepted:id })
      }
      if (write && req.url === '/refuse') {
        active('issued')
        check(refusal && equal(data, { operation: plan.operation, refusal }), 'unexpected-bridge-message')
        phase = 'refused'
        once(dir, 'refusal.json', { operation: plan.operation, digest: ctx.digest, refusal, at: stamp() })
        return reply({ refused: true })
      }
      if (req.url === '/blocked') {
        // The host owns the role. Ignore any unrecognized label and preserve
        // the last observed host step when the plugin cannot report a cause.
        if (!error && (commonSteps.includes(data?.stage) ||
          (write ? writerSteps.includes(data?.stage) : data?.stage === 'observe'))) step(data.stage)
        const refusal = new Error(blockedReasons.includes(data?.reason) ? data.reason : 'plugin-task-failed')
        if (paths.binding && refusal.message === 'browser-font-unavailable') Object.assign(refusal, fontFields(data))
        throw refusal
      }
      if (!link && req.url === '/claim') {
        active('armed')
        step('pair')
        phase = 'claimed'
        deadline(60000)
        return reply({ code, expectedKey:backgroundKey })
      }
      if (!link && req.url === '/bind') {
        active('claimed')
        checkWriterIdentity(backgroundKey, data?.pluginKey)
        phase = 'pairing'
        await started.promise
        await desktop.checkContext()
        active('pairing')
        const supplied = backgroundKey || paths.binding ? await desktop.readPairingCode() :
          await codeFromEditor(write ? 'writer' : 'observer', cancel.signal)
        active('pairing')
        check(supplied === code, 'pairing-failed')
        await desktop.checkContext()
        active('pairing')
        phase = 'bound'
        step('wait-for-task')
        deadline(budget.begin())
        return reply({ accept: true })
      }
      if (deferred && req.url === '/preflight') {
        active('bound')
        phase = 'checking'
        step('capture-baseline')
        baselineSiblings = checkState(ctx, data, request?.pageId)
        prepare?.(data.before, false)
        baseline = baselineHash(data)
        await desktop.checkContext()
        active('checking')
        // The document-bound plugin now guards the file, selection and view.
        // Release macOS before asking. A desktop change during review is OK.
        detached = true
        desktop.close()
        await desktop.closed
        active('checking')
        phase = 'reviewing'
        deadline(35000)
        return reply({ verified: true })
      }
      if (deferred && req.url === '/decision') {
        active('reviewing')
        check(!waiting && data.poll === ++poll, 'unexpected-bridge-message')
        waiting = true
        deadline(Math.max(1, Math.min(35000, Date.parse(plan.expiresAt) - Date.now())))
        // Only the verified plugin polls for a decision. It never sees the
        // grant. A short poll also lets it reject an editor change in flight.
        if (!decision) {
          decision = Promise.resolve().then(() => staged.run(() => grant(approval.signal)))
            .then(answer => { grant = answer })
          decision.catch(fail)
        }
        let hold
        try {
          await Promise.race([decision,
            new Promise(resolve => { hold = setTimeout(resolve, 2200) })])
        } finally { clearTimeout(hold) }
        active('reviewing')
        waiting = false
        if (typeof grant === 'function') return reply({ wait: true })
        checkGrant(ctx, grant, { session, backgroundKey })
        phase = 'rechecking'
        deadline(budget.begin(baselineSiblings))
        return reply({ recheck: true })
      }
      if (write && req.url === '/authorize') {
        active(deferred ? 'rechecking' : 'bound')
        phase = 'authorizing'
        step('authorize')
        pinned = checkState(ctx, data, request?.pageId)
        if (source && plan.appendTo && link) {
          check(link.appendPin?.operation === plan.operation, 'stale-baseline')
          sameSiblings(link.appendPin.snapshot, pinned, 'stale-baseline')
        }
        if (deferred) {
          check(baseline === baselineHash(data), 'stale-baseline')
          if (baselineSiblings) sameSiblings(baselineSiblings, pinned, 'stale-baseline')
        }
        writerPages = data.index.pages
        const before = prepare ? prepare(data.before) : undefined
        if (link) link.check(ctx)
        else if (!detached) await desktop.checkContext()
        active('authorizing')
        if (source && inlineAppendRecheck(plan, link)) {
          check(typeof startAppend === 'function', 'preflight-required')
          startAppend()
        }
        const siblings = pinned && pinSiblings(ctx, pinned)
        const pins = source && data.referenceImages ? pinReference(ctx, data.referenceImages) : undefined
        if (!source) ctx.issuedReference = data.reference
        // Capture can take minutes. A different operation may have been
        // issued since preflight. Revalidate the same document at issuance.
        if (plan.binding) checkBrowserWrites(paths.base, plan.binding, plan)
        else checkDesktopWrites(paths.base, plan, backgroundKey)
        const permission = checkGrant(ctx, grant, { session, backgroundKey })
        const until = Math.min(permission.until, Date.now() + 10000)
        // Persist before replying. After this point a lost response cannot
        // prove the absence of a write, even if a later read sees no page.
        const checkpoint = source || privateProof ? randomUUID() : undefined
        refusal = randomUUID()
        once(dir, 'issued.json', { at: stamp(), operation: plan.operation, deadline: until, before, checkpoint,
          refusal, ...(privateProof && { proofVersion:2 }),
          ...siblings, ...pins,
          ...(link?.documentResident === true && !plan.binding && (revision || promotion) && { documentResident: true }),
          ...(plan.binding && { binding: plan.binding, instance: ctx.instance }) })
        phase = 'issued'
        step('wait-for-result')
        const execution = budget.begin(pinned)
        deadline(execution)
        return reply({ operation: plan.operation, deadline: until, finishBy: Date.now() + execution, checkpoint, refusal })
      }
      // This channel exists only after a single-use permit and only for
      // the exact drawing. A duplicate or crossed batch can never be replayed.
      if (write && !privateProof && req.url === '/captured') {
        active('issued')
        check(!checkpointResult && equal(data, {}) && (!runner || finished), 'unexpected-bridge-message')
        checkpointResult = true
        step('capture-result')
        deadline(budget.begin(pinned))
        return reply({ accepted:true })
      }
      if (runner && req.url === '/recipe') {
        active('issued')
        check(!checkpointResult && !finished && data?.seq === turn && Object.keys(data).length === 2 &&
          (turn === 0 ? data.response === null : data.response && typeof data.response === 'object'), 'invalid-task')
        phase = 'executing'
        link.check(ctx)
        const batch = await runner.turn(data.response)
        active('executing')
        link.check(ctx)
        finished = !!batch.frames
        phase = 'issued'
        deadline(budget.progress())
        return reply({ seq:turn++, ...batch })
      }
      if (runner) check(finished, 'invalid-task')
      const witnessing = privateProof && req.url === '/checkpoint'
      active(!write ? 'bound' : privateProof && !witnessing ? 'witnessed' : 'issued')
      check(witnessing || req.url === '/complete', 'unexpected-bridge-message')
      phase = 'confirming'
      step('confirm')
      if (split) {
        const frames = (plan.derive ? data.result?.draft : data.result)?.frames
        check(images.length === request.frameIds.length && Array.isArray(frames) &&
          frames.length === images.length, 'invalid-draft-frames')
        // The observer's protected page and references have their own cap.
        // Apply the same full draft ceiling as the unsplit reader below.
        if (data.state?.referenceImages) siblingImageBytes(data.state.referenceImages)
        for (const [i, frame] of frames.entries()) {
          check(frame.id === request.frameIds[i] && frame.png === null, 'invalid-draft-frames')
          frame.png = images[i]
        }
        check(jsonSize(plan.derive ? data.result.draft : data.result) <= limits.frame, 'payload-too-large')
      }
      const discovery = !write && plan.action === 'explore' && request.discover === true
      if (discovery && data.result?.missing !== undefined) {
        check(equal(data.result, { missing: true }), 'invalid-creation')
      } else if (source || discovery) validateCreation(plan, data.result)
      if (revision && write) {
        check(equal(data.result, expectedRevision(plan.edit)), 'edit-unconfirmed')
      }
      if (promotion && write) {
        const { destination, copies } = data.result
        check(destination?.name === plan.destination.name &&
          (plan.destination.create || destination.id === plan.destination.id) && Array.isArray(copies) &&
          equal(copies.map(c => c.source), plan.picks.map(p => p.source)) &&
          copies.every(c => /^\d+:\d+$/.test(c.copy)) && new Set(copies.map(c => c.copy)).size === copies.length,
        'promotion-unconfirmed')
      }
      if (witnessing) {
        // The writer has finished, but no postcondition has been verified.
        // Persist the identity before exporting the potentially large page.
        check(Object.keys(data).length === 1 && data.result, 'draft-checkpoint-invalid')
        if (link) link.check(ctx)
        else if (!detached) await desktop.checkContext()
        active('confirming')
        retainCheckpoint(ctx, data.result)
        checkpointResult = data.result
        phase = 'witnessed'
        step('capture-result')
        deadline(budget.begin(pinned))
        return reply({ retained: true })
      }
      if (privateProof) check(equal(checkpointResult, data.result), 'draft-checkpoint-invalid')
      if (pinned) expandSiblings(pinned, data.state?.append)
      if (write) check(equal(data.state?.index?.pages?.slice(0, writerPages.length), writerPages), 'index-changed')
      let snapshot
      if (link && !write && request?.observe) {
        check(data.state === null && plan.action === 'explore', 'invalid-task')
      } else if (request?.observedFrame) {
        check(!write && plan.binding && plan.appendTo && plan.derive &&
          !data.state.append?.marker && data.result.pageId === plan.appendTo &&
          equal(data.result.order,[request.observedFrame]), 'draft-checkpoint-invalid')
        const prior = read(join(dir, 'siblings.json'))
        check(prior.images.every((png,i) => !png || data.state.append.images?.[i]), 'destination-changed')
        checkState(ctx, data.state, plan.appendTo, undefined, undefined,
          { members:[request.observedFrame], order:[request.observedFrame] })
      } else snapshot = checkState(ctx, data.state, source || discovery ? data.result.pageId : request.pageId,
        promotion ? data.result.destination : undefined,
        !write && plan.action === 'explore' ? (discovery && !data.result.missing
          ? { pageId: data.result.pageId, frameIds: data.result.frameIds } : request) : undefined, data.result)
      if (link && request?.baseline && plan.appendTo) {
        checkAdmission(data.state, true)
        check(snapshot, 'stale-baseline')
        if (link.appendPin) {
          check(link.appendPin.operation === plan.operation, 'stale-baseline')
          sameSiblings(link.appendPin.snapshot, snapshot, 'stale-baseline')
        } else link.appendPin = { operation:plan.operation, snapshot }
        link.appendPin.measuredMs = Math.max(link.appendPin.measuredMs ?? 0, budget.elapsed())
      }
      if (revision || promotion) {
        const view = write ? data.view : promotion ? data.result.source.view : data.result.view
        check(data.state.index.pages.some(page => page.id === view?.page), 'invalid-view')
      }
      if (link) link.check(ctx)
      else if (!detached) await desktop.checkContext()
      active('confirming')
      if (write && (revision || promotion)) recordWriterView(ctx, data.result, data.view)
      if (write) once(dir, promotion ? 'promoted.json' : revision ? 'changed.json' : 'created.json', data.result)
      if (discovery && data.result.missing && request.checkpoint) {
        // Only this host-checked read can supply a negative witness. A writer
        // reply, a timeout and a missing marker can never create it.
        const index = checkedIndex(ctx, data.state.index)
        ctx.absence = { missing: true, checkpoint: request.checkpoint,
          index: digest(JSON.stringify(index)),
          reference: data.state.reference === null ? null : digest(JSON.stringify(data.state.reference)) }
      }
      if (link) link.complete()
      phase = 'complete'
      reply({})
      outcome.resolve(data.result)
    } catch (e) {
      if (!res.headersSent) res.writeHead(409).end()
      fail(e)
    }
  }
  const server = link ? link.listen(receive, fail) : await listen(receive, number)
  function task() {
    const additions = [], roundBatches = []
    const ids = request?.observe ? [] : roundBases(ctx,
      !plan.appendTo && plan.action === 'explore' && request ? additions : undefined, roundBatches)
    for (const batch of ctx.history?.batches ?? []) {
      if (!roundBatches.some(item => item.operation === batch.operation)) roundBatches.push(batch)
    }
    return { ...(roundBatches.length && { roundBatches }), ...(additions.length && { additions }), ...(plan.appendTo && { appendTo:plan.appendTo }), basePageId: ctx.index.pageId ?? null, ...(ids.length && { roundBaseIds: ids }), title: plan.title, page: plan.page, referenceId: plan.referenceId,
      ...(plan.derive && { derive: true }),
      ...(plan.sources && { sourceIds: plan.sources.map(pin => pin.target) }),
      operation: plan.operation, url: server.url, ticket, proof,
      ...(deferred && { preflight: true }),
      ...(source ? { options: plan.options, ...(paths.binding && { browser: true }) } : { request }),
      ...(revision ? { parentOperation: plan.parentOperation, ...(write ? { edit: plan.edit } : {}) } : {}),
      ...(promotion ? { parentOperation: plan.parentOperation, destination: plan.destination,
        ...(write ? { picks: plan.picks } : {}) } : {}) }
  }
  try {
    signal?.addEventListener('abort', abort, { once: true })
    signal?.throwIfAborted()
    if (link) {
      link.check(ctx)
      if (source && link.documentResident) {
        const { createRuntime } = await import('./recipe-runtime.mjs')
        runner = await createRuntime(source, plan.options,
          plan.sources?.map(pin => pin.target) ?? (plan.referenceId ? [plan.referenceId] : []), !!plan.derive)
        signal?.throwIfAborted()
      }
      phase = 'bound'
      step(write ? 'wait-for-task' : 'observe')
      const pin = link.appendPin?.operation === plan.operation ? link.appendPin : undefined
      deadline(budget.begin(pin?.snapshot, pin?.measuredMs))
      await link.submit(task())
      if (split) link.progress(0, request.frameIds.length)
      return await outcome.promise
    }
    step('launch')
    desktop = await driver.launch({
      title: plan.title, manifest: paths.manifest, command: 'Pair', write, signal: cancel.signal,
      ...(backgroundKey && { backgroundKey }),
      onReady({ documentKey }) {
        active('opening')
        step('stage-entry')
        check(['unavailable', 'unverified'].includes(documentKey), 'document-mismatch')
        staged = stageAuthor(paths, bundle(task(), source, !!paths.binding))
        phase = 'armed'
        step('wait-for-claim')
        deadline(35000)
        if (!write && staged.assertCurrent) return () => {
          active('armed')
          staged.assertCurrent()
        }
      }
    })
    started.resolve()
    desktop.closed.then(() => {
      if (!detached && phase !== 'closed') fail(new Error('desktop-context-lost'))
    }, fail)
    return await outcome.promise
  } catch (e) {
    throw error ?? e
  } finally {
    clearTimeout(timer)
    runner?.close()
    if (phase === 'complete') step('cleanup')
    phase = 'closed'
    signal?.removeEventListener('abort', abort)
    started.reject(new Error('not-launched'))
    approval.abort()
    try {
      try { staged?.reset() } finally { await server.close() }
    } finally {
      if (desktop && !detached) {
        desktop.close()
        try { await desktop.closed } finally { cancel.abort() }
      } else cancel.abort()
    }
  }
}
