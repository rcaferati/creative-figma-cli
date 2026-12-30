import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { setup } from './support/drawing.mjs'
import { editableFrames } from './support/editable.mjs'
import { checkDesktopWrites, inspect, needsAttention } from '../src/journal.mjs'
import { digest, paths, record } from '../src/local.mjs'
import { once, preview, stamp, verifiedRead } from '../src/plan.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { reconcileOperation } from '../src/recovery.mjs'
import { previewPromotion } from '../src/promote.mjs'
import { previewRevision } from '../src/revise.mjs'

// Preserve the original unkeyed legacy receipt. A resident adds only the
// digest of its file key to these same independently captured observations.
function keyed({ root, input }, file = 'first') {
  function copy(id) {
    const { record: original, data } = verifiedRead(root, id, ['index', 'layers'])
    return record(paths(root), { ...original, id: randomUUID(), documentHash: digest(file) }, { data }).id
  }
  return { ...input, index: copy(input.index), reference: copy(input.reference) }
}

function write(d, { plan, digest }, ask = () => ({ operation: plan.operation, approve: digest })) {
  return runReadyWrite(d.root, { operation: plan.operation,
    recipe: plan.action === 'explore' ? d.input.recipe : undefined }, d.runtime, ask)
}

for (const action of ['explore', 'revise', 'promote']) {
  test('a lost ' + action + ' reply blocks other rounds of its file until read-only recovery', async t => {
    let interrupt = false
    const d = await setup(t, { fetch(url, options, driver) {
      if (interrupt && url.endsWith('/complete')) {
        interrupt = false
        driver.takeover()
        throw Error('lost confirmation')
      }
    } })
    editableFrames(d.figma, { layout: true })
    const input = keyed(d)
    const other = preview(d.root, keyed(d, 'same title, different file'))
    const next = preview(d.root, { ...input, page: 'Next round' })
    const first = preview(d.root, input)
    let work = first
    if (action !== 'explore') {
      const proof = await write(d, first)
      const frame = d.figma.root.children.at(-1).children[0]
      const target = { from: proof.operation, baseline: basename(proof.directory), frame: frame.id }
      work = action === 'revise'
        ? previewRevision(d.root, { ...target, node: frame.children[0].id, property: 'opacity', value: 0.5 })
        : await previewPromotion(d.root, { ...target, newPage: 'Approved copies' }, d.runtime)
    }
    interrupt = true
    await assert.rejects(write(d, work), /write-unresolved/)
    const launches = d.driver.launches
    await assert.rejects(write(d, next, () => assert.fail('approval requested')), /write-unresolved/)
    assert.equal(d.driver.launches, launches)
    assert.equal(inspect(d.root, next.plan.operation).status, 'prepared')
    assert.throws(() => checkDesktopWrites(d.root, { action: 'promote',
      parentOperation: first.plan.operation, parentDigest: first.digest }), /write-unresolved/)
    assert.doesNotThrow(() => checkDesktopWrites(d.root, other.plan))
    const interactive = preview(d.root, d.input).plan
    assert.throws(() => checkDesktopWrites(d.root, interactive), /write-unresolved/)
    assert.doesNotThrow(() => checkDesktopWrites(d.root, { binding: { backend: 'browser' } }))
    const permits = () => d.driver.endpoints.filter(p => p === '/authorize').length
    const count = permits()
    const proof = await reconcileOperation(d.root, work.plan.operation, d.runtime)
    assert.equal(proof.status, 'verified')
    assert.doesNotThrow(() => checkDesktopWrites(d.root, next.plan))
    assert.doesNotThrow(() => checkDesktopWrites(d.root, interactive))
    assert.equal(permits(), count)
    assert.equal(d.stats.pages, action === 'promote' ? 2 : 1)
  })
}

test('an interactive proposal cannot acquire a new file identity at application', async t => {
  const d = await setup(t)
  const { operation } = d.grant
  const before = d.driver.launches
  await assert.rejects(runReadyWrite(d.root, { operation, recipe:d.input.recipe, backgroundKey:'first' },
    d.runtime, assert.fail), /document-mismatch/)
  assert.equal(inspect(d.root, operation).status, 'prepared')
  assert.equal(d.driver.launches, before)
  assert.equal(d.stats.pages, 0)
  assert.equal(d.driver.endpoints.includes('/authorize'), false)
  const verified = await d.execute()
  for (const action of ['promote', 'revise']) {
    const followup = { action, parentOperation:verified.operation, parentDigest:d.grant.approve }
    assert.throws(() => checkDesktopWrites(d.root, followup, 'other'), /document-mismatch/)
  }
})

test('a keyed hold appearing after approval stops an interactive proposal at permit issuance', async t => {
  let prior
  const d = await setup(t, { fetch(url) {
    if (!prior || !url.endsWith('/authorize')) return
    const { operation } = prior.plan
    const dir = join(d.root, 'operations', operation)
    once(dir, 'started.json', { operation, at: stamp(), digest: prior.digest })
    once(dir, 'issued.json', { operation, at: stamp(), deadline: Date.now() + 60000 })
  } })
  prior = preview(d.root, keyed(d))
  const { operation } = d.grant
  await assert.rejects(runReadyWrite(d.root, { operation, recipe:d.input.recipe },
    d.runtime, () => d.grant), /write-unresolved/)
  assert.equal(inspect(d.root, operation).status, 'refused')
  assert.equal(inspect(d.root, prior.plan.operation).status, 'write-unresolved')
  assert.equal(d.stats.pages, 0)
})

test('a permit issued during approval is detected before consuming a new keyed proposal', async t => {
  const d = await setup(t)
  const input = keyed(d)
  const first = preview(d.root, input)
  const next = preview(d.root, { ...input, page: 'Next round' })
  await assert.rejects(write(d, next, () => {
    const { operation } = first.plan
    const dir = join(d.root, 'operations', operation)
    once(dir, 'started.json', { operation, at: stamp(), digest: first.digest })
    once(dir, 'issued.json', { operation, at: stamp(), deadline: Date.now() + 60000 })
    return { operation: next.plan.operation, approve: next.digest }
  }), /write-unresolved/)
  assert.equal(inspect(d.root, first.plan.operation).status, 'write-unresolved')
  assert.equal(inspect(d.root, next.plan.operation).status, 'prepared')
  assert.equal(d.stats.pages, 0)
})

test('a same-title legacy permit is separate, a failed recheck of this file requires a fresh read', async t => {
  const d = await setup(t)
  const { operation, approve } = d.grant
  once(d.dir, 'started.json', { operation, at: stamp(), digest: approve })
  once(d.dir, 'issued.json', { operation, at: stamp(), deadline: Date.now() + 60000 })
  const input = keyed(d)
  const next = preview(d.root, { ...input, page: 'Next round' })
  const first = await write(d, preview(d.root, input))
  d.stats.failRender = true
  const failed = await reconcileOperation(d.root, first.operation, d.runtime)
  assert.equal(failed.status, 'created-unverified')
  assert.throws(() => checkDesktopWrites(d.root, next.plan), /write-unresolved/)
  d.stats.failRender = false
  const proof = await reconcileOperation(d.root, first.operation, d.runtime)
  assert.equal(proof.status, 'verified')
  assert.doesNotThrow(() => checkDesktopWrites(d.root, next.plan))
  assert.equal(inspect(d.root, operation).status, 'write-unresolved')
  assert.equal(d.stats.pages, 1)
})

test('a read outage preserves a verified write without hiding a later contradiction', async t => {
  const d = await setup(t)
  const input = keyed(d)
  const next = preview(d.root, { ...input, page: 'Next round' })
  const first = await write(d, preview(d.root, input))
  const row = () => inspect(d.root, first.operation)
  const gate = () => checkDesktopWrites(d.root, next.plan)
  const launch = d.driver.launch
  async function outage(reason) {
    d.driver.launch = async () => { throw Error(reason) }
    const attempt = await reconcileOperation(d.root, first.operation, d.runtime)
    d.driver.launch = launch
    assert.equal(attempt.reason, reason)
    assert.equal(attempt.previouslyVerified, true)
    if (!needsAttention(row())) assert.equal(attempt.status, 'observation-unavailable')
    assert.equal(row().observation, 'unavailable')
    assert.equal(row().latestAttempt.reason, reason)
  }
  for (const reason of ['browser-disconnected', 'browser-busy', 'bridge-timeout', 'pairing-deferred',
    'browser-editor-active', 'desktop-check-timeout', 'bridge-not-idle', 'browser-font-unavailable']) {
    await outage(reason)
    assert.equal(row().status, 'verified')
    assert.equal(needsAttention(row()), false)
    assert.doesNotThrow(gate)
  }
  d.stats.failRender = true
  const failed = await reconcileOperation(d.root, first.operation, d.runtime)
  d.stats.failRender = false
  assert.throws(gate, /write-unresolved/)
  await outage('browser-busy')
  assert.equal(row().lastConflict.reason, failed.reason)
  assert.equal(needsAttention(row()), true)
  assert.throws(gate, /write-unresolved/)
  const fresh = await reconcileOperation(d.root, first.operation, d.runtime)
  assert.equal(fresh.status, 'verified')
  assert.equal(row().observation, undefined)
  assert.equal(row().lastConflict, undefined)
  assert.doesNotThrow(gate)
  assert.equal(d.driver.endpoints.filter(p => p === '/authorize').length, 1)
})

for (const legacy of [false, true]) {
  test((legacy ? 'legacy' : 'bound') + ' recovery summary cannot clear a failure with an older capture', async t => {
    const d = await setup(t)
    const input = keyed(d)
    const first = await write(d, preview(d.root, input))
    const root = join(d.root, 'operations', first.operation)
    const next = preview(d.root, { ...input, page: 'Next round' })
    const gate = () => checkDesktopWrites(d.root, next.plan)
    d.stats.failRender = true
    const failed = await reconcileOperation(d.root, first.operation, d.runtime)
    assert.equal(failed.status, 'created-unverified')
    d.stats.failRender = false
    const proof = await reconcileOperation(d.root, first.operation, d.runtime)
    const row = () => inspect(d.root, first.operation)
    assert.equal(row().latestAttempt.receipt, basename(proof.directory))
    const file = readdirSync(root).filter(f => f.startsWith('reconcile-')).map(f => join(root, f))
      .find(f => JSON.parse(readFileSync(f)).status === 'verified')
    const result = JSON.parse(readFileSync(file))
    if (legacy) {
      delete result.receipt
      delete result.receiptHash
    } else {
      writeFileSync(file, JSON.stringify({ ...result, receiptHash: digest('other') }))
      assert.equal(row().status, 'damaged')
      assert.throws(gate, /write-unresolved/)
    }
    writeFileSync(file, JSON.stringify(result))
    assert.doesNotThrow(gate)
    renameSync(proof.directory, proof.directory + '.missing')
    assert.equal(row().status, 'damaged')
    assert.throws(gate, /write-unresolved/)
    assert.equal(d.stats.pages, 1)
  })
}

test('missing permit with a surviving acknowledgement blocks its file only', async t => {
  const d = await setup(t)
  const input = keyed(d)
  const other = preview(d.root, keyed(d, 'other'))
  const next = preview(d.root, { ...input, page: 'Next round' })
  const first = await write(d, preview(d.root, input))
  const path = join(d.root, 'operations', first.operation, 'issued.json')
  renameSync(path, path + '.missing')
  assert.equal(inspect(d.root, first.operation).status, 'damaged')
  assert.doesNotThrow(() => checkDesktopWrites(d.root, other.plan))
  assert.throws(() => checkDesktopWrites(d.root, next.plan), /write-unresolved/)
  await assert.rejects(write(d, next, () => assert.fail('approval requested')), /write-unresolved/)
  assert.equal(d.stats.pages, 1)
})

for (const action of ['explore', 'revise', 'promote']) {
  test('an unused ' + action + ' permit needs a fresh read and can never be submitted twice', async t => {
    let interrupt = false
    const d = await setup(t, { fetch(url, opts, driver) {
      if (interrupt && url.endsWith('/authorize')) driver.document.viewport.zoom += 0.125
    } })
    editableFrames(d.figma, { layout: true })
    const input = keyed(d)
    const next = preview(d.root, { ...input, page: 'Next round' })
    let work = preview(d.root, input)
    if (action !== 'explore') {
      const proof = await write(d, work)
      const frame = d.figma.root.children.at(-1).children[0]
      const target = { from: proof.operation, baseline: basename(proof.directory), frame: frame.id }
      work = action === 'revise'
        ? previewRevision(d.root, { ...target, node: frame.children[0].id, property: 'opacity', value: 0.5 })
        : await previewPromotion(d.root, { ...target, newPage: 'Approved copies' }, d.runtime)
    }
    const op = work.plan.operation
    const pages = d.stats.pages
    const attempts = () => d.driver.endpoints.filter(p => p === '/authorize').length
    const earlier = attempts()
    interrupt = true
    await assert.rejects(write(d, work), /write-unresolved/)
    assert.equal(d.driver.endpoints.filter(p => p === '/refuse').length, 1)
    assert.equal(inspect(d.root, op).status, 'write-unresolved')
    assert.throws(() => checkDesktopWrites(d.root, next.plan), /write-unresolved/)
    const verify = () => reconcileOperation(d.root, op, d.runtime)
    const recovered = await verify()
    assert.equal(recovered.status, 'not-executed', JSON.stringify(recovered))
    assert.equal(recovered.replayed, false)
    assert.equal(inspect(d.root, op).outcomes.execution, 'not-executed')
    assert.equal(inspect(d.root, op).outcomes.classification, 'not-applicable')
    assert.doesNotThrow(() => checkDesktopWrites(d.root, next.plan))
    const reads = d.driver.launches
    assert.equal((await verify()).status, 'not-executed')
    await assert.rejects(write(d, work), /operation-not-prepared/)
    assert.equal(d.driver.launches, reads)
    assert.equal(d.stats.pages, pages)
    assert.equal(attempts(), earlier + 1)
    const folder = action === 'explore' ? 'operations' : action === 'revise' ? 'revisions' : 'promotions'
    const file = join(d.root, folder, op, 'refusal.json')
    const refusal = JSON.parse(readFileSync(file))
    writeFileSync(file, JSON.stringify({ ...refusal, refusal: randomUUID() }))
    assert.equal(inspect(d.root, op).status, 'damaged')
    assert.throws(() => checkDesktopWrites(d.root, next.plan), /write-unresolved/)
  })
}

test('a rename on a separate page in a keyed document leaves the reference and write valid', async t => {
  const d = await setup(t)
  const input = keyed(d)
  const job = preview(d.root, input)
  d.figma.root.children[1].name = 'Unrelated new title'
  const result = await write(d, job)
  assert.equal(result.status, 'verified')
  assert.equal(d.figma.root.children[1].name, 'Unrelated new title')
})

test('a proven historical revision conflict holds the affected draft and dependent writes', async t => {
  const d = await setup(t)
  editableFrames(d.figma, { layout: true })
  const input = keyed(d)
  const next = preview(d.root, { ...input, page: 'Next round' })
  const proof = await write(d, preview(d.root, input))
  const frame = d.figma.root.children.at(-1).children[0]
  const work = previewRevision(d.root, { from: proof.operation, baseline: basename(proof.directory),
    frame: frame.id, node: frame.children[0].id, property: 'opacity', value: 0.5 })
  const op = work.plan.operation
  assert.equal((await write(d, work)).status, 'verified')
  frame.children[0].opacity = 0.25
  assert.equal((await reconcileOperation(d.root, op, d.runtime)).reason, 'edit-mismatch')
  const row = inspect(d.root, op)
  assert.equal(row.restriction, 'affected-designs')
  assert.equal(row.outcomes.observation, 'conflict')
  assert.equal(row.outcomes.execution, 'confirmed')
  assert.doesNotThrow(() => checkDesktopWrites(d.root, next.plan))
  assert.throws(() => checkDesktopWrites(d.root, work.plan), /write-unresolved/)
  assert.throws(() => checkDesktopWrites(d.root, { ...next.plan, referenceId: frame.id }), /write-unresolved/)
  assert.equal(frame.children[0].opacity, 0.25)
})

test('warm gates detect same-length evidence substitution and added conflicts before issuing', async t => {
  const d = await setup(t)
  editableFrames(d.figma, { layout:true })
  const input = keyed(d)
  const first = preview(d.root, input)
  const proof = await write(d, first)
  const next = preview(d.root, { ...input, page:'Another round' })
  const gate = () => checkDesktopWrites(d.root, next.plan)
  gate()
  gate()
  const file = join(proof.directory, 'frame-1.png')
  const bytes = readFileSync(file)
  const altered = Buffer.from(bytes)
  altered[altered.length - 1] ^= 1
  writeFileSync(file, altered)
  assert.throws(gate, /write-unresolved/)
  writeFileSync(file, bytes)
  gate()
  const before = d.driver.endpoints.filter(p => p.endsWith('/authorize')).length
  once(join(d.root, 'operations', first.plan.operation), 'reconcile-' + randomUUID() + '.json', {
    operation:first.plan.operation, status:'created-unverified', at:stamp(), reason:'stale-source'
  })
  assert.throws(gate, /write-unresolved/)
  await assert.rejects(write(d,next), /write-unresolved/)
  assert.equal(d.driver.endpoints.filter(p => p.endsWith('/authorize')).length, before)
})
