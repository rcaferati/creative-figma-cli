import { roundStamps } from './rounds.mjs'
import { inspect } from './once.mjs'
import { idleRequests } from './idle.mjs'
import { readers } from './readers.mjs'
import { capture, revise } from './revise.mjs'
import { inspectPromotion, readPromotion, promote } from './promote.mjs'

// Only the fixed functions below are staged. The host can send data for a
// single task at a time, never a recipe or the implementation of a task.
async function author(figma, config, validate, observe, inspectDrafts, inspect, capture, revise,
  inspectPromotion, readPromotion, promote, idleRequests, roundStamps, transport) {
  let stage = 'context'
  let notice, task
  const step = name => { stage = name }
  const used = new Set([config.ticket, config.proof])
  const writes = new Set()
  async function post(channel, route, body) {
    const response = await fetch(channel.url + '/' + route, {
      method: 'POST', cache: 'no-store', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Creative-Figma': channel.ticket }
    })
    if (!response.ok) throw Error('refused')
    const reply = await response.json()
    if (reply.proof !== channel.proof) throw Error('unknown-host')
    return reply
  }
  try {
    const key = () => { try { return figma.fileKey || '' } catch { return '' } }
    function view() {
      const v = figma.viewport
      return JSON.stringify([key(), figma.root.id, figma.currentPage.id,
        figma.currentPage.selection.map(n => n.id), v.center, v.zoom, v.bounds])
    }
    const initial = view()
    function check() {
      if ((transport ? !transport.valid() : figma.command !== 'pair') || figma.editorType !== 'figma' || figma.root.name !== config.title ||
          figma.currentPage.id !== config.basePageId || view() !== initial) throw Error('context-changed')
      const draft = figma.root.children.find(p => p.id === config.pageId)
      if (!draft || draft.removed || draft.type !== 'PAGE' || draft.name !== config.page ||
          draft.id === config.basePageId ||
          (check?.tags ? check.tags.read(draft, 'creative-figma-operation') : draft.getPluginData('creative-figma-operation')) !== config.parentOperation) throw Error('wrong-draft')
    }
    async function snapshot() {
      check()
      const request = config.sourceIds ? { kind: 'sources', targets: config.sourceIds }
        : { kind: 'layers', target: config.referenceId }
      if (config.derive) request.native = true
      const reference = config.referenceId === null ? null : await observe(figma, request)
      const index = await observe(figma, { kind: 'index' })
      check()
      return { reference, index, rounds: roundStamps(figma, check) }
    }
    async function run(job) {
      const kind = validate(config, job)
      check()
      // Readers receive only scope, with fresh captures and no write callback.
      const scope = { request: job.request, page: config.page, referenceId: config.referenceId,
        sourceIds: config.sourceIds, derive: config.derive,
        operation: job.operation, parentOperation: job.parentOperation }
      if (kind === 'review') {
        // Recovered reviews discover IDs from the completion marker. Verify
        // those IDs against the pairing before any layer reads or exports.
        return inspect(figma, scope, undefined, undefined, check, (editor, request) => {
          check()
          if (request.pageId !== config.pageId ||
              JSON.stringify(request.frameIds) !== JSON.stringify(config.frameIds)) throw Error('wrong-draft')
          return inspectDrafts(editor, request)
        })
      }
      if (kind === 'capture') return capture(figma, scope, check, observe, inspectDrafts)
      if (kind === 'readPromotion') {
        scope.destination = job.destination
        return readPromotion(figma, scope, check, inspectPromotion, capture, observe, inspectDrafts)
      }
      if (writes.has(job.operation)) throw Error('invalid-task')
      writes.add(job.operation)
      async function authorize(route, data) {
        check()
        if (route !== 'authorize') throw Error('invalid-task')
        const permit = await post(task, route, data)
        check()
        if (permit.operation !== job.operation || !Number.isFinite(permit.deadline)) throw Error('stale-baseline')
        return permit
      }
      if (kind === 'revise') return revise(figma, job, snapshot, authorize, check, step, capture, observe, inspectDrafts)
      if (kind === 'promote') {
        return promote(figma, job, snapshot, authorize, check, step, inspectPromotion, capture, observe, inspectDrafts)
      }
      throw Error('invalid-task')
    }
    if (transport) {
      check.tags = transport.tags
      check.fonts = transport.fonts
      check.fontFailure = transport.fontFailure
    }
    check()
    step('claim')
    const claim = await post(config, 'claim', {})
    if (typeof claim.code !== 'string' || !/^\d{8}$/.test(claim.code)) throw Error('invalid-code')
    step('pair')
    check()
    if (!transport) notice = figma.notify('Creative Figma Bridge · ' + claim.code, { timeout: 60000 })
    const bound = await post(config, 'bind', {})
    if (bound.accept !== true) throw Error('refused')
    const receive = idleRequests(config, bound.continuation, check)
    if (notice) notice.cancel()
    notice = null
    for (;;) {
      step('wait-for-task')
      check()
      const next = await receive()
      check()
      if (Object.keys(next).length !== 2) throw Error('invalid-task')
      if (next.renew === true) continue
      if (next.stop === true) {
        await post(config, 'stopped', {})
        return
      }
      if ('challenge' in next) {
        const challenge = next.challenge
        if (typeof challenge !== 'string' || !/^[0-9a-f]{64}$/.test(challenge) || used.has(challenge)) {
          throw Error('invalid-task')
        }
        used.add(challenge)
        check()
        const receipt = await post(config, 'pulse', { challenge })
        if (Object.keys(receipt).length !== 1) throw Error('invalid-task')
        continue
      }
      const job = next.job
      // Authenticate the task channel before sending even a failure to it.
      if (!job || job.url !== config.url + '/task' || job.ticket === job.proof ||
          [job.ticket, job.proof].some(s => typeof s !== 'string' || !s || used.has(s))) throw Error('invalid-task')
      used.add(job.ticket)
      used.add(job.proof)
      task = { url: job.url, ticket: job.ticket, proof: job.proof }
      step('observe')
      const result = await run(job)
      step('capture-result')
      const state = await snapshot()
      check()
      step('confirm')
      if (transport && job.picks) {
        await post(task, 'checkpoint', { result, state })
        check()
      }
      await post(task, 'complete', { result, state })
      task = null
    }
  } catch (error) {
    const reasons = ['browser-font-unavailable', 'context-changed', 'wrong-draft', 'draft-changed', 'stale-baseline', 'payload-too-large',
      'stale-target', 'locked-target', 'unsafe-target', 'invalid-destination', 'destination-changed',
      'destination-exists', 'placement-failed', 'draft-ambiguous', 'draft-checkpoint-missing', 'draft-checkpoint-invalid']
    let reason = 'plugin-task-failed'
    try {
      const message = error.message
      if (reasons.includes(message)) reason = message
    } catch {}
    try { await post(task || config, 'blocked', { reason, stage }) } catch {}
  } finally {
    try { if (notice) notice.cancel() } finally { if (!transport) figma.closePlugin() }
  }
}

// Match the fixed one-shot job shapes. Reject mixed roles and all
// other task types before handing any request to the Figma API.
function validate(config, job) {
  function ensure(ok) { if (!ok) throw Error('invalid-task') }
  function fields(value, required, optional = []) {
    ensure(value && typeof value === 'object' && !Array.isArray(value))
    const keys = Object.keys(value)
    ensure(required.every(k => keys.includes(k)) && keys.every(k => required.includes(k) || optional.includes(k)))
  }
  fields(job, ['url', 'ticket', 'proof', 'title', 'page', 'referenceId', 'operation', 'request'],
    ['parentOperation', 'destination', 'picks', 'edit', 'sourceIds', 'derive'])
  ensure(job.derive === config.derive)
  ensure(JSON.stringify(job.sourceIds) === JSON.stringify(config.sourceIds))
  ensure(job.title === config.title && job.page === config.page && job.referenceId === config.referenceId)
  const { parentOperation, operation, destination, picks, edit } = job
  if (parentOperation === undefined && job.request && job.request.discover === true) {
    fields(job.request, ['discover', 'checkpoint', 'reverse'])
    ensure(typeof job.request.checkpoint === 'string' && job.request.checkpoint && typeof job.request.reverse === 'boolean')
  } else {
    fields(job.request, ['pageId', 'frameIds'])
    ensure(job.request.pageId === config.pageId && JSON.stringify(job.request.frameIds) === JSON.stringify(config.frameIds))
  }
  if (parentOperation === undefined) {
    ensure(operation === config.parentOperation && destination === undefined && picks === undefined && edit === undefined)
    return 'review'
  }
  ensure(parentOperation === config.parentOperation && typeof operation === 'string' &&
    operation.length && operation !== parentOperation)
  if (destination !== undefined) {
    ensure(edit === undefined)
    fields(destination, ['create', 'id', 'name'], ['hash', 'order'])
    const { name, create, id } = destination
    ensure(typeof name === 'string' && (create === true ? id === null && name.trim() && name !== config.page :
      create === false && typeof id === 'string' && /^\d+:\d+$/.test(id) && id !== config.basePageId && id !== config.pageId))
    if (picks === undefined) return 'readPromotion'
    ensure(Array.isArray(picks) && picks.length && picks.length <= config.frameIds.length)
    for (const pick of picks) {
      fields(pick, ['source', 'x', 'y'], ['name', 'width', 'height', 'layerHash', 'pngHash'])
      ensure(config.frameIds.includes(pick.source) && Number.isSafeInteger(pick.x) &&
        Math.abs(pick.x) < 1000000 && pick.y === 0)
    }
    ensure(new Set(picks.map(p => p.source)).size === picks.length)
    return 'promote'
  }
  ensure(picks === undefined)
  if (edit === undefined) return 'capture'
  const coordinated = Array.isArray(edit)
  const edits = coordinated ? edit : [edit]
  ensure(edits.length && edits.length <= 64)
  const keys = new Set(), targets = new Map()
  const required = ['frame', 'node', 'type', 'property', 'before', 'value', 'path']
  const metadata = ['name', 'dependencies']
  for (const change of edits) {
    fields(change, coordinated ? required.concat(metadata) : required, coordinated ? [] : metadata)
    const { frame, node, type, property, before, value, path, name, dependencies } = change
    ensure(config.frameIds.includes(frame) && Array.isArray(path) && path.length > 1 && path[0] === node &&
      path[path.length - 1] === frame && node !== frame && value !== before)
    const leaf = ['TEXT', 'RECTANGLE', 'ELLIPSE', 'POLYGON', 'STAR', 'VECTOR'].includes(type)
    if (coordinated) {
      ensure(typeof name === 'string' && typeof dependencies === 'string' && /^[0-9a-f]{64}$/.test(dependencies))
      ensure(path.length <= 10000 && path.every(id => typeof id === 'string' && id.length <= 512 &&
        /^\d+:\d+$/.test(id)) && new Set(path).size === path.length)
      ensure(!path.slice(0, -1).some(id => config.frameIds.includes(id) || id === config.pageId))
      const identity = JSON.stringify([path, type, name, dependencies])
      ensure(!targets.has(node) || targets.get(node) === identity)
      targets.set(node, identity)
      ensure(typeof property === 'string' && !keys.has(node + '/' + property))
      keys.add(node + '/' + property)
    }
    if (property === 'characters') {
      ensure(type === 'TEXT' && typeof before === 'string' &&
        typeof value === 'string' && value.trim() && value.length <= 4096 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value))
    } else {
      ensure(Number.isFinite(before) && Number.isFinite(value))
      if (coordinated) ensure(Math.fround(value) === value)
      if (property === 'opacity') ensure(leaf && value > 0 && value <= 1 && (!coordinated || before > 0 && before <= 1))
      else {
        ensure(coordinated && value <= 1000000 && (leaf || type === 'FRAME'))
        if (property === 'width') ensure((type === 'RECTANGLE' || type === 'FRAME') && before > 0 && value >= Math.fround(0.01))
        else ensure((property === 'x' || property === 'y') && value >= 0)
      }
    }
  }
  for (const change of edits) ensure(!change.path.slice(1).some(id => targets.has(id)))
  return 'revise'
}

export function authorBundle({ url, ticket, proof, title, page, referenceId, sourceIds, derive, parentOperation, pageId, frameIds, basePageId }, browser = false) {
  const config = { url, ticket, proof, title, page, referenceId, sourceIds, derive, parentOperation, pageId, frameIds, basePageId }
  const data = JSON.stringify(JSON.stringify(config)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const { observe, inspectDrafts } = readers(browser)
  const functions = [validate, observe, inspectDrafts, inspect, capture, revise, inspectPromotion, readPromotion, promote, idleRequests, roundStamps]
  return '(' + author + ')(figma,JSON.parse(' + data + '),' + functions.join(',') + (browser ? ',transport' : '') + ')\n'
}
