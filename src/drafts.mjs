import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from './commands.mjs'
import { digest } from './local.mjs'
import { derivationReview } from './derivation-history.mjs'
import { checkClaims, derivationSummary } from './derive-proof.mjs'
import { resolveReturned } from './non-execution.mjs'
import { recordInkReview, paintFailure } from './ink-review.mjs'
import { dispatch } from './one-shot.mjs'
import { loadPlan, once, read, sourceSummary, stamp, uuid } from './plan.mjs'
import { verifyDrafts } from './verify-drafts.mjs'
import { observeAppend, matchObservation } from './observed-append.mjs'
import { browserObservation } from './browser-proof.mjs'

// A recovered reference locates the draft. It never stands in for a writer
// acknowledgement, approval, or verified review of its current contents.
export function creation(ctx) {
  const created = join(ctx.dir, 'created.json')
  const recovered = join(ctx.dir, 'recovered.json')
  if (existsSync(created)) {
    check(!existsSync(recovered), 'conflicting-creation')
    return read(created)
  }
  check(existsSync(recovered), 'creation-unconfirmed')
  const record = read(recovered)
  const permit = read(join(ctx.dir, 'issued.json'))
  check(record.operation === ctx.plan.operation && record.digest === ctx.digest &&
    permit.operation === ctx.plan.operation && uuid(permit.checkpoint) &&
    record.checkpoint === permit.checkpoint, 'draft-checkpoint-invalid')
  return record
}

function saveReview(ctx, draft, result, recovered, observed) {
  checkClaims(ctx.plan, draft)
  const { pageId, frameIds, order } = draft
  const { operation } = ctx.plan
  const { data, pngs } = verifyDrafts({ pageId, frameIds }, result)
  check(data.pageName === ctx.plan.page && equal(data.order, order), 'draft-changed')
  let proof, derivedAfter
  if (ctx.plan.derive) {
    try {
      ({ proof, derivedAfter } = derivationReview(ctx, draft, data, { find: true, pngs }))
    } catch (error) {
      if (paintFailure(error.message) && existsSync(join(ctx.dir, 'created.json'))) {
        try { error.inkCapture = recordInkReview(ctx, draft, result, data) }
        catch { /* An incomplete or mixed failure retains the full hold. */ }
      }
      throw error
    }
  }
  if (observed) matchObservation(observed, data, pngs)
  const receipt = randomUUID()
  const directory = join(ctx.dir, 'review-' + receipt)
  mkdirSync(directory, { mode: 0o700 })
  const files = {}
  function save(name, bytes) {
    once(directory, name, bytes)
    files[name] = { sha256: digest(bytes), bytes: Buffer.byteLength(bytes) }
  }
  save('layers.json', JSON.stringify(data) + '\n')
  if (ctx.referenceChanges?.length) save('reference-changes.json', JSON.stringify(ctx.referenceChanges))
  if (proof) save('derivation.json', JSON.stringify(proof) + '\n')
  const frames = data.frames.map(({ id, name, width, height, layers }, i) => {
    const png = 'frame-' + (i + 1) + '.png'
    save(png, pngs[i])
    return { id, name, width, height, count: layers.length, png }
  })
  if (observed) recovered.observation = { ...observed.evidence, receipt,
    layersHash:files['layers.json'].sha256, pngHash:files['frame-1.png'].sha256 }
  if (recovered) once(ctx.dir, 'recovered.json', recovered)
  const report = { status: 'verified', operation, at: stamp(), pageId, page: ctx.plan.page,
    directory, order, frames, files, referenceUnchanged: true,
    ...(ctx.roundedReferenceInk?.length && { roundedReferenceInk:ctx.roundedReferenceInk }),
    ...(ctx.plan.binding && { binding: ctx.plan.binding, instance: ctx.instance, checkpoint: draft.checkpoint,
      browserObservation: browserObservation(ctx) }),
    ...(derivedAfter && { derivedAfter }),
    ...(proof && { derivations: derivationSummary(proof) }),
    ...(ctx.plan.sources && { sources: sourceSummary(ctx.plan) }),
    ...(observed && { recovery:{ mode:'read-only', basis:'observed-append',
      writerAcknowledged:false, replayed:false } }),
    acknowledged: existsSync(join(ctx.dir, 'created.json')) }
  once(directory, 'verified.json', report)
  return report
}

function observe(ctx, runtime, request) {
  const { driver, number, codeFromEditor, signal, link, backgroundKey } = runtime
  return dispatch(ctx, { driver, number, codeFromEditor, signal, request, link, backgroundKey })
}

export async function review(root, operation, runtime) {
  try { return await observeDraft(root, operation, runtime) }
  catch (first) {
    if (!first.inkCapture) throw first
    // A second independent observer only. No recipe, grant or retry of the writer.
    try { return await observeDraft(root, operation, runtime) }
    catch (second) {
      if (second.inkCapture) second.inkReview = [first.inkCapture, second.inkCapture]
      else throw first
      throw second
    }
  }
}

async function observeDraft(root, operation, runtime) {
  const ctx = loadPlan(root, operation)
  const draft = creation(ctx)
  if (draft.checkpoint || ctx.plan.binding || ctx.plan.appendTo) return discover(ctx, runtime, draft)
  const result = await observe(ctx, runtime, { pageId: draft.pageId, frameIds: draft.frameIds })
  if (ctx.plan.derive) {
    const permit = read(join(ctx.dir, 'issued.json'))
    check(permit.operation === operation && uuid(permit.checkpoint) && result.checkpoint === permit.checkpoint &&
      equal(draft.derivations, result.derivations), 'draft-checkpoint-invalid')
    return saveReview(ctx, { ...draft, checkpoint: permit.checkpoint }, result.draft)
  }
  return saveReview(ctx, draft, result)
}

export async function reconcileDraft(root, operation, runtime) {
  const ctx = loadPlan(root, operation)
  if (['created.json', 'recovered.json'].some(name => existsSync(join(ctx.dir, name)))) {
    return review(root, operation, runtime)
  }
  return discover(ctx, runtime)
}

async function discover(ctx, runtime, prior) {
  const { operation } = ctx.plan
  const { checkpoint } = read(join(ctx.dir, 'issued.json'))
  const returned = !prior && existsSync(join(ctx.dir, 'refusal.json'))
  if (ctx.plan.binding && !returned && !existsSync(join(ctx.dir, 'browser-proof.json')) && !prior?.observation) {
    check(!prior, 'draft-checkpoint-missing')
    const observed = observeAppend(ctx)
    const { result } = observed
    const live = await observe(ctx, runtime, { observedFrame:result.frameIds[0] })
    const record = { operation, digest:ctx.digest, checkpoint, ...result }
    return saveReview(ctx, record, live, record, observed)
  }
  // Old permits can support a negative observation, never automatic adoption
  // of a page that merely looks like a completed draft.
  const result = await observe(ctx, runtime, { discover: true, checkpoint,
    reverse: Boolean(ctx.plan.options.reverse) })
  if (returned) {
    check(equal(result, { missing: true }), 'conflicting-creation')
    check(equal(ctx.absence, { missing: true, checkpoint, index: ctx.plan.indexHash,
      reference: ctx.plan.referenceHash }), 'stale-baseline')
    const path = join(ctx.dir, 'absence.json')
    if (!existsSync(path)) once(ctx.dir, 'absence.json', {
      operation, at: stamp(), observation: ctx.absence, binding: ctx.plan.binding,
      instance: ctx.plan.binding ? ctx.instance : null,
      permit: digest(JSON.stringify(read(join(ctx.dir, 'issued.json'))))
    })
    return resolveReturned(ctx, ctx.absence)
  }
  check(!result.missing, 'draft-not-found')
  check(uuid(checkpoint) && result.checkpoint === checkpoint, 'draft-checkpoint-invalid')
  const { pageId, frameIds, order, draft } = result
  const record = { operation, digest: ctx.digest, checkpoint, pageId, frameIds, order,
    ...(ctx.plan.appendTo && { members:result.members }),
    ...(ctx.plan.derive && { derivations: result.derivations }) }
  // A crash can leave recovered.json without a finished review. Recheck the
  // entire marker and membership even when that local pointer already exists.
  if (prior?.checkpoint) {
    const { observation, ...expected } = prior
    check(equal(record, expected), 'draft-checkpoint-invalid')
  }
  else if (prior) check(pageId === prior.pageId && equal(frameIds, prior.frameIds) &&
    equal(order, prior.order) && equal(record.members, prior.members) && equal(record.derivations, prior.derivations), 'draft-checkpoint-invalid')
  return saveReview(ctx, record, draft, prior ? undefined : record)
}
