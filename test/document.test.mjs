import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { basename } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { setup } from './support/drawing.mjs'
import { editableFrames } from './support/editable.mjs'
import { prepareExplore } from '../src/explore.mjs'
import { startAuthor } from '../src/author.mjs'
import { observeDocument, recoverWrite, targetFor } from '../src/document.mjs'
import { paths } from '../src/local.mjs'
import { reuse } from '../src/socket.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { inspect } from '../src/journal.mjs'
import { run } from '../src/main.mjs'

const key = 'A'.repeat(22)
async function fixture(t, work, options = {}) {
  const d = await setup(t, options)
  const { root, input, driver, figma } = d
  const launches = driver.launches
  const launch = driver.launch
  driver.launch = async options => ({ ...await launch(options), async readPairingCode() { return driver.code } })
  const runtime = { ...d.runtime, backgroundKey:key, launchResident:job =>
    startAuthor(root, job.from, { ...d.runtime, ...job, resident:true }) }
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
  const propose = () => prepareExplore(root, { title:input.title, page:input.page,
    recipe:input.recipe, options:JSON.stringify(input.options),
    ...(options.blank ? { blank:true } : { 'from-node':figma.currentPage.children[0].id }) }, runtime)
  try { await work({ ...d, runtime, apply, propose, status, launches }) }
  finally {
    const info = await status()
    if (info && !info.attached) await control({ action:'stop', resident:info.resident })
  }
}

test('one pairing spans proposal, creation, independent verification, keyed reads, revision and promotion', t =>
  fixture(t, async d => {
    const { figma, root, driver, input, launches, runtime } = d
    editableFrames(figma, { hooks:{} })
    const proposal = await d.propose()
    const from = proposal.plan.operation
    const info = await d.status()
    const entry = readFileSync(paths(root).code, 'utf8')
    assert.ok(entry.includes('drawTwin'))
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
    const original = figma.currentPage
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
    figma.currentPage = original
    const frame = page.children[0]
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
    assert.equal(figma.currentPage, original)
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

test('navigation during an export discards partial images and retries only the read on the same pairing', async t => {
  let frames = 0, active
  await fixture(t, async d => {
    writeFileSync(d.input.recipe, 'export async function three(figma) { return Array.from({length:3}, () => figma.createFrame()) }')
    const proposal = await d.propose()
    const proof = await d.apply(proposal)
    assert.equal(proof.status,'verified')
    assert.equal(proof.frames.length,3)
    assert.equal(frames,5)
    assert.equal(d.figma.currentPage,active)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/discard-frames').length,1)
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

test('continuous navigation withholds verification but preserves the connection for a later read', async t => {
  let moving = false
  await fixture(t, async d => {
    writeFileSync(d.input.recipe, 'export async function three(figma) { return Array.from({length:3}, () => figma.createFrame()) }')
    const proposal = await d.propose()
    const { operation } = proposal.plan
    const proof = await d.apply(proposal)
    const owner = (await d.status()).resident
    const verify = () => observeDocument(d.root, targetFor(d.root, operation), d.runtime, {action:'review',operation})
    moving = true
    await assert.rejects(verify(), /context-changed/)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/discard-frames').length,2)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/view-moved').length,1)
    assert.equal(inspect(d.root,operation).latestAttempt.reason,'context-changed')
    moving = false
    assert.deepEqual((await verify()).files, proof.files)
    assert.equal((await d.status()).resident,owner)
    assert.equal(d.driver.launches,d.launches+1)
    assert.equal(d.driver.endpoints.filter(path => path === '/task/authorize').length,1)
  }, { blank:true, fetch(url, data, state) {
    if (moving && url.endsWith('/task/frame')) state.document.viewport.zoom += 0.1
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

test('a new static recipe hands off only its own idle, keyed resident', t =>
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
    assert.notEqual((await d.status()).resident, prior.resident)
    assert.equal((await d.apply(next)).status, 'verified')
    assert.equal(d.driver.launches, d.launches+2)
    assert.equal(d.stats.pages, 2)
    assert.equal(d.figma.root.children.at(-2).id,proof.pageId)
  }))
