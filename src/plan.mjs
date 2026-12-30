import { readFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { win32, join } from 'node:path'
import { readPrivate, writePrivate } from './private-platform.mjs'
import { randomUUID } from 'node:crypto'
import { Script } from 'node:vm'
import { isDeepStrictEqual as equal } from 'node:util'
import { digest, privateDir, read, ready, receiptPaths, stamp, uuid } from './local.mjs'
import { proof as browserProof } from './browser-proof.mjs'
import { check, validate } from './commands.mjs'
import { checkBinding, validKey } from './browser-home.mjs'
import { automaticAuthorization } from './authorization.mjs'
import { verify } from './verify.mjs'
import { derivationPins } from './derive-proof.mjs'
import { nonExecution } from './non-execution.mjs'
import { compilePrint } from './print-recipe.mjs'

export { read, stamp, uuid }
const hash = value => digest(JSON.stringify(value))

export function once(dir, name, value) {
  check(typeof name === 'string' && /^[a-z0-9][a-z0-9.-]*$/i.test(name), 'unsafe-private-path')
  const file = join(dir, name)
  const bytes = typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2) + '\n'
  try { writePrivate(file, bytes, name === 'issued.json') }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('operation-already-used')
    throw error
  }
  check(digest(readPrivate(file)) === digest(bytes), 'record-readback-failed')
}

// A receipt can be inspected while the paired reader owns the staged bridge.
// Read only this private receipt and verify the actual bytes, including whitespace.
export function verifiedRead(base, id, kinds) {
  check(uuid(id), 'invalid-receipt')
  const parent = privateDir(join(base, 'reads'))
  const dir = privateDir(join(parent, id))
  const record = read(join(dir, 'receipt.json'))
  check(record.id === id && kinds.includes(record.request?.kind) && record.documentWrites === 0 &&
    uuid(record.session) && Number.isSafeInteger(record.read) && record.read > 0, 'invalid-reference')
  const { browser, instance, binding } = record
  check(record.backend === undefined || record.backend === (browser ? 'browser' : 'desktop'), 'invalid-reference')
  if (browser !== undefined) {
    check(browser?.backend === 'browser' && uuid(browser.workspace) && validKey(browser.fileKey) &&
      Object.keys(browser).length === 3 && ['browser-key', 'paired-instance'].includes(binding) &&
      typeof instance === 'string' && instance.length > 0, 'invalid-reference')
  } else check(instance === undefined && ['paired-instance', 'desktop-key', 'plugin-key'].includes(binding),
    'invalid-reference')
  function bytes(name) {
    const path = join(dir, name)
    const file = record.files?.[name]
    const value = readPrivate(path, 'invalid-reference', 32 * 1024 * 1024)
    check(value.length === file?.bytes && file.sha256 === digest(value), 'invalid-reference')
    return value
  }
  const data = JSON.parse(bytes('data.json'))
  verify(record.request, record.request.kind === 'render'
    ? { ...data, png: bytes('render.png').toString('base64') } : data)
  return { record, data }
}

export function sourcePins(reference) {
  return reference.sources.map(entry => ({
    target: entry.target, path: entry.path, layerCount: entry.layers.length, sha256: hash(entry)
  }))
}

// Let follow-up agents locate the original evidence without loading every
// protected layer or including document names in the general journal index.
export function sourceSummary(plan) {
  if (!plan.sources) return undefined
  return { receipt: plan.reference, sha256: plan.referenceHash,
    targets: plan.sources.map(pin => pin.target) }
}

// Recipe code runs only in the trusted writer plugin, never during preview or review.
// The input module exports a single standalone async function. Helpers can live inside it.
export function recipe(path) {
  const bytes = readFileSync(path)
  check(bytes.length > 0 && bytes.length <= 1024 * 1024, 'invalid-recipe-size')
  if (/(?:^|[/\\])print-[0-9a-f]{64}\.json$/.test(path)) return compilePrint(path,bytes)
  const text = bytes.toString('utf8')
  const match = text.match(/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*export\s+(async\s+function\s+[a-zA-Z_$][\w$]*\s*\([\s\S]*)$/)
  check(match, 'expected-standalone-recipe')
  const source = match[1].trim().replace(/;$/, '')
  // Check both the declaration and expression grammar. A comma expression
  // may be a valid expression while violating the one-declaration contract.
  try {
    new Script(source)
    new Script('(' + source + '\n)')
  } catch { throw new Error('invalid-recipe-syntax') }
  return { source, sha256: digest(bytes) }
}

export function validateExplore({ title, page, appendTo, options = {} }) {
  validate({ action: 'pair', target: { title } })
  if (appendTo !== undefined) {
    check(typeof appendTo === 'string' && /^\d+:\d+$/.test(appendTo), 'invalid-destination')
  }
  if (appendTo === undefined || page !== undefined) check(typeof page === 'string' && page.trim() === page && page.length > 0 && page.length <= 160 &&
    !/[\x00-\x1f\x7f]/.test(page), 'invalid-page-name')
  check(options && Object.getPrototypeOf(options) === Object.prototype &&
    Buffer.byteLength(JSON.stringify(options)) < 65536, 'invalid-recipe-options')
}

function baselines({ base, binding }, { index, reference, blank, page, title, derive, appendTo, independentPage }) {
  check(derive === undefined || (derive === true && !blank), 'invalid-reference-mode')
  const a = verifiedRead(base, index, ['index'])
  checkBinding(a.record.browser, binding)
  if (binding) check(a.record.titleHash === digest(title), 'unrelated-reference')
  let b = null
  let sources
  if (independentPage !== undefined) {
    // Capture returns blank:true whenever no layer was requested. The
    // proposal records a different promise, bound to the actual file index.
    check(independentPage === true && !appendTo && !derive &&
      ((blank === true && reference === undefined) || (blank === undefined && reference === null)),
      'invalid-reference-mode')
    check((binding || a.record.documentHash) && a.record.titleHash === digest(title), 'unrelated-reference')
  } else if (blank || (appendTo && reference === null)) {
    // An index describes only the current page's children. Multiple pages
    // can never establish a blank file, even if the active page is empty.
    if (!appendTo) check(a.data.pages.length === 1 && !a.data.children.length, 'document-not-blank')
  } else {
    check(reference != null, 'missing-reference')
    b = verifiedRead(base, reference, ['layers', 'sources'])
    checkBinding(b.record.browser, binding)
    check(a.record.session === b.record.session && a.record.read < b.record.read &&
      a.record.documentHash === b.record.documentHash && a.record.binding === b.record.binding && (!binding || (a.record.instance === b.record.instance &&
        a.record.titleHash === b.record.titleHash)), 'unrelated-reference')
    check(b.record.request.native === derive && (!derive || b.data.kind === 'sources'), 'invalid-reference-mode')
    if (derive) derivationPins(b.data)
    if (b.data.kind === 'sources') {
      // The current page index identifies its own roots and all page ordinals.
      // Paths on other pages come from the same bound, ordered observation.
      check(a.record.titleHash === digest(title) && b.record.titleHash === a.record.titleHash,
        'unrelated-reference')
      sources = sourcePins(b.data)
      for (const { path: [owner, top] } of sources) {
        const page = a.data.pages[owner.index]
        check(page && page.id === owner.id && page.name === owner.name, 'unrelated-reference')
        if (owner.id === a.data.pageId) {
          const item = a.data.children[top.index]
          check(item && item.id === top.id && item.name === top.name && item.type === top.type, 'unrelated-reference')
        }
      }
    } else check(a.data.children.some(child => child.id === b.data.target), 'unrelated-reference')
  }
  if (appendTo) {
    const target = a.data.pages.find(p => p.id === appendTo)
    check(target && (page === undefined || page === target.name), 'invalid-destination')
  } else check(!a.data.pages.some(p => p.name === page), 'destination-exists')
  // Pin the original read session and editor instance without requiring a
  // future read-only observer to reuse the original browser context.
  if (a.record.documentHash !== undefined) check(!binding && /^[0-9a-f]{64}$/.test(a.record.documentHash) &&
    a.record.titleHash === digest(title), 'unrelated-reference')
  return { documentHash:a.record.documentHash, index: a.data, reference: b?.data ?? null, sources,
    ...(binding && { readEvidenceHash: hash([a.record, b?.record ?? null]) }) }
}

// Resolve the exact input trees for a proposed extension during a scoped
// hold. Reuse the checked read session and index, without staging the bridge.
export function appendDependencies(base, plan) {
  check(plan.action === 'explore' && plan.effect === 'append-draft-frames' && /^\d+:\d+$/.test(plan.appendTo) &&
    plan.blank === undefined && !!(plan.binding || plan.documentHash), 'write-unresolved')
  const data = baselines({ base, binding:plan.binding }, plan)
  const { reference, sources } = data
  check(plan.documentHash === data.documentHash && data.readEvidenceHash === plan.readEvidenceHash &&
    hash(data.index) === plan.indexHash && equal(sources, plan.sources) &&
    plan.referenceId === (sources?.[0].target ?? reference?.target ?? null) &&
    (reference ? hash(reference) : null) === plan.referenceHash, 'write-unresolved')
  const trees = reference === null ? [] : reference.kind === 'sources' ? reference.sources : [reference]
  return trees.flatMap(tree => tree.layers.flatMap(n => n.mainComponentId ? [n.id, n.mainComponentId] : [n.id]))
}

export function preview(root, input, operation = randomUUID()) {
  check(uuid(operation), 'invalid-operation')
  const { title, page, index, reference, options = {}, blank = false } = input
  validateExplore(input)
  check(typeof blank === 'boolean' && (!blank || (reference === undefined && input['from-node'] === undefined &&
    input.referenceId === undefined && input.referenceHash === undefined && input.sources === undefined)), 'conflicting-reference')
  const paths = receiptPaths(root)
  const { base, binding } = paths
  if (input.binding !== undefined) checkBinding(input.binding, binding)
  const data = baselines(paths, input)
  const recipeHash = recipe(input.recipe).sha256
  if (input.expectedRecipeHash !== undefined) check(input.expectedRecipeHash === recipeHash, 'recipe-changed')
  const plan = {
    version: 1, action: 'explore', operation, title, index,
    ...(input.appendTo ? { appendTo: input.appendTo, page: data.index.pages.find(p => p.id === input.appendTo).name } : { page }),
    ...(data.documentHash && { documentHash:data.documentHash }),
    ...(binding && { binding, readEvidenceHash: data.readEvidenceHash }),
    ...(input.independentPage ? { independentPage:true, reference:null } :
      blank ? { ...(input.appendTo ? {} : { blank:true }), reference:null } : { reference }),
    ...(input.derive && { derive: true }),
    ...(data.sources ? { sources: data.sources } : {}),
    referenceId: data.sources?.[0].target ?? data.reference?.target ?? null, indexHash: hash(data.index),
    referenceHash: blank ? null : hash(data.reference),
    recipeHash, options, effect: input.appendTo ? 'append-draft-frames' : 'create-one-new-draft-page',
    expiresAt: new Date(Date.now() + 15 * 60000).toISOString()
  }
  const parent = privateDir(join(base, 'operations'), true)
  const dir = join(parent, plan.operation)
  mkdirSync(dir, { mode: 0o700 })
  const result = { plan, digest: hash(plan) }
  once(dir, 'plan.json', result)
  return result
}

export function validReferenceMode(plan) {
  if (plan.independentPage !== undefined && (plan.independentPage !== true || plan.reference !== null ||
    plan.appendTo !== undefined || plan.effect !== 'create-one-new-draft-page' ||
    !(plan.binding || plan.documentHash))) return false
  if (plan.reference !== null) return plan.blank === undefined && uuid(plan.reference)
  return (plan.appendTo || plan.independentPage ? plan.blank === undefined : plan.blank === true) &&
    plan.referenceId === null && plan.referenceHash === null && plan.sources === undefined && plan.derive === undefined
}

export function loadPlan(root, operation, resolvePaths = ready) {
  check(uuid(operation), 'invalid-operation')
  const paths = resolvePaths(root)
  const dir = privateDir(join(privateDir(join(paths.base, 'operations')), operation))
  const { plan, digest } = read(join(dir, 'plan.json'))
  check(plan.operation === operation && plan.action === 'explore' && plan.version === 1 &&
    hash(plan) === digest, 'plan-changed')
  checkBinding(plan.binding, paths.binding)
  validateExplore(plan)
  check(plan.effect === (plan.appendTo ? 'append-draft-frames' : 'create-one-new-draft-page'), 'plan-changed')
  check(validReferenceMode(plan),
  'plan-changed')
  const { index, reference, sources, readEvidenceHash, documentHash } = baselines(paths, plan)
  check(documentHash === plan.documentHash, 'document-mismatch')
  check(readEvidenceHash === plan.readEvidenceHash && hash(index) === plan.indexHash &&
    equal(sources, plan.sources) && (plan.reference === null ||
    ((sources?.[0].target ?? reference.target) === plan.referenceId && hash(reference) === plan.referenceHash)),
  'reference-changed')
  const { registered, copies } = promotionHistory(paths, operation)
  // Derived actions replace plan with their own proposal. Keep the verified
  // exploration's binding available when comparing later document rounds.
  return { paths, dir, plan, digest, index, reference, registered, copies, ...(documentHash && { documentHash }) }
}

// Both the journal entry and the independent observer's receipt must be
// present and consistent before a previously issued attempt is resolved.
export function promotionReceipt(dir, plan, digest) {
  const report = read(join(dir, 'verified.json'))
  checkBinding(report.binding, plan.binding)
  check(report.status === 'verified' && report.operation === plan.operation && report.digest === digest &&
    report.parentOperation === plan.parentOperation && report.from === plan.from &&
    report.baseline === plan.baseline && report.destination?.name === plan.destination.name &&
    /^\d+:\d+$/.test(report.destination.id) && (plan.destination.create || report.destination.id === plan.destination.id) &&
    report.copies?.length === plan.picks.length && report.copies.every((c, i) =>
      c.source === plan.picks[i].source && /^\d+:\d+$/.test(c.copy)) &&
    typeof report.directory === 'string', 'invalid-promotion-history')
  // Direct status and destination registration must require the same witness
  // as the journal, including when confirmation was lost and no ack exists.
  if (plan.binding) {
    browserProof(dir, plan, read(join(dir, 'issued.json')), {
      destination: report.destination,
      copies: report.copies.map(({ source, copy }) => ({ source, copy }))
    })
  }
  const name = win32.basename(report.directory)
  check(name.startsWith('after-') && uuid(name.slice(6)), 'invalid-promotion-history')
  const after = privateDir(join(dir, name))
  check(hash(read(join(after, 'verified.json'))) === hash(report) &&
    hash(read(join(after, 'files.json'))) === report.afterHash, 'invalid-promotion-history')
  return report
}

// This registry is local to one exploration. Other owners must prove
// their own creation and append history in rounds.mjs.
export function promotionHistory(paths, parentOperation) {
  const folder = join(paths.base, 'promotions')
  const registered = [], unresolved = [], copies = []
  if (!existsSync(folder)) return { registered, unresolved, copies }
  const entries = []
  for (const id of readdirSync(privateDir(folder)).filter(uuid)) {
    const dir = privateDir(join(folder, id))
    if (!existsSync(join(dir, 'issued.json'))) continue
    const { plan, digest } = read(join(dir, 'plan.json'))
    check(hash(plan) === digest && plan.operation === id && plan.action === 'promote', 'plan-changed')
    if (plan.parentOperation !== parentOperation) continue
    checkBinding(plan.binding, paths.binding)
    if (nonExecution(dir, plan)) continue
    if (!existsSync(join(dir, 'verified.json'))) {
      unresolved.push(id)
      continue
    }
    const report = promotionReceipt(dir, plan, digest)
    if (!plan.destination.create) {
      copies.push({ operation:id, parentDigest:plan.parentDigest, destination:plan.destination,
        children:report.copies.map(({ copy }, i) => ({ id:copy, name:plan.picks[i].name, type:'FRAME' })) })
      continue
    }
    entries.push({ prior: plan.registered, page: report.destination })
  }
  for (const entry of entries.sort((a, b) => a.prior.length - b.prior.length)) {
    check(hash(entry.prior) === hash(registered), 'invalid-promotion-history')
    registered.push({ id: entry.page.id, name: entry.page.name })
  }
  return { registered, unresolved, copies }
}

export function checkGrant(ctx, grant, transport) {
  const automatic = grant && Object.hasOwn(grant, 'authorization')
  check(grant && Object.getPrototypeOf(grant) === Object.prototype &&
    grant.operation === ctx.plan.operation && grant.approve === ctx.digest &&
    Object.keys(grant).length === (automatic ? 3 : 2) &&
    (!automatic || typeof grant.authorization === 'string'), 'independent-approval-required')
  const policy = automatic
    ? automaticAuthorization(ctx.paths.base, ctx.plan, transport, grant.authorization)
    : { mode: 'manual' }
  const until = Math.min(Date.parse(ctx.plan.expiresAt), policy.until ?? Infinity)
  check(Date.now() < until, 'approval-expired')
  return { mode: policy.mode, until }
}
