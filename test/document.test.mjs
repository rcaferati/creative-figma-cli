import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { basename, join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { setup } from './support/drawing.mjs'
import { editableFrames } from './support/editable.mjs'
import { prepareExplore } from '../src/explore.mjs'
import { sendAuthor, startAuthor } from '../src/author.mjs'
import { observeDocument, recoverWrite, targetFor } from '../src/document.mjs'
import { digest, paths } from '../src/local.mjs'
import { deadline } from '../src/availability.mjs'
import { openSocket, reuse } from '../src/socket.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { inspect } from '../src/journal.mjs'
import { run } from '../src/main.mjs'

const key = 'A'.repeat(22)
const idlePolicy = { quietMs:100, burstMs:120, retryMs:100 }
const restartable = { ready:true, documentKey:'matching', offSpace:false, inactive:true,
  registered:true, selected:true, menuBusy:false, menuAvailable:true, reportingRequired:false }

async function waitForStatus(d, expected) {
  const deadline = Date.now() + 5000
  do {
    try {
      const status = await d.status()
      if (expected(status)) return status
    } catch (error) {
      // A status request can overlap the final stop acknowledgement.
      if (error.message !== 'resident-unavailable') throw error
    }
    await delay(15)
  } while (Date.now() < deadline)
  assert.fail('Timed out waiting for resident status ' + expected)
}

async function fixture(t, work, options = {}) {
  const d = await setup(t, options)
  const { root, input, driver, figma } = d
  const launches = driver.launches
  const launch = driver.launch
  driver.launch = async options => ({ ...await launch(options), async readPairingCode() { return driver.code } })
  const runtime = { ...d.runtime, backgroundKey:key, launchResident:job =>
    startAuthor(root, job.from, { ...d.runtime, ...job, resident:true, documentMode:!options.legacy, idlePolicy:options.idlePolicy }) }
  const control = job => reuse(paths(root).socket + '.r', job)
  const status = () => control({ action:'status' })
  const apply = async ({ plan, digest }, inspectReady = () => {}) => {
    const { operation, action } = plan
    return runReadyWrite(root, { operation, backgroundKey:key, recipe:action === 'explore' ? input.recipe : undefined },
      runtime, async receipt => {
        assert.equal(receipt.writeAuthority, false)
        assert.equal(receipt.digest, digest)
        await inspectReady(receipt)
        return { operation, approve:digest }
      })
  }
  const propose = () => prepareExplore(root, { 'native-only': true, title:input.title, page:input.page,
    recipe:input.recipe, options:JSON.stringify(input.options),
    ...(options.blank ? { blank:true } : { 'from-node':figma.currentPage.children[0].id }) }, runtime)
  try { await work({ ...d, runtime, apply, propose, control, status, launches }) }
  finally {
    const info = await status()
    if (info && !info.attached) await control({ action:'stop', resident:info.resident })
  }
}

test('a direct resident refuses a contradictory key before observing the baseline', t =>
  fixture(t, async d => {
    d.figma.fileKey = 'B'.repeat(22)
    const before = d.driver.endpoints.length
    await assert.rejects(d.propose(), /document-mismatch/)
    assert.ok(!d.driver.endpoints.slice(before).includes('/next'))
    assert.equal(d.stats.pages,0)
  }))

test('idle shutdown holds a fresh proposal, closes after verification and reopens for a keyed read without replay', t =>
  fixture(t, async d => {
    const probes = []
    d.runtime.driver.restartHealth = async ({title, backgroundKey}) => {
      probes.push({title, backgroundKey})
      return restartable
    }
    const proposal = await d.propose()
    const { operation } = proposal.plan
    const proposalHold = await waitForStatus(d, status => status?.idleShutdown?.held === 'proposal')
    assert.equal(proposalHold.idleShutdown.detail, 'exploration')
    assert.equal(probes.length, 0)
    assert.equal(inspect(d.root, operation).issued, false)
    const proof = await d.apply(proposal)
    assert.equal(proof.status, 'verified')
    await waitForStatus(d, status => status === null)
    assert.deepEqual(probes, [{ title:d.input.title, backgroundKey:key }])
    assert.equal(d.driver.launches, d.launches + 1)
    const page = d.figma.root.children.at(-1)
    d.figma.currentPage = page
    const review = await observeDocument(d.root, targetFor(d.root, operation), d.runtime, {action:'review',operation})
    assert.equal(review.status, 'verified')
    assert.deepEqual(review.files, proof.files)
    assert.equal(d.figma.currentPage, page)
    assert.equal(d.driver.launches, d.launches + 2)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 1)
    assert.equal(d.stats.pages, 1)
    await waitForStatus(d, status => status === null)
  }, {idlePolicy}))

test('a verified repeat from a fresh review releases the proposal hold but still needs safe restart', t =>
  fixture(t, async d => {
    editableFrames(d.figma, {layout:true})
    let ready = false
    d.driver.restartHealth = async () => ready ? restartable : {ready:false,reason:'figma-foreground'}
    const original = await d.apply(await d.propose())
    const from = original.operation, target = targetFor(d.root, from)
    const edits = d.figma.root.children.at(-1).children.map(frame => ({
      frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5 }))
    const propose = review => observeDocument(d.root, target, d.runtime, {
      action:'preview-revision', input:{from, baseline:basename(review.directory), edits} })
    const unused = await propose(original)
    await waitForStatus(d, s => s?.idleShutdown?.held === 'proposal')
    const reviewed = await observeDocument(d.root, target, d.runtime, {action:'review',operation:from})
    const next = await propose(reviewed)
    assert.notEqual(unused.plan.reviewHash, next.plan.reviewHash)
    assert.deepEqual(unused.plan.edit, next.plan.edit)
    assert.equal((await d.apply(next)).status, 'verified')
    const hold = await waitForStatus(d, s => s?.idleShutdown?.held === 'readiness')
    assert.equal(hold.idleShutdown.detail, 'figma-foreground')
    ready = true
    await waitForStatus(d, s => s === null)
    const prior = inspect(d.root, unused.plan.operation)
    assert.equal(prior.status, 'prepared')
    assert.equal(prior.issued, false)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 2)
    assert.equal(d.driver.launches, d.launches + 1)
  }, {idlePolicy}))

test('an unverified edit holds the resident through detach until read-only verification succeeds', t =>
  fixture(t, async d => {
    const hooks = {}
    editableFrames(d.figma, {hooks})
    let probes = 0
    d.runtime.driver.restartHealth = async () => { probes++; return restartable }
    const created = await d.apply(await d.propose())
    const from = created.operation
    const frame = d.figma.root.children.at(-1).children[0]
    const revision = await observeDocument(d.root, targetFor(d.root, from), d.runtime,
      { action:'preview-revision', input:{ from, baseline:basename(created.directory),
        frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5 } })
    await waitForStatus(d, status => status?.idleShutdown?.held === 'proposal')
    assert.equal(probes, 0)
    hooks.stale = true
    await assert.rejects(d.apply(revision), /revised-unverified/)
    const { operation } = revision.plan
    assert.equal(inspect(d.root, operation).status, 'revised-unverified')
    await waitForStatus(d, status => status?.idleShutdown?.held === 'verification')
    assert.equal(probes, 0)
    hooks.stale = false
    const proof = await observeDocument(d.root, targetFor(d.root, operation), d.runtime, {action:'verify',operation})
    assert.equal(proof.status, 'verified')
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 2)
    assert.equal(d.driver.launches, d.launches + 1)
    await waitForStatus(d, status => status === null)
  }, {idlePolicy}))

test('a creative hold covers multiple detached CLI tasks without granting authority or probing Desktop', t =>
  fixture(t, async d => {
    let probes = 0
    d.runtime.driver.restartHealth = async () => { probes++; return restartable }
    const proposal = await d.propose()
    const { resident } = await d.status()
    const command = action => d.control({ action, resident })
    await assert.rejects(d.control({ action:'hold', resident, expiresAt:'2099' }), /invalid-resident-command/)
    const held = await command('hold')
    assert.equal(held.idleShutdown.held, 'creative-session')
    assert.equal(held.writeAuthority, false)
    assert.equal(held.session, undefined)
    assert.equal(held.attached, false)
    assert.equal(held.attachments, 0)
    assert.ok(Date.parse(held.creativeHoldUntil) <= Date.parse(held.expiresAt))
    assert.equal(inspect(d.root, proposal.plan.operation).issued, false)
    const checked = await d.apply(proposal)
    assert.equal(checked.status, 'verified')
    await delay(220)
    assert.equal(probes, 0)
    const retained = await d.status()
    assert.equal(retained.resident, resident)
    assert.equal(retained.creativeHoldUntil, held.creativeHoldUntil)
    assert.equal(retained.idleShutdown.held, 'creative-session')
    assert.equal((await command('release')).creativeHoldUntil, undefined)
    await waitForStatus(d, status => status === null)
    assert.equal(probes, 1)
    assert.equal(d.driver.launches, d.launches + 1)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 1)
  }, {idlePolicy}))

test('a foreground editor keeps the verified resident until a safe restart is possible', t =>
  fixture(t, async d => {
    let ready = false
    d.runtime.driver.restartHealth = async () => ready ? restartable :
      { ...restartable, ready:false, inactive:false, reason:'figma-foreground' }
    const proposal = await d.propose()
    const { resident } = await d.status()
    await d.apply(proposal)
    const held = await waitForStatus(d, status => status?.idleShutdown?.held === 'readiness')
    assert.equal(held.resident, resident)
    assert.equal(held.attached, false)
    assert.equal(held.idleShutdown.detail, 'figma-foreground')
    ready = true
    await waitForStatus(d, status => status === null)
    const log = JSON.parse(readFileSync(join(d.root, 'idle', resident + '.json')))
    assert.equal(log.resident, resident)
    assert.ok(log.holds.some(h => h.detail === 'figma-foreground' && h.checkAt === held.idleShutdown.checkAt))
    assert.ok(log.holds.every(h => Object.keys(h).sort().join() === 'at,checkAt,detail,held'))
    assert.equal(d.driver.launches, d.launches + 1)
  }, {idlePolicy}))

test('one output-only panel follows a managed drawing, verification and reuse', t =>
  fixture(t, async d => {
    const panels = [], events = []
    d.figma.showUI = (html, options) => panels.push({html, options})
    d.figma.ui = { postMessage:message => events.push(message) }
    const proposal = await d.propose()
    const verified = await d.apply(proposal)
    assert.equal(verified.status, 'verified')
    assert.equal(panels.length, 1)
    assert.ok(events.includes('Reading'))
    assert.ok(events.indexOf('Verifying') > events.indexOf('Editing') && events.includes('Editing'))
    assert.equal(events.at(-1), 'Idle')
    assert.ok(events.every(m => ['Idle','Reading','Editing','Verifying'].includes(m)))
    assert.equal(d.figma.ui.onmessage, undefined)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 1)
  }))

for (const action of ['borrow', 'attach']) {
  test('a late restart check cannot retire a new ' + action + ' session', t =>
    fixture(t, async d => {
      const health = Promise.withResolvers()
      let checking
      d.runtime.driver.restartHealth = async ({signal}) => {
        checking = signal
        return health.promise
      }
      const { operation:from } = await d.apply(await d.propose())
      const { resident } = await waitForStatus(d, status => status?.idleShutdown?.checking && checking)
      const { session } = await d.control({action,resident,from,...(action === 'borrow' && {pid:process.pid})})
      try {
        health.resolve(restartable)
        assert.equal(checking.aborted, true)
        const active = await d.status()
        assert.equal(active.resident, resident)
        assert.equal(active.attached, true)
        assert.equal(active.idleShutdown, undefined)
        assert.equal((await sendAuthor(d.root, {action:'review',operation:from,session})).status, 'verified')
      } finally {
        await sendAuthor(d.root, {action:'end',session})
      }
      await waitForStatus(d, status => status === null)
    }, {idlePolicy}))
}

test('explicit resident startup does not opt in to automatic shutdown', t =>
  fixture(t, async d => {
    const { operation:from } = await d.apply(await d.propose())
    await d.control({action:'stop', resident:(await d.status()).resident})
    let probes = 0
    d.runtime.driver.restartHealth = async () => { probes++; return restartable }
    const { resident } = await startAuthor(d.root, from, { ...d.runtime, resident:true, idlePolicy })
    const { session } = await d.control({action:'attach',resident,from})
    await sendAuthor(d.root, {action:'end',session})
    const info = await d.status()
    assert.equal(info.resident, resident)
    assert.equal(info.idleShutdown, undefined)
    assert.equal(probes, 0)
  }))

test('one pairing spans proposal, creation, independent verification, keyed reads, revision and promotion', t =>
  fixture(t, async d => {
    const { figma, root, driver, input, launches, runtime } = d
    editableFrames(figma, { hooks:{} })
    const proposal = await d.propose()
    const from = proposal.plan.operation
    const info = await d.status()
    const entry = readFileSync(paths(root).code, 'utf8')
    assert.ok(!entry.includes('drawTwin'))
    assert.equal(info.documentResident,true)
    assert.equal(info.attached, false)
    assert.equal(info.writeAuthority, false)
    const health = await run({ action:'health', target:{title:input.title}, backgroundKey:key },
      { root, driver:{ health() { assert.fail('warm health accessed Desktop') } } })
    assert.equal(health.ready, true)
    assert.equal(health.identityVerified, false)
    assert.equal(health.resident.resident, info.resident)
    const probe = await run({ action:'probe', target:{title:input.title,fileKey:key} }, { root, driver })
    assert.equal(probe.verified, true)
    assert.equal(probe.contentRead, false)
    assert.equal(driver.launches, launches + 1)
    const proof = await d.apply(proposal, () => {
      assert.equal(d.stats.pages, 0)
      assert.equal(inspect(root, from).issued, false)
    })
    assert.equal(proof.status, 'verified')
    assert.equal(proof.frames.length, 2)
    assert.equal(driver.endpoints.filter(path => path === '/task/authorize').length, 1)
    const page = figma.root.children.at(-1)
    figma.currentPage = page
    figma.viewport.zoom += .5
    const target = { title:input.title, fileKey:key }
    const read = () => run({ action:'read', target, request:{kind:'index'}, once:true }, { root, driver })
    const index = await read()
    assert.equal(index.reader, 'resident')
    const reference = await run({ action:'read', target, request:{kind:'layers', target:page.children[0].id},
      once:true }, { root, driver })
    const offline = await prepareExplore(root, { title:input.title, page:'Local proposal',
      recipe:input.recipe, index:index.id, reference:reference.id }, runtime)
    assert.equal(offline.plan.referenceId, page.children[0].id)
    target.fileKey = 'B'.repeat(22)
    await assert.rejects(read(), /document-mismatch/)
    const reviewed = await observeDocument(root, targetFor(root, from), runtime, { action:'review', operation:from })
    assert.deepEqual(reviewed.files, proof.files)
    assert.equal(figma.currentPage, page)
    const frame = page.children[0]
    page.selection = [frame.children[0]]
    const view = structuredClone(figma.viewport)
    const revised = await d.apply(await observeDocument(root, targetFor(root, from), runtime,
      { action:'preview-revision', input:{ from, baseline:basename(reviewed.directory),
        frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5 } }))
    assert.equal(revised.status, 'verified')
    const promotion = await observeDocument(root, targetFor(root, revised.operation), runtime,
      { action:'preview-promotion', input:{from:revised.operation, baseline:basename(revised.directory),
        frame:frame.id, newPage:'Selected poster'} })
    assert.equal((await d.apply(promotion)).status, 'verified')
    assert.equal(driver.launches, launches + 1)
    assert.equal((await d.status()).resident, info.resident)
    assert.equal(readFileSync(paths(root).code, 'utf8'), entry)
    assert.equal(driver.endpoints.filter(path => path === '/task/authorize').length, 3)
    assert.equal(figma.currentPage, page)
    assert.deepEqual(page.selection, [frame.children[0]])
    assert.deepEqual(figma.viewport, view)
  }))

test('an upgraded writer hands off a legacy managed plugin only when idle and ready, before any permit', t =>
  fixture(t, async d => {
    const { root, figma, runtime, driver } = d
    editableFrames(figma, { hooks:{} })
    const created = await d.apply(await d.propose())
    const from = created.operation
    const page = figma.root.children.at(-1)
    figma.currentPage = page
    const frame = page.children[0]
    const proposal = await observeDocument(root, targetFor(root, from), runtime,
      { action:'preview-revision', input:{ from, baseline:basename(created.directory),
        frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5 } })
    const { resident, writerBuild } = await d.status()
    assert.match(writerBuild, /^[a-f0-9]{64}$/)
    const control = paths(root).socket + '.r'
    await reuse(control, { action:'stop', resident })
    // Simulate the old control protocol. It must never receive a borrow.
    let stops = 0
    const old = { resident, from, managed:true, attached:true }
    const close = await openSocket(control, job => {
      if (job.action === 'status') return old
      if (job.action === 'match') return { resident, matched:true }
      if (job.action !== 'stop') throw Error('unexpected-legacy-task')
      stops++
      close()
      return { resident, stopped:true }
    })
    try {
      await assert.rejects(d.apply(proposal), /resident-attached/)
      old.attached = false
      old.managed = false
      await assert.rejects(d.apply(proposal), /resident-handoff-required/)
      old.managed = true
      const health = runtime.driver.health
      runtime.driver.pairingDelay = async () => {}
      runtime.driver.health = async () => ({ ready:false, reason:'figma-foreground' })
      await assert.rejects(d.apply(proposal), /pairing-deferred/)
      runtime.driver.pairingDelay = async () => {
        old.attached = true
        runtime.driver.health = health
      }
      await assert.rejects(d.apply(proposal), /resident-attached/)
      old.attached = false
      runtime.driver.health = health
      assert.equal(stops, 0)
      assert.equal(inspect(root, proposal.plan.operation).status, 'prepared')
      assert.equal(driver.endpoints.filter(p => p === '/task/authorize').length, 1)
      const result = await d.apply(proposal)
      assert.equal(result.status, 'verified')
      assert.equal(stops, 1)
      assert.equal((await d.status()).writerBuild, writerBuild)
      assert.notEqual((await d.status()).resident, resident)
      assert.equal(driver.endpoints.filter(p => p === '/task/authorize').length, 2)
      assert.equal(figma.currentPage, page)
    } finally { await close() }
  }))

test('only an exited automatic client releases its idle attachment early', t =>
  fixture(t, async d => {
    const { plan:{operation:from} } = await d.propose()
    const { resident } = await d.status()
    const borrow = pid => reuse(paths(d.root).socket + '.r', {action:'borrow',resident,from,pid})
    await assert.rejects(borrow(-1), /invalid-resident-command/)
    const child = spawn(process.execPath, ['-e','process.stdin.resume()'],{windowsHide:true})
    const closed = once(child,'close')
    try {
      await borrow(child.pid)
      assert.equal((await d.status()).attached,true)
      await assert.rejects(borrow(process.pid),/resident-attached/)
    } finally { child.stdin.end(); await closed }
    const available = await d.status()
    assert.equal(available.attached,false)
    assert.equal(available.resident,resident)
    assert.equal(available.writeAuthority,false)
    assert.equal(d.stats.pages,0)
  }))

test('blank resident proposal rejects a changed recipe before approval or issuance', t =>
  fixture(t, async d => {
    const proposal = await d.propose()
    writeFileSync(d.input.recipe, 'export async function replacement() {}')
    await assert.rejects(d.apply(proposal, () => assert.fail('prompted')), /recipe-changed/)
    assert.equal(inspect(d.root, proposal.plan.operation).issued, false)
    assert.equal(d.stats.pages, 0)
  }, { blank:true }))

test('resident streams a multi-board review and commits only the complete validated set', t =>
  fixture(t, async d => {
    writeFileSync(d.input.recipe, 'export async function series(figma) { return Array.from({length:7}, () => figma.createFrame()) }')
    const proposal = await d.propose()
    const proof = await d.apply(proposal)
    assert.equal(proof.status, 'verified')
    assert.equal(proof.frames.length, 7)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/frame').length, 7)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 1)
    assert.equal(d.driver.launches, d.launches + 1)
  }, {blank:true}))

test('document resident keeps a complete export through a page switch without restarting the read', async t => {
  let frames = 0, active
  await fixture(t, async d => {
    writeFileSync(d.input.recipe, 'export async function three(figma) { return Array.from({length:3}, () => figma.createFrame()) }')
    const proposal = await d.propose()
    const proof = await d.apply(proposal)
    assert.equal(proof.status,'verified')
    assert.equal(proof.frames.length,3)
    assert.equal(frames,3)
    assert.equal(d.figma.currentPage,active)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/discard-frames').length,0)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length,1)
    assert.equal(d.driver.launches,d.launches+1)
    assert.equal(d.stats.pages,1)
  }, { blank:true, fetch(url, data, state) {
    if (url.endsWith('/task/frame') && ++frames === 2) {
      active = state.document.root.children.at(-1)
      state.document.currentPage = active
      state.document.viewport.zoom += 0.5
    }
  } })
})

test('continuous zoom during verification does not invalidate a document-bound observation', async t => {
  let moving = false
  await fixture(t, async d => {
    writeFileSync(d.input.recipe, 'export async function three(figma) { return Array.from({length:3}, () => figma.createFrame()) }')
    const proposal = await d.propose()
    const { operation } = proposal.plan
    const proof = await d.apply(proposal)
    const owner = (await d.status()).resident
    const verify = () => observeDocument(d.root, targetFor(d.root, operation), d.runtime, {action:'review',operation})
    moving = true
    const initial = d.figma.viewport.zoom
    assert.deepEqual((await verify()).files, proof.files)
    assert.ok(d.figma.viewport.zoom > initial)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/discard-frames').length,0)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/view-moved').length,0)
    assert.equal(inspect(d.root,operation).status,'verified')
    moving = false
    assert.deepEqual((await verify()).files, proof.files)
    assert.equal((await d.status()).resident,owner)
    assert.equal(d.driver.launches,d.launches+1)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length,1)
  }, { blank:true, fetch(url, data, state) {
    if (moving && url.endsWith('/task/frame')) state.document.viewport.zoom += 0.1
  } })
})

test('drawing, revising and promoting leave concurrent operator navigation in place and record its effects', async t => {
  let writes = 0
  await fixture(t, async d => {
    const { figma, runtime, root } = d
    const [original, other] = figma.root.children
    const otherRoots = other.children.slice()
    const originalSelection = original.selection
    editableFrames(figma, { layout:true })
    const drawn = await d.apply(await d.propose())
    assert.equal(drawn.status, 'verified')
    assert.equal(figma.currentPage, other)
    assert.deepEqual(other.children, otherRoots)
    const draft = figma.root.children.at(-1)
    const frame = draft.children[0]
    const from = drawn.operation
    const target = targetFor(root, from)
    const revised = await d.apply(await observeDocument(root, target, runtime,
      { action:'preview-revision', input:{ from, baseline:basename(drawn.directory),
        edits:[{frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5}] } }))
    assert.equal(revised.status, 'verified')
    assert.equal(revised.viewChangedDuringWrite, true)
    assert.equal(revised.pageChangedSinceWrite, true)
    assert.equal(revised.viewUnchanged, false)
    assert.equal(figma.currentPage, draft)
    assert.deepEqual(draft.selection, [frame])
    assert.equal(inspect(root, revised.operation).status, 'verified')
    figma.viewport.zoom += 0.5
    const observed = await observeDocument(root, target, runtime, {action:'verify', operation:revised.operation})
    assert.equal(observed.viewportBaseline, basename(revised.directory))
    assert.equal(observed.writerViewHash, revised.writerViewHash)
    assert.equal(inspect(root, revised.operation).status, 'verified')
    const promoted = await d.apply(await observeDocument(root, target, runtime, {
      action:'preview-promotion', input:{from:revised.operation, baseline:basename(revised.directory),
        frame:frame.id, newPage:'Copy without navigation'} }))
    assert.equal(promoted.status, 'verified')
    assert.equal(promoted.viewChangedDuringWrite, true)
    assert.equal(promoted.viewportChangedSinceWrite, true)
    assert.equal(promoted.selectionChangedSinceWrite, true)
    assert.equal(inspect(root, promoted.operation).status, 'verified')
    assert.equal(figma.currentPage, draft)
    assert.deepEqual(draft.selection, [frame.children[0]])
    assert.deepEqual(figma.viewport.center, {x:125, y:700})
    assert.equal(original.selection, originalSelection)
    assert.equal(writes, 3)
    assert.equal(d.driver.launches, d.launches + 1)
    // The actual writer measurement is still required and hash checked.
    const file = join(revised.beforeDirectory, '..', 'writer-view.json')
    const record = JSON.parse(readFileSync(file))
    assert.equal(record.view.page, draft.id)
    record.view.zoom++
    writeFileSync(file, JSON.stringify(record))
    assert.equal(inspect(root, revised.operation).status, 'damaged')
  }, { fetch(url, _, state) {
    if (!url.endsWith('/task/authorize')) return
    const { document:f } = state
    writes++
    if (writes === 1) f.currentPage = f.root.children[1]
    if (writes === 2) {
      f.currentPage = f.root.children.at(-1)
      f.currentPage.selection = [f.currentPage.children[0]]
    }
    if (writes === 3) {
      f.currentPage.selection = [f.currentPage.children[0].children[0]]
      f.viewport.center = {x:125, y:700}
    }
  } })
})

test('a reference edit during navigation still blocks drawing before the first page is created', async t => {
  await fixture(t, async d => {
    const proposal = await d.propose()
    await assert.rejects(d.apply(proposal), /stale-baseline|unresolved|reference-changed/)
    assert.equal(d.stats.pages, 0)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 1)
    assert.equal(d.figma.currentPage, d.figma.root.children[1])
  }, { fetch(url, _, state) {
    if (!url.endsWith('/task/authorize')) return
    const f = state.document
    f.currentPage = f.root.children[1]
    f.root.children[0].children[0].children[0].characters = 'Concurrent change'
  } })
})

test('a native factory cannot claim an existing root after navigation', async t => {
  await fixture(t, async d => {
    const page = d.figma.root.children[1]
    const original = page.children[0]
    d.figma.createFrame = () => original
    await assert.rejects(d.apply(await d.propose()), /placement-uncertain|unresolved/)
    assert.equal(d.figma.currentPage, page)
    assert.equal(page.children.length, 1)
    assert.equal(page.children[0], original)
    assert.equal(original.parent, page)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 1)
  }, { fetch(url, _, state) {
    if (url.endsWith('/task/authorize')) state.document.currentPage = state.document.root.children[1]
  } })
})

test('read-only recovery after navigation never attributes an unchanged view to an interrupted writer', async t => {
  let interrupted = false
  await fixture(t, async d => {
    const { figma, runtime, root } = d
    editableFrames(figma, {})
    const drawn = await d.apply(await d.propose())
    const from = drawn.operation
    const frame = figma.root.children.at(-1).children[0]
    const revision = await observeDocument(root, targetFor(root, from), runtime,
      { action:'preview-revision', input:{ from, baseline:basename(drawn.directory),
        frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5 } })
    const { operation } = revision.plan
    const report = await d.apply(revision).catch(async error => {
      assert.equal(error.message, 'write-unresolved')
      return observeDocument(root, targetFor(root, operation), runtime, { action:'reconcile', operation })
    })
    assert.equal(interrupted, true)
    assert.equal(report.status, 'verified')
    assert.equal(report.acknowledged, false)
    assert.equal(report.viewUnchanged, false)
    assert.equal(report.viewDuringWriteUnknown, true)
    assert.equal(report.pageChangedSinceWrite, true)
    assert.equal(inspect(root, operation).status, 'verified')
    assert.equal(figma.currentPage, figma.root.children[1])
    assert.equal(frame.children[0].opacity, 0.5)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 2)
  }, { fetch(url, data, state) {
    if (url.endsWith('/task/complete') && JSON.parse(data.body).result?.property === 'opacity') {
      interrupted = true
      state.document.currentPage = state.document.root.children[1]
      throw Error('simulated-disconnect')
    }
  } })
})

test('a wrong streamed frame leaves the draw unverified until a complete read, never a second write', async t => {
  let wrong = true
  await fixture(t, async d => {
    writeFileSync(d.input.recipe, 'export async function three(figma) { return Array.from({length:3}, () => figma.createFrame()) }')
    const proposal = await d.propose()
    const { operation } = proposal.plan
    await assert.rejects(d.apply(proposal), /invalid-draft-frames|created-unverified/)
    assert.equal(inspect(d.root, operation).status, 'created-unverified')
    assert.equal(d.stats.pages, 1)
    wrong = false
    const proof = await observeDocument(d.root, targetFor(d.root, operation), d.runtime, {action:'review',operation})
    assert.equal(proof.status, 'verified')
    assert.equal(proof.frames.length, 3)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 1)
  }, { blank:true, fetch(url, data) {
    if (wrong && url.endsWith('/task/frame')) data.body = JSON.stringify({...JSON.parse(data.body), id:'999:999'})
  } })
})

test('losing both a preflight and a submission reply repeats only observations', t =>
  fixture(t, async d => {
    const plan = await d.propose()
    const { operation } = plan.plan
    const trace = []
    let decisions = 0
    const write = Socket.prototype.write
    t.mock.method(Socket.prototype, 'write', function (chunk, ...rest) {
      if (typeof chunk === 'string' && chunk.startsWith('{') && chunk.includes(operation)) {
        const job = JSON.parse(chunk)
        if (job.operation === operation && ['preflight','explore','reconcile'].includes(job.action)) {
          const drop = job.action === 'explore' || (job.action === 'preflight' && !trace.length)
          trace.push(job.action)
          if (drop) {
            const emit = this.emit
            this.emit = function (event, ...args) {
              if (event !== 'data') return emit.call(this, event, ...args)
              this.emit = emit
              this.destroy()
              return true
            }
          }
        }
      }
      return write.call(this, chunk, ...rest)
    })
    const result = await d.apply(plan, () => { decisions++ })
    assert.deepEqual(trace, ['preflight','preflight','explore','reconcile'])
    assert.equal(result.status, 'verified')
    assert.deepEqual(result.recovery, {mode:'read-only', replayed:false})
    assert.equal(decisions, 1)
    assert.equal(d.stats.pages, 1)
    assert.equal(d.driver.endpoints.filter(p => p === '/task/authorize').length, 1)
  }))

test('a lost CLI reply reconciles from a fresh resident without repeating an authorized creation', t =>
  fixture(t, async d => {
    const proposal = await d.propose()
    const { operation } = proposal.plan
    const proof = await d.apply(proposal)
    const info = await d.status()
    await reuse(paths(d.root).socket + '.r', {action:'stop', resident:info.resident})
    d.figma.currentPage = d.figma.root.children.at(-1)
    const recovered = await recoverWrite(d.root, operation, d.runtime, Error('reader-disconnected'))
    assert.equal(recovered.status, 'verified')
    assert.deepEqual(recovered.files, proof.files)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 1)
    assert.equal(d.stats.pages, 1)
    assert.notEqual((await d.status()).resident, info.resident)
    await assert.rejects(d.apply(proposal), /operation-not-prepared/)
    assert.equal(d.stats.pages, 1)
  }))

test('a different recipe can start once when the old owner retires during the handoff check', t =>
  fixture(t, async d => {
    const first = await d.apply(await d.propose())
    const { title, recipe } = d.input
    const { resident } = await d.status()
    let checks = 0
    d.runtime.driver.health = async () => {
      checks++
      await reuse(paths(d.root).socket + '.r', { action:'stop', resident })
      return restartable
    }
    const next = await prepareExplore(d.root, { title, recipe, page:'Another',
      'from-node':d.figma.currentPage.children[0].id }, d.runtime)
    assert.equal(checks, 1)
    assert.notEqual(first.operation, next.plan.operation)
    assert.equal(d.driver.launches, d.launches + 2)
    assert.equal(d.stats.pages, 1)
  }, {legacy:true}))

test('direct keyed authors wait through a foreground refusal before staging once', t =>
  fixture(t, async d => {
    const launch = d.driver.launch
    let attempts = 0, waits = 0
    d.driver.launch = options => {
      if (++attempts === 1) throw Error('figma-foreground')
      return launch(options)
    }
    d.driver.pairingDelay = async () => { waits++ }
    const proposal = await d.propose()
    assert.equal(waits, 1)
    assert.equal(attempts, 2)
    assert.equal(d.driver.launches, d.launches + 1)
    assert.equal(inspect(d.root, proposal.plan.operation).issued, false)
  }))

test('a managed handoff keeps the resident until passive checks clear, then pairs once', t =>
  fixture(t, async d => {
    const first = await d.propose()
    const { resident } = await d.status()
    let probes = 0, waits = 0
    d.driver.health = async ({title, backgroundKey}) => {
      assert.equal(title, d.input.title)
      assert.equal(backgroundKey, key)
      probes++
      return probes === 1 ? { reason:'figma-foreground' } : probes === 2 ? { reason:'menu-busy' } : restartable
    }
    d.driver.pairingDelay = async () => {
      waits++
      assert.equal((await d.status()).resident, resident)
      assert.equal(d.driver.launches, d.launches + 1)
    }
    const next = await d.propose()
    assert.equal(waits, 2)
    assert.equal(probes, 3)
    assert.equal(d.driver.launches, d.launches + 2)
    assert.notEqual((await d.status()).resident, resident)
    assert.notEqual(first.plan.operation, next.plan.operation)
    assert.equal(inspect(d.root, first.plan.operation).status, 'prepared')
    assert.equal(d.stats.pages, 0)
  }, {legacy:true}))

test('a new proposal created and detached during handoff keeps its resident', t =>
  fixture(t, async d => {
    editableFrames(d.figma, {hooks:{}})
    const created = await d.apply(await d.propose())
    const from = created.operation
    const { resident } = await d.status()
    const frame = d.figma.root.children.at(-1).children[0]
    let revision
    d.driver.health = async () => revision ? restartable : { reason:'figma-foreground' }
    d.driver.pairingDelay = async () => {
      revision = await observeDocument(d.root, targetFor(d.root, from), d.runtime,
        { action:'preview-revision', input:{ from, baseline:basename(created.directory),
          frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5 } })
    }
    await assert.rejects(d.propose(), /author-busy/)
    assert.equal((await d.status()).resident, resident)
    assert.equal(inspect(d.root, revision.plan.operation).status, 'prepared')
    assert.equal((await d.apply(revision)).status, 'verified')
    assert.equal(d.driver.launches, d.launches + 1)
  }, {legacy:true}))

test('a write left unverified while its owner exits blocks a replacement', t =>
  fixture(t, async d => {
    const first = await d.propose()
    d.driver.health = async () => d.stats.pages ? restartable : { reason:'menu-busy' }
    d.driver.pairingDelay = async () => {
      d.stats.failRender = true
      await assert.rejects(d.apply(first), /created-unverified/)
    }
    await assert.rejects(d.propose(), /write-unresolved/)
    assert.equal(await d.status(), null)
    assert.equal(inspect(d.root, first.plan.operation).status, 'created-unverified')
    assert.equal(d.driver.launches, d.launches + 1)
    assert.equal(d.stats.pages, 1)
  }, {legacy:true}))

test('a revision left unverified during handoff keeps the active resident', t =>
  fixture(t, async d => {
    const hooks = {}
    editableFrames(d.figma, {hooks})
    const created = await d.apply(await d.propose())
    const from = created.operation
    const { resident } = await d.status()
    const frame = d.figma.root.children.at(-1).children[0]
    const revision = await observeDocument(d.root, targetFor(d.root, from), d.runtime,
      { action:'preview-revision', input:{ from, baseline:basename(created.directory),
        frame:frame.id, node:frame.children[0].id, property:'opacity', value:0.5 } })
    d.driver.health = async () => hooks.stale ? restartable : { reason:'figma-foreground' }
    d.driver.pairingDelay = async () => {
      hooks.stale = true
      await assert.rejects(d.apply(revision), /revised-unverified/)
    }
    await assert.rejects(d.propose(), /write-unresolved/)
    assert.equal((await d.status()).resident, resident)
    assert.equal(inspect(d.root, revision.plan.operation).status, 'revised-unverified')
    assert.equal(d.driver.launches, d.launches + 1)
    assert.equal(d.stats.pages, 1)
  }, {legacy:true}))

test('a waiting handoff cannot stop a new owner of the same document', t =>
  fixture(t, async d => {
    await d.propose()
    const { resident } = await d.status()
    let replacement
    d.driver.health = async () => replacement ? restartable : { reason:'figma-foreground' }
    d.driver.pairingDelay = async () => {
      await d.control({ action:'stop', resident })
      await d.propose()
      replacement = (await d.status()).resident
    }
    await assert.rejects(d.propose(), /resident-mismatch/)
    assert.notEqual(replacement, resident)
    assert.equal((await d.status()).resident, replacement)
    assert.equal(d.driver.launches, d.launches + 2)
    assert.equal(d.stats.pages, 0)
  }, {legacy:true}))

test('two unseen recipes and a return to the earlier draft share one paired document', t =>
  fixture(t, async d => {
    const first = await d.propose()
    const proof = await d.apply(first)
    const prior = await d.status()
    await assert.rejects(prepareExplore(d.root, { title:d.input.title, recipe:d.input.recipe,
      page:'Unbound', 'from-node':d.figma.currentPage.children[0].id }, { ...d.runtime, backgroundKey:undefined }),
    /resident-handoff-required/)
    const {title, recipe} = d.input
    const input = {title, recipe, page:'Another', 'from-node':d.figma.currentPage.children[0].id}
    await assert.rejects(prepareExplore(d.root, input, { ...d.runtime, backgroundKey:'Z'.repeat(22) }), /document-mismatch/)
    assert.equal((await d.status()).resident, prior.resident)
    writeFileSync(recipe,'export async function third(figma) { return [figma.createFrame()] }')
    const next = await prepareExplore(d.root, input, d.runtime)
    assert.equal((await d.status()).resident, prior.resident)
    assert.equal((await d.status()).rounds, 2)
    assert.equal((await d.apply(next)).status, 'verified')
    const reviewed = await observeDocument(d.root, targetFor(d.root, first.plan.operation), d.runtime,
      { action:'review',operation:first.plan.operation })
    assert.equal(reviewed.status, 'verified')
    assert.equal((await d.status()).from, first.plan.operation)
    assert.equal((await d.status()).resident, prior.resident)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 2)
    assert.equal(d.driver.launches, d.launches+1)
    assert.equal(d.stats.pages, 2)
    assert.equal(d.figma.root.children.at(-2).id,proof.pageId)
  }))

test('a cold interruption before the Pair press retains one entry, one grant and one write', t =>
  fixture(t, async d => {
    const launch=d.driver.launch
    const entry=paths(d.root).code
    const before=d.driver.endpoints.length
    let checks=0, attempts=0, staged, decisions=0
    d.driver.pairingDelay=async()=>{}
    d.driver.health=async()=>{checks++;return restartable}
    d.driver.launch=async options=>{
      if (++attempts===1) {
        await options.onReady({documentKey:'unavailable'})
        staged=readFileSync(entry)
        throw Error('pair-start-interrupted')
      }
      assert.deepEqual(readFileSync(entry),staged)
      return launch(options)
    }
    const proposal=await d.propose()
    assert.equal(inspect(d.root,proposal.plan.operation).issued,false)
    const result=await d.apply(proposal,()=>{decisions++})
    assert.equal(result.status,'verified')
    assert.deepEqual([checks,attempts,decisions,d.stats.pages],[1,2,1,1])
    assert.equal(d.driver.endpoints.slice(before).filter(p=>p==='/claim').length,1)
    assert.equal(d.driver.endpoints.filter(p=>p==='/task/authorize').length,1)
  }))

test('ambiguous Pair delivery remains terminal even when an earlier write needs observation', t =>
  fixture(t, async d=>{
    const proposal=await d.propose()
    const result=await d.apply(proposal)
    const {resident}=await d.status()
    await d.control({action:'stop',resident})
    let attempts=0
    d.driver.launch=async options=>{
      attempts++
      await options.onReady({documentKey:'unavailable'})
      throw Error('dispatch-interrupted')
    }
    await assert.rejects(recoverWrite(d.root,result.operation,d.runtime,Error('reader-disconnected')),/reader-disconnected/)
    assert.equal(attempts,1)
    assert.equal(d.stats.pages,1)
    assert.equal(d.driver.endpoints.filter(p=>p==='/task/authorize').length,1)
    assert.equal(inspect(d.root,result.operation).status,'verified')
  }))

test('a partial Desktop recipe collects separate page evidence automatically without a second permit', t =>
  fixture(t, async d => {
    const page = d.figma.createPage()
    page.name = 'Interrupted'
    const destination = d.figma.createPage()
    destination.name = 'Other existing work'
    const selected = d.figma.currentPage
    const propose = id => prepareExplore(d.root, {title:d.input.title, recipe:d.input.recipe,
      'native-only':true, destination:id, options:JSON.stringify(d.input.options)}, d.runtime)
    const failed = await propose(page.id)
    const create = d.figma.createText
    d.figma.createText = () => { throw Error('interrupted') }
    await assert.rejects(d.apply(failed))
    d.figma.createText = create
    const row = inspect(d.root, failed.plan.operation)
    assert.equal(row.status, 'write-unresolved')
    assert.equal(row.latestAttempt?.reason, 'draft-checkpoint-missing')
    assert.equal(row.heldAppend?.pageId, page.id)
    assert.equal(row.heldAppend.observedAdditions, 1)
    assert.equal(d.driver.endpoints.filter(p => p === '/task/authorize').length, 1)
    assert.equal(page.children.length, 1)
    writeFileSync(d.input.recipe, readFileSync(d.input.recipe,'utf8').replace("'One', 'Two'", "'Three', 'Four'"))
    const result = await d.apply(await propose(destination.id))
    assert.equal(result.status, 'verified')
    assert.equal(result.pageId, destination.id)
    assert.equal(d.driver.endpoints.filter(p => p === '/task/authorize').length, 2)
    assert.equal(page.children.length, 1)
    assert.equal(d.figma.currentPage, selected)
    assert.deepEqual(inspect(d.root, failed.plan.operation).heldAppend, row.heldAppend)
  }))

test('document bridge appends two recipes to one existing page and refuses a changed sibling before mutation', t =>
  fixture(t, async d => {
    const page = d.figma.createPage()
    page.name = 'Existing'
    const propose = () => prepareExplore(d.root, {title:d.input.title, recipe:d.input.recipe,
      'native-only': true, destination:page.id, options:JSON.stringify(d.input.options)}, d.runtime)
    const firstProposal = await propose()
    const first = await d.apply(firstProposal)
    assert.equal(first.pageId, page.id)
    const secondProposal = await propose()
    const begin = d.driver.endpoints.length
    assert.equal((await d.apply(secondProposal)).pageId, page.id)
    // One independent observer, the writer's own fresh comparison, and
    // a separate post-write observer. No duplicate read before the writer.
    const calls = d.driver.endpoints.slice(begin)
    assert.deepEqual(calls.filter(p => ['/task/complete','/task/authorize'].includes(p)),
      ['/task/complete','/task/authorize','/task/complete','/task/complete'])
    for (const {plan} of [firstProposal,secondProposal]) {
      assert.equal(inspect(d.root, plan.operation).issued, true)
      assert.equal(inspect(d.root, plan.operation).status, 'verified')
    }
    assert.equal(d.stats.pages, 1)
    assert.equal(d.driver.launches, d.launches + 1)
    assert.equal(page.children.length, 4)
    const next = await propose()
    await assert.rejects(d.apply(next, () => { page.children[0].children[0].characters = 'Concurrent' }), /stale-baseline|destination-changed/)
    assert.equal(inspect(d.root, next.plan.operation).issued, false)
    assert.equal(inspect(d.root, next.plan.operation).status, 'prepared')
    assert.equal(existsSync(join(d.root,'operations',next.plan.operation,'started.json')), false)
    // /authorize supplies fresh evidence. The third request was refused
    // before issuing a permit or invoking the drawing.
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length, 3)
    assert.equal(page.children.length, 4)
  }))

test('replacing the recipe during a resident append recheck spends no proposal', async t => {
  let replace
  await fixture(t, async d => {
    const page = d.figma.createPage()
    page.name = 'Existing'
    const next = await prepareExplore(d.root, {title:d.input.title, recipe:d.input.recipe,
      'native-only':true, destination:page.id, options:JSON.stringify(d.input.options)}, d.runtime)
    replace = () => writeFileSync(d.input.recipe, readFileSync(d.input.recipe,'utf8') + '\n// edited')
    await assert.rejects(d.apply(next), /recipe-changed/)
    assert.equal(inspect(d.root, next.plan.operation).status,'prepared')
    assert.equal(page.children.length,0)
    assert.equal(d.driver.endpoints.filter(p=>p==='/task/authorize').length,1)
  }, { fetch(url) { if (url.endsWith('/task/authorize')) replace() } })
})

const tabReady = {ready:true,route:'tab',inactive:true,registered:true,launchVerified:false}
const otherRead = (d, title = 'Another project', fileKey = 'B'.repeat(22)) =>
  run({action:'read',target:{title,fileKey},request:{kind:'index'},once:true},
    {root:d.root, driver:d.driver, launch:async () => ({cold:true})})

test('cross-document access only yields an idle resolved worker to a distinct reachable document', t =>
  fixture(t, async d => {
    let probes = 0
    d.driver.restartHealth = async () => restartable
    d.driver.routeHealth = async () => { probes++; return tabReady }
    const proposal = await d.propose()
    const passive = await run({action:'health',target:{title:'Another project'},backgroundKey:'B'.repeat(22)},
      {root:d.root,driver:d.driver})
    assert.equal(passive.desktop.reason,'another-document')
    assert.equal(passive.userActionRequired,false)
    const {resident} = await d.status()
    await assert.rejects(otherRead(d), /route-owner-busy/)
    await d.apply(proposal, async () => {
      await assert.rejects(otherRead(d), /author-busy|resident-attached/)
    })
    await assert.rejects(otherRead(d, d.input.title), /document-mismatch/)
    await assert.rejects(otherRead(d, 'Renamed', key), /document-mismatch/)
    await d.control({action:'hold',resident})
    await assert.rejects(otherRead(d), /route-owner-busy/)
    assert.equal(probes,0)
    await d.control({action:'release',resident})
    const {from,attachments} = await d.status()
    await assert.rejects(d.control({action:'yield-route',resident,from,attachments,
      titleHash:digest('Another project'),fileHash:digest('B'.repeat(22)),deadline:deadline(-1)}), /pairing-deferred/)
    assert.equal((await d.status()).resident,resident)
    d.driver.routeHealth = async () => ({ready:false,reason:'route-view-busy'})
    await assert.rejects(otherRead(d), /route-view-busy/)
    assert.equal((await d.status()).resident,resident)
    d.driver.routeHealth = async () => {
      await d.control({action:'hold',resident})
      return tabReady
    }
    await assert.rejects(otherRead(d), /route-owner-busy/)
    await d.control({action:'release',resident})
    d.driver.routeHealth = async () => tabReady
    assert.deepEqual(await otherRead(d), {cold:true})
    assert.equal(await d.status(),null)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length,1)
  }))

test('upgrade accounts for all older rounds and checks the lease again after the route probe', t =>
  fixture(t, async d => {
    d.driver.restartHealth = async () => restartable
    await d.apply(await d.propose())
    d.input.page = 'Another round'
    await d.apply(await d.propose())
    const info = await d.status()
    assert.equal(info.rounds,2)
    await d.control({action:'stop',resident:info.resident})
    delete info.routeHandoff
    const handoffs = []
    let held = false
    const close = await openSocket(paths(d.root).socket+'.r', async command => {
      if (command.action === 'status') return {...info,...(held && {creativeHoldUntil:'held'})}
      if (command.action === 'match') throw Error('document-mismatch')
      assert.equal(command.action,'handoff')
      handoffs.push(command)
      return {resident:info.resident,stopped:true}
    })
    try {
      d.driver.routeHealth = async () => {held=true;return tabReady}
      await assert.rejects(otherRead(d),/route-owner-busy/)
      assert.equal(handoffs.length,0)
      held=false
      d.driver.routeHealth = async () => tabReady
      info.rounds++
      await assert.rejects(otherRead(d),/route-owner-busy/)
      info.rounds--
      assert.deepEqual(await otherRead(d),{cold:true})
      assert.equal(handoffs.length,1)
      assert.equal(handoffs[0].title,d.input.title)
      assert.equal(handoffs[0].hadProposal,false)
      assert.equal(handoffs[0].attachments,info.attachments)
    } finally { close() }
  }))
