import { stagedTransfer } from './transfer.mjs'
import { nativeRecipe } from './native-recipe.mjs'
import { roundStamps } from './rounds.mjs'
import { derivationTools } from './derive.mjs'
import { draw, inspect, appendEvidence, referenceImages } from './once.mjs'
import { idleRequests } from './idle.mjs'
import { statusPanel } from './panel.mjs'
import { readers } from './readers.mjs'
import { capture, revise } from './revise.mjs'
import { inspectPromotion, readPromotion, promote } from './promote.mjs'

// Only the fixed functions below are staged. The host can send data for a
// single task at a time, never a recipe or the implementation of a task.
async function author(figma, config, validate, observe, inspectDrafts, inspect, capture, revise,
  inspectPromotion, readPromotion, promote, idleRequests, roundStamps, create, panel, transfer, appendEvidence, referenceImages, transport) {
  let stage = 'context'
  let notice, task
  const step = name => { stage = name }
  const used = new Set([config.ticket, config.proof])
  const writes = new Set()
  function post(channel, route, value) {
    return transfer(route, value, (path, body) => send(channel, path, body))
  }
  async function send(channel, route, body) {
    const response = await fetch(channel.url + '/' + route, {
      method: 'POST', cache: 'no-store', body,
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
    // Never inherit a camera or selection from a previous task. Keep the
    // editor identity pinned even during long idle intervals.
    const originalKey = key()
    const identity = JSON.stringify([originalKey, figma.root.id])
    // A document resident targets explicit IDs. A user's ongoing navigation
    // is not a change to those IDs. Enable this only in the paired Desktop
    // runtime, never via a job field or the browser transport.
    const binding = config
    const multiRound = config.resident && config.documentResident === true
    const documentResident = !transport && multiRound
    if (documentResident) {
      check.documentResident = true
      const read = observe, inspectFrames = inspectDrafts
      observe = (f, request, fonts, guard, _, loaded) => read(f, request, fonts, guard, true, loaded)
      inspectDrafts = (f, request, guard, fonts, frame) => inspectFrames(f, request, guard, fonts, frame, true)
    }
    let initial = documentResident ? null : view()
    function check() {
      if ((transport ? !transport.valid() : figma.command !== 'pair') || figma.editorType !== 'figma' || figma.root.name !== config.title ||
          JSON.stringify([key(), figma.root.id]) !== identity ||
          (initial !== null && view() !== initial)) throw Error('context-changed')
      if (multiRound && !task) return
      if (!config.pageId && (config.fresh || config.discovery)) return
      const draft = figma.root.children.find(p => p.id === config.pageId)
      const tag = 'creative-figma-operation' + (config.appendTo ? '-' + config.parentOperation : '')
      if (!draft || draft.removed || draft.type !== 'PAGE' || draft.name !== config.page ||
          (config.appendTo ? draft.id !== config.appendTo : draft.id === config.basePageId) ||
          (check?.tags ? check.tags.read(draft, tag) : draft.getPluginData(tag)) !== config.parentOperation) throw Error('wrong-draft')
    }
    transfer.monitor(check, (route, value) => post(task, route, value))
    async function snapshot(onGuard, deferToDraw) {
      check()
      const request = config.sourceIds ? { kind: 'sources', targets: config.sourceIds }
        : { kind: 'layers', target: config.referenceId }
      if (config.derive) request.native = true
      const guards = []
      const pin = fn => guards.push(fn)
      const laterLoad = task.explore || onGuard || task.roundBatches || documentResident || task.roundBaseIds || config.basePageId !== figma.currentPage.id
      const reference = config.referenceId === null ? null : await observe(figma, request, undefined, laterLoad && pin)
      check()
      const index = await observe(figma, { kind: 'index', basePageId: config.basePageId }, undefined, (onGuard || task.roundBaseIds || task.roundBatches) && pin)
      check()
      const append = task.appendJob && await appendEvidence(figma, task.appendJob, observe, check, pin, !onGuard && task.previous)
      if (onGuard && task.appendJob?.options && append) task.previous = append
      const images = reference && task.explore
        ? await referenceImages(figma, reference, config.derive, observe, check, pin) : undefined
      const rounds = await roundStamps(figma, check, task.roundBaseIds, onGuard, task.roundBatches)
      check()
      if (!deferToDraw) for (const guard of guards) guard()
      if (onGuard) for (const guard of guards) onGuard(guard)
      if (check.afterRead) {
        check.afterRead()
        delete check.afterRead
      }
      return { reference, ...(images && { referenceImages:images }), index, rounds, ...(append && { append }) }
    }
    async function run(job) {
      const kind = validate(config, job)
      if (transport && kind === 'draw') job.browser = true
      check()
      display(['draw','revise','promote'].includes(kind) ? 'Editing' :
        ['review','capture','readPromotion'].includes(kind) ? 'Verifying' : 'Reading')
      // Readers receive only scope, with fresh captures and no write callback.
      if (kind === 'observe') {
        const data = await observe(figma, job.request.observe)
        check()
        if (config.bootstrap && !config.basePageId) {
          if (data.kind !== 'index') throw Error('invalid-task')
          config.basePageId = data.pageId
        }
        return data
      }
      if (kind === 'baseline') return {}
      const scope = { additions:job.additions, appendTo:config.appendTo, request: job.request, basePageId: config.basePageId, page: config.page, referenceId: config.referenceId,
        sourceIds: config.sourceIds, derive: config.derive,
        operation: job.operation, parentOperation: job.parentOperation }
      if (kind === 'review') {
        // Recovered reviews discover IDs from the completion marker. Verify
        // those IDs against the pairing before any layer reads or exports.
        return inspect(figma, scope, undefined, undefined, check, (editor, request, onGuard) => {
          check()
          if (transport && config.discovery && job.request.observedFrame) {
            return inspectDrafts(editor, request, onGuard)
          }
          if (config.discovery && !config.pageId) {
            config.pageId = request.pageId
            config.frameIds = request.frameIds
            check()
          }
          if (request.pageId !== config.pageId ||
              JSON.stringify(request.frameIds) !== JSON.stringify(config.frameIds)) throw Error('wrong-draft')
          // Avoid one enormous plugin fetch on a multi-board review. An
          // incomplete transfer never reaches the verification journal.
          const transfer = !transport && config.resident && job.request.frameIds?.length > 2
            ? async (id, png) => {
              check()
              const reply = await post(task, 'frame', { id, png })
              if (reply.accepted !== id) throw Error('invalid-task')
              check()
            } : undefined
          return inspectDrafts(editor, request, onGuard, undefined, transfer)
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
        if (route === 'refuse') return post(task, route, data)
        check()
        if (route !== 'authorize') throw Error('invalid-task')
        const permit = await post(task, route, data)
        // The writer checks context inside the pre-mutation refusal boundary.
        if (permit.operation !== job.operation || !Number.isFinite(permit.deadline)) throw Error('stale-baseline')
        return permit
      }
      if (kind === 'draw') {
        if (!create) throw Error('invalid-task')
        const args = [figma, job, snapshot, authorize, check, step]
        if (multiRound) args.push(data => post(task, 'recipe', data))
        const result = await create(...args)
        config.pageId = result.pageId
        config.frameIds = result.frameIds
        check()
        return result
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
    const pluginKey = transfer.keySignal(claim, originalKey)
    if (!transport && pluginKey !== 'mismatch') notice = figma.notify('Creative Figma Bridge · ' + claim.code, { timeout: 60000 })
    const bound = await post(config, 'bind', { pluginKey })
    if (pluginKey === 'mismatch' || bound.accept !== true) throw Error('refused')
    if (notice) notice.cancel()
    notice = null
    const display = panel ? panel(figma) : () => {}
    const receive = idleRequests(config, bound.continuation, check, display)
    serve: for (;;) {
      if (multiRound) config = binding
      display('Idle')
      if (config.resident) initial = null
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
      if (multiRound) {
        // Each authenticated task carries its own immutable journal scope.
        // Never merge caller data into the paired transport credentials.
        const round = job.round
        if (!round || typeof round.parentOperation !== 'string' || typeof round.page !== 'string' ||
            (round.pageId && (!Array.isArray(round.frameIds) || round.fresh))) throw Error('invalid-task')
        const { parentOperation, page, appendTo, basePageId, pageId, frameIds, referenceId, sourceIds,
          options, derive, fresh, bootstrap, discovery } = round
        config = { ...binding, parentOperation, page, appendTo, basePageId, pageId, frameIds, referenceId,
          sourceIds, options, derive, fresh, bootstrap, discovery }
        delete job.round
      }
      used.add(job.ticket)
      used.add(job.proof)
      initial = documentResident ? null : view()
      task = { url: job.url, ticket: job.ticket, proof: job.proof, roundBaseIds: job.roundBaseIds, roundBatches:job.roundBatches, explore: !job.parentOperation, appendJob: job.appendTo && job }
      let result, state
      for (let attempt = 0; ; attempt++) {
        try {
          step('observe')
          result = await run(job)
          if (transport && (job.picks || job.options)) {
            check()
            await post(task, 'checkpoint', { result })
            check()
          }
          if (job.edit || (!transport && (job.picks || job.options))) await post(task, 'captured', {})
          step('capture-result')
          state = job.request?.observe ? null : await snapshot()
          check()
          break
        } catch (error) {
          // Retry only a read that lost a stable view. Revalidate the editor
          // and discard the entire previous observation, including streamed
          // PNGs. Never repeat a recipe, an assignment or a promotion.
          if (documentResident || !config.resident || transport || !['review','capture','readPromotion','observe'].includes(validate(config, job)) ||
              !['context-changed','Operator view changed during draft inspection',
                'Document or view changed during read'].includes(error.message) || view() === initial) throw error
          initial = null
          check()
          delete check.afterRead
          result = state = undefined
          if (attempt >= 2) {
            // Keep the document binding for a future read. No partial
            // result or stale task handle survives this exchange.
            const response = await post(task, 'view-moved', {})
            if (response.discarded !== true) throw Error('invalid-task')
            task = null
            continue serve
          }
          if (job.parentOperation || job.appendTo || job.request.frameIds?.length > 2) {
            const reset = await post(task, 'discard-frames', { attempt:attempt + 1 })
            if (reset.discarded !== attempt + 1) throw Error('invalid-task')
          }
          await new Promise(resolve => setTimeout(resolve, attempt ? 900 : 300))
          check()
          initial = view()
        }
      }
      step('confirm')
      const payload = { result, state }
      if (job.edit || job.picks) {
        const v = figma.viewport
        payload.view = { page: figma.currentPage.id, selection: figma.currentPage.selection.map(n => n.id),
          center: v.center, zoom: v.zoom, bounds: v.bounds }
      }
      await post(task, 'complete', payload)
      task = null
    }
  } catch (error) {
    const reasons = ['index-changed', 'invalid-order', 'invalid-draft-frames', 'protected-reference', 'invalid-derivation', 'stale-source', 'placement-uncertain', 'browser-font-unavailable', 'context-changed', 'wrong-draft', 'draft-changed', 'stale-baseline', 'permit-expired', 'bridge-timeout', 'payload-too-large',
      'stale-target', 'locked-target', 'unsafe-target', 'invalid-destination', 'destination-changed', 'reference-changed',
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
  fields(job, ['url', 'ticket', 'proof', 'title', 'page', 'referenceId', 'operation', 'basePageId'],
    ['appendTo', 'additions', 'request', 'options', 'roundBaseIds', 'roundBatches', 'parentOperation', 'destination', 'picks', 'edit', 'sourceIds', 'derive'])
  if (job.additions) ensure(!job.appendTo && !job.parentOperation && !!job.request &&
    Array.isArray(job.additions) && job.additions.every(a => typeof a.operation === 'string' &&
      typeof a.checkpoint === 'string' && Array.isArray(a.members) && a.members.every(id => /^\d+:\d+$/.test(id))))
  if (job.roundBatches !== undefined) ensure(Array.isArray(job.roundBatches) && job.roundBatches.length <= 10000 &&
    job.roundBatches.every(b => b && /^\d+:\d+$/.test(b.pageId) && /^[a-f0-9-]{36}$/.test(b.operation)))
  if (job.roundBaseIds !== undefined) ensure(Array.isArray(job.roundBaseIds) && job.roundBaseIds.length <= 10000 &&
    job.roundBaseIds.every(id => typeof id === 'string' && /^\d+:\d+$/.test(id)) &&
    new Set(job.roundBaseIds).size === job.roundBaseIds.length)
  ensure(job.basePageId === (config.basePageId ?? null))
  ensure(job.derive === config.derive && job.appendTo === config.appendTo)
  ensure(JSON.stringify(job.sourceIds) === JSON.stringify(config.sourceIds))
  ensure(job.title === config.title && job.page === config.page && job.referenceId === config.referenceId)
  const { parentOperation, operation, destination, picks, edit } = job
  if (job.options !== undefined || job.request?.baseline || job.request?.observe) {
    ensure(!parentOperation && operation === config.parentOperation && destination === undefined &&
      picks === undefined && edit === undefined && config.resident)
    if (job.request?.observe) {
      fields(job.request, ['observe'])
      ensure(!('basePageId' in job.request.observe) && job.options === undefined && ['index','children','layers','sources','text','render'].includes(job.request.observe.kind))
      return 'observe'
    }
    ensure(config.fresh && !config.pageId && config.basePageId)
    if (job.options !== undefined) {
      ensure(!('request' in job) && JSON.stringify(job.options) === JSON.stringify(config.options))
      return 'draw'
    }
    fields(job.request, ['baseline'])
    ensure(job.request.baseline === true)
    return 'baseline'
  }
  if (parentOperation === undefined && job.request?.observedFrame) {
    fields(job.request, ['observedFrame'])
    ensure(config.discovery && config.appendTo && config.derive && /^\d+:\d+$/.test(job.request.observedFrame))
  } else if (parentOperation === undefined && job.request && job.request.discover === true) {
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
      create === false && typeof id === 'string' && /^\d+:\d+$/.test(id) && (id !== config.basePageId || config.referenceId !== null || config.appendTo) && id !== config.pageId))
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
    } else if (property === 'name') {
      ensure(coordinated && (leaf || type === 'FRAME') && typeof before === 'string' &&
        typeof value === 'string' && value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value))
    } else if (property === 'fill') {
      ensure(coordinated && (leaf || type === 'FRAME') && type !== 'TEXT' &&
        [before, value].every(v => typeof v === 'string' && /^#[0-9a-f]{6}$/.test(v)))
    } else {
      ensure(Number.isFinite(before) && Number.isFinite(value))
      if (coordinated) ensure(Math.fround(value) === value)
      if (property === 'opacity') ensure(leaf && value > 0 && value <= 1 && (!coordinated || before > 0 && before <= 1))
      else {
        ensure(coordinated && value <= 1000000 && (leaf || type === 'FRAME'))
        if (property === 'fontSize') ensure(type === 'TEXT' && value > 0 && value <= 1000)
        else if (property === 'strokeWeight') ensure((type === 'RECTANGLE' || type === 'FRAME') && value > 0 && value <= 100)
        else if (property === 'cornerRadius') ensure((type === 'RECTANGLE' || type === 'FRAME') && value >= 0)
        else if (property === 'width' || property === 'height') ensure((type === 'RECTANGLE' || type === 'FRAME') && before > 0 && value >= Math.fround(0.01))
        else ensure((property === 'x' || property === 'y') && value >= 0)
      }
    }
  }
  for (const change of edits) ensure(!change.path.slice(1).some(id => targets.has(id)))
  return 'revise'
}

export function authorBundle({ url, ticket, proof, title, page, appendTo, referenceId, sourceIds, derive, parentOperation, pageId, frameIds, basePageId, resident, bootstrap, discovery, options, documentResident }, browser = false, source) {
  const dynamic = resident && documentResident === true
  const config = dynamic ? { url, ticket, proof, title, resident, documentResident:true } : { url, ticket, proof, title, page, appendTo, referenceId, sourceIds, derive, parentOperation, pageId, frameIds, basePageId, resident, bootstrap, discovery, options, fresh: !!source }
  const data = JSON.stringify(JSON.stringify(config)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return invocation('JSON.parse(' + data + ')', dynamic, browser, source, derive)
}

export function authorFactory() {
  return '(figma,config)=>' + invocation('config', true, false)
}

function invocation(data, dynamic, browser, source, derive) {
  const { observe, inspectDrafts } = readers(browser)
  const create = dynamic
    ? '(f,j,s,a,c,t,exchange) => (' + draw + ')(f,j,s,a,c,t,(...args) => (' + nativeRecipe +
      ')(...args,exchange),' + derivationTools + ')'
    : source ? '(...args) => (' + draw + ')(...args, (...values) => {const fn = (' +
    source + '\n);return fn(...values)},' + (derive ? derivationTools : 'undefined') + ')' : 'undefined'
  const functions = [validate, observe, inspectDrafts, inspect, capture, revise, inspectPromotion, readPromotion, promote, idleRequests, roundStamps, create,
    browser ? 'undefined' : statusPanel, stagedTransfer, appendEvidence, referenceImages]
  return '(' + author + ')(figma,' + data + ',' + functions.join(',') + (browser ? ',transport' : '') + ')\n'
}
