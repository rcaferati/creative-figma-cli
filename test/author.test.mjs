import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { editableFrames } from './support/editable.mjs'
import { setup, multiDraft } from './support/drawing.mjs'
import { startAuthor, sendAuthor } from '../src/author.mjs'
import { apply, prepareExplore } from '../src/explore.mjs'
import { runReadyWrite } from '../src/ready-write.mjs'
import { authCommand, automaticAuthorization } from '../src/authorization.mjs'
import { inspect } from '../src/journal.mjs'
import { context } from '../src/context.mjs'
import { focus } from '../src/focus.mjs'
import { digest, paths, ready } from '../src/local.mjs'
import { openSocket, reuse } from '../src/socket.mjs'
import { once, uuid } from '../src/plan.mjs'
import { previewPromotion } from '../src/promote.mjs'
import { applyRevision, previewRevision } from '../src/revise.mjs'

function command({ plan, digest }) {
  const { action, operation } = plan
  return { action, operation, grant: { operation, approve: digest } }
}

// Only the mock editor uses fixture grants. Keep send() a single request
// so protocol tests can exercise missing, stale and mismatched proofs.
async function write(send, { action, operation, grant }) {
  const { preflight } = await send({ action: 'preflight', operation })
  return send({ action, operation, preflight, grant })
}

// Each ticket has its own endpoint sequence. A write uses two observers
// before the writer (preflight and live recheck), then a fresh verifier.
const writeTasks = [['complete'], ['complete'], ['authorize', 'captured', 'complete'], ['complete']]

async function draft(t, { multi, derive, layout, documentHash } = {}) {
  const hooks = {}
  const tasks = new Map()
  const ctx = await setup(t, { documentHash, fetch(url, { headers }) {
    const path = new URL(url).pathname
    if (path === '/next') return hooks.poll?.()
    if (!path.startsWith('/task/')) return
    const ticket = headers['X-Creative-Figma']
    if (!tasks.has(ticket)) tasks.set(ticket, [])
    tasks.get(ticket).push(path.slice('/task/'.length))
    return hooks.fetch?.(url)
  } })
  const { figma, root, driver, runtime } = ctx
  const clones = editableFrames(figma, { layout, hooks })
  let original = multi ? await multiDraft(ctx) : await ctx.execute()
  if (derive) {
    const sourcePage = figma.root.children.at(-1)
    const before = JSON.stringify(sourcePage)
    const { title, recipe } = ctx.input
    const sources = original.frames.map(f => f.id).join(',')
    writeFileSync(recipe, `export async function copyBoth(api, page) {
      return api.sourceIds.map(id => api.cloneIn(page, id))
    }`)
    const proposal = await prepareExplore(root, {
      title, recipe, sources, page: 'Derived drafts', derive: true
    }, runtime)
    const { operation, grant } = command(proposal)
    original = await apply(root, operation, recipe, () => grant, runtime)
    assert.equal(JSON.stringify(sourcePage), before)
    ctx.initialPage = { sourcePage, before }
  }
  const from = original.operation
  const [cover, second] = figma.root.children.at(-1).children
  const target = cover.children[0]
  const writes = []
  let opacity = target.opacity
  Object.defineProperty(target, 'opacity', {
    get: () => opacity,
    set(value) { opacity = value; writes.push(value) }
  })
  const source = { from, baseline: basename(original.directory) }
  const revision = command(previewRevision(root, {
    ...source, frame: cover.id, node: target.id, property: 'opacity', value: 0.5
  }))
  const promotion = command(await previewPromotion(root, {
    ...source, frame: second.id, newPage: 'Chosen'
  }, runtime))
  await Promise.all(driver.plugins)
  const { launches, closed, launch } = driver
  const releases = []
  const start = driver.endpoints.length
  const count = path => driver.endpoints.slice(start).filter(p => p.endsWith(path)).length
  driver.launch = async options => {
    const desktop = await launch(options)
    return { ...desktop, ...(options.backgroundKey ? { readPairingCode: async () => driver.code } : {}), close() {
      releases.push({ binds: count('/bind'), checks: driver.checks })
      desktop.close()
    } }
  }
  return { ...ctx, original, from, target, second, revision, promotion, clones, writes, hooks,
    releases, launches, closed, count, tasks }
}

// End before drawing.mjs waits for all simulated plugins, even on assertion failure.
async function attached(t, run, options = {}, draftOptions) {
  const d = await draft(t, draftOptions)
  const controller = new AbortController()
  const info = await startAuthor(d.root, d.from,
    { ...d.runtime, signal: controller.signal, idle: 15000, ...options })
  const send = job => sendAuthor(d.root, { session: info.session, ...job })
  try {
    assert.equal(info.desktopReleased, true)
    assert.equal(info.writeAuthority, false)
    await run({ ...d, send, info, write: job => write(send, job) })
  } finally {
    try { await send({ action: 'end' }) } catch { /* already retired */ }
    controller.abort()
  }
}

// The resident's lifetime is independent of each attached author's handle.
// Exercise the real session, journal and plugin transport with a fake editor.
async function residentFixture(t, run, idle = 15000, options) {
  const d = await draft(t, options)
  const controller = new AbortController()
  const info = await startAuthor(d.root, d.from, {
    ...d.runtime, signal: controller.signal, resident: true, idle
  })
  const address = paths(d.root).socket + '.r'
  const control = job => reuse(address, job)
  const attach = () => control({ action:'attach', resident:info.resident, from:d.from })
  const send = (session, job) => sendAuthor(d.root, { session, ...job })
  try {
    assert.equal(info.session, undefined)
    assert.equal(info.writeAuthority, false)
    assert.equal(info.attached, false)
    assert.equal(d.count('/pulse'), 1)
    await run({ ...d, info, attach, control, send,
      write: (session, job) => write(request => send(session, request), job) })
  } finally {
    controller.abort()
  }
}

test('a pre-upgrade explicit author cannot supply a desktop write preflight', async t => {
  const d = await setup(t)
  const session = randomUUID(), operation = randomUUID()
  const stop = await openSocket(paths(d.root).socket+'.a', command => {
    assert.equal(command.action,'preflight')
    return {operation, action:'revise', digest:'a'.repeat(64), preflight:randomUUID(),
      desktopReleased:true, verifiedAt:new Date().toISOString(), writeAuthority:false}
  })
  try {
    await assert.rejects(sendAuthor(d.root,{session,action:'preflight',operation}),/resident-handoff-required/)
  } finally { await stop() }
})

test('author preflight reports the exact proposal, has no write authority and leaves no journal entry', t =>
  attached(t, async d => {
    const { session } = d.info
    const raw = command => reuse(paths(d.root).socket + '.a', { session, ...command })
    const { operation, grant } = d.revision
    const request = { action: 'preflight', operation }
    await assert.rejects(raw({ ...request, grant }), /unexpected-options/)
    await assert.rejects(raw({ ...request, script: 'untrusted' }), /unexpected-options/)
    await assert.rejects(raw({ ...request, session: randomUUID() }), /author-session-mismatch/)
    await assert.rejects(raw({ ...request, operation: d.from }), /wrong-operation-kind/)
    for (const job of [d.revision, d.promotion]) {
      await assert.rejects(sendAuthor(d.root, { session, ...job }), /preflight-required/)
      await assert.rejects(raw(job), /preflight-required/)
    }
    await assert.rejects(raw({ ...d.revision, preflight: randomUUID() }), /preflight-required/)
    assert.equal(d.tasks.size, 0)
    for (const job of [d.revision, d.promotion]) {
      const { action, operation, grant } = job
      const directory = join(d.root, action === 'revise' ? 'revisions' : 'promotions', operation)
      const before = readdirSync(directory)
      const report = await d.send({ action: 'preflight', operation })
      assert.ok(uuid(report.preflight))
      assert.deepEqual(report, { operation, action, digest: grant.approve, writeAuthority: false,
        desktopReleased: true, preflight: report.preflight, verifiedAt: new Date(report.verifiedAt).toISOString() })
      assert.deepEqual(readdirSync(directory), before)
      assert.equal(inspect(d.root, operation).status, 'prepared')
      assert.equal((await d.send({ action: 'session-status' })).preflight, undefined)
      await assert.rejects(raw({ action, operation, preflight: report.preflight }), /independent-approval-required/)
    }
    assert.deepEqual([...d.tasks.values()], [['complete'], ['complete']])
    assert.deepEqual(d.writes, [])
    assert.deepEqual(d.clones, [])
    assert.equal(d.driver.launches, d.launches + 1)
  }))

test('preflight follows one proposal and grant, and cannot be refreshed by an explicit apply', t =>
  attached(t, async d => {
    const { operation, grant } = d.revision
    const observe = () => d.send({ action: 'preflight', operation })
    const expired = await observe()
    const fresh = await observe()
    assert.notEqual(fresh.preflight, expired.preflight)
    await assert.rejects(d.send(d.revision), /preflight-required/)
    await assert.rejects(d.send({ ...d.revision, preflight: expired.preflight }), /preflight-required/)
    await assert.rejects(d.send({ ...d.revision, preflight: undefined }), /preflight-required/)
    await assert.rejects(d.send({ ...d.promotion, preflight: (await observe()).preflight }), /preflight-required/)
    const { preflight } = await observe()
    await assert.rejects(d.send({ ...d.revision, preflight, grant: { ...grant, approve: d.promotion.grant.approve } }),
      /independent-approval-required/)
    await assert.rejects(d.send({ ...d.revision, preflight }), /preflight-required/)
    assert.equal(d.tasks.size, 4)
    for (const command of [{ action: 'review', operation: d.from }, { action: 'reconnect' }]) {
      const { preflight } = await observe()
      await d.send(command)
      const tasks = d.tasks.size
      await assert.rejects(d.send({ ...d.revision, preflight }), /preflight-required/)
      assert.equal(d.tasks.size, tasks)
    }
    assert.equal(d.count('/authorize'), 0)
    assert.equal(inspect(d.root, operation).status, 'prepared')
    const current = await observe()
    await d.send({ action: 'session-status' })
    const result = await d.send({ ...d.revision, preflight: current.preflight })
    assert.equal(result.status, 'verified')
    assert.deepEqual([...d.tasks.values()].slice(-4), writeTasks)
    assert.deepEqual(d.writes, [0.5])
  }))

test('resident detach and reattachment cannot transfer a preflight to the new author', t =>
  residentFixture(t, async d => {
    const first = await d.attach()
    const { operation } = d.promotion
    const { preflight } = await d.send(first.session, { action: 'preflight', operation })
    await d.send(first.session, { action: 'end' })
    const next = await d.attach()
    await assert.rejects(d.send(first.session, { ...d.promotion, preflight }), /author-session-mismatch/)
    await assert.rejects(d.send(next.session, { ...d.promotion, preflight }), /preflight-required/)
    assert.deepEqual([...d.tasks.values()], [['complete']])
    assert.equal(inspect(d.root, operation).status, 'prepared')
    const fresh = await d.send(next.session, { action: 'preflight', operation })
    const result = await d.send(next.session, { ...d.promotion, preflight: fresh.preflight })
    assert.equal(result.status, 'verified')
    const started = JSON.parse(readFileSync(join(d.root, 'promotions', operation, 'started.json'), 'utf8'))
    assert.equal(started.verifiedAt, fresh.verifiedAt)
    assert.deepEqual(Object.keys(started).sort(), ['at', 'authorizationMode', 'digest', 'operation', 'verifiedAt'])
    assert.equal(started.authorizationMode, 'manual')
    assert.equal(d.count('/authorize'), 1)
    assert.equal(d.clones.length, 1)
    assert.deepEqual([...d.tasks.values()], [['complete'], ...writeTasks])
    await d.send(next.session, { action: 'end' })
    await d.control({ action: 'stop', resident: d.info.resident })
  }))

test('a scoped resident author can write and verify, but a new attachment cannot reuse the session policy', t =>
  residentFixture(t, async d => {
    const { session } = await d.attach()
    await authCommand(d.root, ['scoped', '--session', session], async () => {})
    const { authorization } = automaticAuthorization(d.root, { action: 'promote' }, { session })
    const scoped = job => ({ ...job, grant: { ...job.grant, authorization } })
    const report = await d.write(session, scoped(d.promotion))
    assert.equal(report.status, 'verified')
    assert.equal(inspect(d.root, d.promotion.operation).authorizationMode, 'scoped')
    assert.deepEqual([...d.tasks.values()], writeTasks)
    await d.send(session, { action: 'end' })
    const next = await d.attach()
    assert.notEqual(next.session, session)
    await assert.rejects(d.write(next.session, scoped(d.revision)), /outside-authorization-scope/)
    assert.equal(inspect(d.root, d.revision.operation).status, 'prepared')
    assert.equal(d.count('/authorize'), 1)
    assert.deepEqual(d.writes, [])
    await d.send(next.session, { action: 'end' })
    await d.control({ action: 'stop', resident: d.info.resident })
  }))

test('a delayed session decision sees only the observer report and cannot authorize after another task', t =>
  attached(t, async d => {
    const { operation, grant } = d.revision
    const request = ask => runReadyWrite(d.root, { operation, session: d.info.session }, d.runtime, ask)
    let prompts = 0
    await assert.rejects(request(async report => {
      prompts++
      assert.deepEqual(report, { operation, action: 'revise', digest: grant.approve, desktopReleased: true,
        writeAuthority: false, verifiedAt: new Date(report.verifiedAt).toISOString() })
      assert.deepEqual([...d.tasks.values()], [['complete']])
      assert.equal(inspect(d.root, operation).status, 'prepared')
      throw Error('approval-declined')
    }), /approval-declined/)
    assert.equal(inspect(d.root, operation).status, 'prepared')
    await assert.rejects(request(async () => {
      prompts++
      assert.equal((await d.send({ action: 'review', operation: d.from })).status, 'verified')
      return grant
    }), /preflight-required/)
    assert.deepEqual([...d.tasks.values()], [['complete'], ['complete'], ['complete']])
    assert.deepEqual(d.writes, [])
    assert.equal(inspect(d.root, operation).status, 'prepared')
    let verifiedAt
    const result = await request(async report => {
      prompts++
      verifiedAt = report.verifiedAt
      assert.equal(d.count('/authorize'), 0)
      return grant
    })
    assert.equal(prompts, 3)
    assert.equal(result.status, 'verified')
    const started = JSON.parse(readFileSync(join(d.root, 'revisions', operation, 'started.json'), 'utf8'))
    assert.equal(started.verifiedAt, verifiedAt)
    assert.deepEqual(d.writes, [0.5])
    assert.deepEqual([...d.tasks.values()].slice(-4), writeTasks)
    assert.equal(d.driver.launches, d.launches + 1)
  }))

test('a proposal that expires during observation never reaches the session approval prompt', t =>
  attached(t, async d => {
    const { operation } = d.revision
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    d.hooks.fetch = url => {
      if (url.endsWith('/task/complete')) now += 16 * 60000
    }
    await assert.rejects(runReadyWrite(d.root, { operation, session: d.info.session }, d.runtime,
      () => assert.fail('expired proposal prompted')), /approval-expired/)
    assert.deepEqual([...d.tasks.values()], [['complete']])
    assert.deepEqual(d.writes, [])
    assert.equal(inspect(d.root, operation).status, 'prepared')
  }, { idle: 30 * 60000 }))

test('an otherwise valid replacement proposal cannot reuse the earlier observation', t =>
  attached(t, async d => {
    const { operation } = d.revision
    const { preflight } = await d.send({ action: 'preflight', operation })
    const path = join(d.root, 'revisions', operation, 'plan.json')
    const { plan } = JSON.parse(readFileSync(path, 'utf8'))
    plan.edit.value = 0.75
    const replacement = { plan, digest: digest(JSON.stringify(plan)) }
    writeFileSync(path, JSON.stringify(replacement))
    assert.equal(inspect(d.root, operation).status, 'prepared')
    await assert.rejects(d.send({ ...command(replacement), preflight }), /plan-changed/)
    assert.deepEqual([...d.tasks.values()], [['complete']])
    assert.deepEqual(d.writes, [])
    assert.equal(inspect(d.root, operation).status, 'prepared')
  }))

for (const kind of ['revision', 'promotion']) {
  test('a changed ' + kind + ' target fails both before and after the approval prompt without spending the proposal', t =>
    attached(t, async d => {
      const job = d[kind]
      const target = kind === 'revision' ? d.target : d.second.children[0]
      const stale = kind === 'revision' ? /stale-target/ : /stale-source/
      const request = ask => runReadyWrite(d.root, { operation: job.operation, session: d.info.session }, d.runtime, ask)
      let prompts = 0
      await assert.rejects(request(async () => {
        prompts++
        assert.deepEqual([...d.tasks.values()], [['complete']])
        target.name += ' changed'
        return job.grant
      }), stale)
      await assert.rejects(request(() => assert.fail('stale target prompted')), stale)
      assert.equal(prompts, 1)
      assert.deepEqual([...d.tasks.values()], [['complete'], ['complete'], ['complete']])
      assert.deepEqual(d.writes, [])
      assert.deepEqual(d.clones, [])
      assert.equal(inspect(d.root, job.operation).status, 'prepared')
    }))
}

test('resident carries every source across attachments, writes and independent observation', t =>
  residentFixture(t, async d => {
    const first = await d.attach()
    const review = { action: 'review', operation: d.from }
    assert.equal((await d.send(first.session, review)).status, 'verified')
    assert.equal((await d.write(first.session, d.revision)).status, 'verified')
    assert.equal((await d.send(first.session, { action: 'end' })).detached, true)
    const second = await d.attach()
    assert.equal((await d.write(second.session, d.promotion)).status, 'verified')
    assert.equal(d.count('/authorize'), 2)
    d.figma.root.children[1].children[0].children[0].characters = 'Stale source'
    await assert.rejects(d.send(second.session, review), /reference-changed/)
    assert.equal(d.count('/authorize'), 2)
  }, 15000, { multi: true }))

test('a swapped derivation marker blocks a follow-up before a permit or assignment', async t => {
  const d = await draft(t, { derive: true })
  const page = d.figma.root.children.at(-1)
  const key = 'creative-figma-completed'
  const marker = JSON.parse(page.getPluginData(key))
  marker.derivations[0].copy = marker.derivations[1].copy
  page.setPluginData(key, JSON.stringify(marker))
  await assert.rejects(applyRevision(d.root, d.revision.operation, () => d.revision.grant, d.runtime), /index-changed/)
  assert.equal(inspect(d.root, d.revision.operation).issued, false)
  assert.deepEqual(d.writes, [])
})

test('resident revises a derived cover and promotes its sibling after reattachment, preserving both sources', t =>
  residentFixture(t, async d => {
    const { sourcePage, before } = d.initialPage
    const first = await d.attach()
    assert.equal(d.clones.length, 2)
    assert.deepEqual(d.original.derivations.map(item => item.source), sourcePage.children.map(node => node.id))
    assert.deepEqual(d.original.derivations.map(item => item.copy), d.clones.map(node => node.id))
    const review = { action: 'review', operation: d.from }
    const baseline = await d.send(first.session, review)
    assert.equal(baseline.status, 'verified')
    assert.deepEqual(baseline.derivations, d.original.derivations)
    await assert.rejects(d.send(first.session, { ...d.revision, grant: d.grant }), /independent-approval-required/)
    assert.equal(d.count('/authorize'), 0)
    const revised = await d.write(first.session, d.revision)
    assert.equal(revised.status, 'verified')
    assert.equal(revised.pixels.changedPixels, 1)
    assert.deepEqual(d.writes, [0.5])
    const checked = await d.send(first.session, review)
    assert.equal(checked.status, 'verified')
    assert.equal(checked.derivedAfter, d.revision.operation)
    assert.notDeepEqual(checked.files['frame-1.png'], baseline.files['frame-1.png'])
    assert.deepEqual(checked.files['frame-2.png'], baseline.files['frame-2.png'])
    assert.equal(JSON.stringify(sourcePage), before)
    assert.equal((await d.send(first.session, { action: 'end' })).detached, true)
    const second = await d.attach()
    assert.notEqual(second.session, first.session)
    await assert.rejects(d.send(second.session, { ...d.promotion, grant: d.revision.grant }),
      /independent-approval-required/)
    assert.equal(d.count('/authorize'), 1)
    const promoted = await d.write(second.session, d.promotion)
    assert.equal(promoted.status, 'verified')
    assert.equal(promoted.copies[0].source, d.second.id)
    assert.equal(promoted.copies[0].copy, d.clones[2].id)
    assert.equal(promoted.copies[0].pixelChanges, 0)
    assert.equal(d.count('/authorize'), 2)
    assert.equal(d.count('/bind'), 1)
    assert.deepEqual(d.writes, [0.5])
    assert.equal(JSON.stringify(sourcePage), before)
    await d.send(second.session, { action: 'end' })
    await d.control({ action: 'stop', resident: d.info.resident })
  }, 15000, { derive: true }))

test('resident serializes attachment, detaches without replay and verifies both writes under separate grants', t =>
  residentFixture(t, async d => {
    const {resident} = d.info
    await assert.rejects(d.control({action:'attach',resident,from:randomUUID()}), /author-target-mismatch/)
    await assert.rejects(d.control({action:'attach',resident:randomUUID(),from:d.from}), /resident-mismatch/)
    await assert.rejects(d.control({action:'status',grant:d.revision.grant}), /invalid-resident-command/)
    await assert.rejects(d.control({action:'stop',resident,session:resident}), /invalid-resident-command/)
    const candidates = await Promise.allSettled([d.attach(),d.attach()])
    const attached = candidates.filter(c => c.status === 'fulfilled')
    assert.equal(attached.length, 1)
    assert.match(candidates.find(c => c.status === 'rejected').reason.message,/author-busy|resident-attached/)
    const a = attached[0].value
    assert(a.session && a.session !== resident)
    assert.equal(a.expiresAt,d.info.expiresAt)
    assert.equal(d.count('/pulse'), 2)
    assert.equal((await d.control({action:'status'})).session, undefined)
    await assert.rejects(d.control({action:'stop',resident}),/resident-attached/)
    await assert.rejects(d.send(a.session, {action:'revise',operation:d.revision.operation}),/independent-approval-required/)
    assert.equal(d.tasks.size,0)
    d.hooks.fetch = async url => {
      if (!url.endsWith('/authorize')) return
      await assert.rejects(d.send(a.session,{action:'end'}),/author-busy/)
      await assert.rejects(d.control({action:'stop',resident}),/author-busy/)
      await assert.rejects(d.attach(),/author-busy/)
    }
    assert.equal((await d.write(a.session,d.revision)).status,'verified')
    d.hooks.fetch = undefined
    assert.equal((await d.send(a.session,{action:'end'})).detached,true)
    await assert.rejects(d.write(a.session,d.promotion), /author-session-mismatch/)
    const b = await d.attach()
    assert.notEqual(a.session,b.session)
    assert.equal(d.count('/pulse'),3)
    assert.equal(b.writeAuthority,false)
    assert.equal(b.attachments,2)
    await assert.rejects(d.write(a.session,d.promotion), /author-session-mismatch/)
    await assert.rejects(d.write(b.session,d.revision), /operation-already-used/)
    await assert.rejects(d.send(b.session,{action:'promote',operation:d.promotion.operation}), /independent-approval-required/)
    assert.equal((await d.write(b.session,d.promotion)).status,'verified')
    assert.equal(d.clones.length,1)
    assert.deepEqual(d.writes,[0.5])
    assert.equal(d.count('/authorize'),2)
    assert.equal(d.count('/claim'),1)
    assert.equal(d.count('/bind'),1)
    assert.equal(d.driver.launches,d.launches+1)
    assert.deepEqual([...d.tasks.values()], [...writeTasks, ...writeTasks])
    await d.send(b.session,{action:'end'})
    await d.control({action:'stop',resident})
  }))

test('resident retains a verification hold through detach, then reconciles read-only before other work', t =>
  residentFixture(t, async d => {
    const first = await d.attach()
    d.hooks.stale = true
    await assert.rejects(d.write(first.session,d.revision), error => {
      const { operation } = d.revision
      assert.equal(error.message, 'revised-unverified')
      assert.deepEqual(error.operationFailure, { operation, ...inspect(d.root, operation).interruption })
      assert.equal(error.operationFailure.reason, 'no-visible-change')
      assert.equal(error.operationFailure.role, 'observer')
      return true
    })
    await d.send(first.session,{action:'end'})
    d.hooks.stale = false
    const next = await d.attach()
    assert.equal(next.verificationRequired,true)
    await assert.rejects(d.write(next.session,d.promotion), /write-unresolved/)
    // This is a pending-work refusal, not a second interrupted assignment.
    await assert.rejects(d.write(next.session,d.revision), error =>
      error.message === 'write-unresolved' && !error.operationFailure)
    const result = await d.send(next.session,{action:'verify',operation:d.revision.operation})
    assert.equal(result.status,'verified')
    assert.deepEqual(d.writes,[0.5])
    assert.equal(d.count('/authorize'),1)
    await d.send(next.session,{action:'end'})
    assert.equal((await d.attach()).verificationRequired,false)
  }))

for (const damaged of [false, true]) {
  test('resident protects an issued write if saving its interruption fails with ' +
    (damaged ? 'a damaged record' : 'a conflicting record'), t =>
    residentFixture(t, async d => {
      const {session} = await d.attach()
      const {operation} = d.revision
      d.hooks.stale = true
      let completed = 0
      d.hooks.fetch = url => {
        if (!url.endsWith('/task/complete') || !d.count('/authorize') || ++completed !== 2) return
        // The observer has captured a stale render. Make the next exclusive
        // interruption write fail after the edit was acknowledged.
        once(join(d.root, 'revisions', operation), 'interruption.json', damaged ? '{' :
          { operation, status:'revised-unverified', at:new Date().toISOString() })
      }
      await assert.rejects(d.write(session,d.revision), damaged ? /invalid-journal/ : /operation-already-used/)
      assert.equal(completed,2)
      d.hooks.stale = false
      await assert.rejects(d.write(session,d.promotion), damaged ? /author-session-unavailable/ : /write-unresolved/)
      if (damaged) {
        assert.equal(await d.control({action:'status'}),null)
      } else {
        assert.equal((await d.send(session,{action:'reconcile',operation})).status,'verified')
        await d.send(session,{action:'end'})
        await d.control({action:'stop',resident:d.info.resident})
      }
      assert.deepEqual(d.writes,[0.5])
      assert.equal(d.count('/authorize'),1)
      assert.equal(d.clones.length,0)
    }))
}

test('resident authenticates the same document after idle zoom changes', t =>
  residentFixture(t, async d => {
    d.figma.viewport.zoom += 0.5
    const {session} = await d.attach()
    assert.equal(d.count('/authorize'),0)
    assert.equal(d.count('/pulse'),2)
    assert.deepEqual(d.writes,[])
    await d.send(session, {action:'end'})
    await d.control({action:'stop', resident:d.info.resident})
  }))

test('resident idles out an author without extending the document binding', t =>
  residentFixture(t, async d => {
    const a = await d.attach()
    await new Promise(resolve => setTimeout(resolve,180))
    assert.equal((await d.control({action:'status'})).attached,false)
    const b = await d.attach()
    assert.notEqual(b.session,a.session)
    assert.equal(b.expiresAt,d.info.expiresAt)
    await assert.rejects(d.write(a.session,d.revision),/author-session-mismatch/)
    assert.equal(d.count('/authorize'),0)
  }, 75))

// Simulate suspension by moving only this test process's wall clock. The
// first request after wake runs before the original timeout callback.
const halfHour = 30 * 60000
test('resident wake reconnects before idle expiry without renewing a proposal or session', t =>
  residentFixture(t, async d => {
    const a = await d.attach()
    const polls = d.count('/next')
    const wake = Date.parse(a.idleExpiresAt) - 10 * 60000
    t.mock.method(Date, 'now', () => wake)
    const resumed = await d.send(a.session, { action:'reconnect' })
    assert.equal(resumed.state,'connected')
    assert.equal(resumed.reconnects,1)
    assert(d.count('/next') > polls)
    assert.equal(resumed.session,a.session)
    assert.equal(resumed.idleExpiresAt,a.idleExpiresAt)
    assert.equal(resumed.expiresAt,d.info.expiresAt)
    assert.equal(resumed.writeAuthority,false)
    await assert.rejects(d.write(a.session,d.revision), /approval-expired/)
    assert.equal(inspect(d.root,d.revision.operation).status,'prepared')
    assert.equal(d.count('/authorize'),0)
    assert.deepEqual(d.writes,[])
    assert.equal((await d.send(a.session,{action:'review',operation:d.from})).status,'verified')
    assert.equal(d.count('/bind'),1)
    await d.send(a.session,{action:'end'})
    await d.control({action:'stop',resident:d.info.resident})
  }, halfHour))

test('resident wake past the idle deadline frees the attachment before its timer runs', t =>
  residentFixture(t, async d => {
    const a = await d.attach()
    const wake = Date.parse(a.idleExpiresAt) + 5 * 60000
    t.mock.method(Date, 'now', () => wake)
    const status = await d.control({action:'status'})
    assert.equal(status.attached,false)
    assert.equal(status.idleExpiresAt,undefined)
    assert.equal(status.lastProofAt,a.lastProofAt)
    const b = await d.attach()
    assert.notEqual(b.session,a.session)
    assert.equal(b.writeAuthority,false)
    assert.equal(b.expiresAt,a.expiresAt)
    assert.equal(Date.parse(b.idleExpiresAt),wake + halfHour)
    assert.equal(d.count('/pulse'),3)
    assert.equal(d.count('/bind'),1)
    await assert.rejects(d.write(a.session,d.revision), /author-session-mismatch/)
    assert.equal(d.count('/authorize'),0)
    assert.deepEqual(d.writes,[])
  }, halfHour))

test('resident wake preserves an outstanding verification when attach arrives first', t =>
  residentFixture(t, async d => {
    const a = await d.attach()
    d.hooks.stale = true
    await assert.rejects(d.write(a.session,d.revision), /revised-unverified/)
    d.hooks.stale = false
    const wake = Date.parse(a.idleExpiresAt) + 5 * 60000
    t.mock.method(Date, 'now', () => wake)
    const b = await d.attach()
    assert.notEqual(a.session,b.session)
    assert.equal(b.verificationRequired,true)
    assert.equal(b.writeAuthority,false)
    await assert.rejects(d.send(b.session,{action:'review',operation:d.from}), /write-unresolved/)
    const read = await d.send(b.session,{action:'reconcile',operation:d.revision.operation})
    assert.equal(read.status,'verified')
    assert.equal(d.count('/authorize'),1)
    assert.deepEqual(d.writes,[0.5])
    await d.send(b.session,{action:'end'})
    await d.control({action:'stop',resident:d.info.resident})
  }, halfHour))

test('resident wake at the eight-hour limit retires the binding before its timer runs', t =>
  residentFixture(t, async d => {
    const end = Date.parse(d.info.expiresAt)
    let now = end - 60000
    t.mock.method(Date, 'now', () => now)
    const a = await d.attach()
    assert.equal(a.idleExpiresAt,d.info.expiresAt)
    now = end
    await assert.rejects(d.write(a.session,d.revision), /author-session-expired/)
    assert.equal(await d.control({action:'status'}),null)
    assert.equal(await d.attach(),null)
    assert.equal(d.count('/pulse'),2)
    assert.equal(d.count('/authorize'),0)
    assert.deepEqual(d.writes,[])
  }, halfHour))

test('resident wake past the hard limit retires on a plugin poll with no CLI present', t =>
  residentFixture(t, async d => {
    const { session } = await d.attach()
    const resume = Promise.withResolvers()
    d.hooks.poll = () => resume.promise
    try {
      await d.send(session,{ action:'review', operation:d.from })
      await d.send(session,{ action:'end' })
      t.mock.method(Date, 'now', () => Date.parse(d.info.expiresAt) + 1)
    } finally {
      resume.resolve()
    }
    let timeout
    try {
      await Promise.race([Promise.all(d.driver.plugins), new Promise((_, reject) => {
        timeout = setTimeout(() => reject(Error('resident did not retire')), 3000)
      })])
    } finally { clearTimeout(timeout) }
    assert.equal(d.count('/stopped'),1)
    assert.equal(await d.control({action:'status'}),null)
    assert.equal(d.count('/authorize'),0)
  }, halfHour))

test('keyed startup retains separate authorization, write and verification tasks and refuses replay', t =>
  attached(t, async d => {
    assert.equal(d.info.backgroundPaired, true)
    assert.equal(d.tasks.size, 0)
    const { action, operation } = d.revision
    await assert.rejects(d.send({ action, operation }), /independent-approval-required/)
    assert.deepEqual(d.writes, [])
    const receipt = await d.write(d.revision)
    assert.equal(receipt.status, 'verified')
    assert.equal(receipt.pixels.changedPixels, 1)
    assert.deepEqual([...d.tasks.values()], writeTasks)
    await assert.rejects(d.write(d.revision), /operation-already-used/)
    await assert.rejects(d.send({ action: 'promote', operation: d.promotion.operation }),
      /independent-approval-required/)
    assert.equal(d.tasks.size, writeTasks.length)
    assert.deepEqual(d.writes, [0.5])
    assert.deepEqual(d.clones, [])
  }, { backgroundKey: 'Expected123', codeFromEditor() { assert.fail('unrequested prompt') } },
  { documentHash:digest('Expected123') }))

test('an idle reconnect retains the pairing and deadlines without retaining write authority', t =>
  attached(t, async d => {
    const status = () => d.send({ action: 'session-status' })
    const before = await status()
    assert.equal(before.session, d.info.session)
    assert.equal(before.expiresAt, d.info.expiresAt)
    assert.equal(before.idleTimeoutMs, d.info.idleTimeoutMs)
    assert.ok(Date.parse(before.idleExpiresAt) <= Date.parse(before.expiresAt))
    assert.equal(before.reconnects, 0)
    const polls = d.count('/next')
    const resumed = await d.send({ action: 'reconnect' })
    assert.ok(d.count('/next') > polls)
    const after = await status()
    for (const report of [resumed, after]) {
      assert.equal(report.kind, 'author')
      assert.equal(report.state, 'connected')
      assert.equal(report.session, d.info.session)
      assert.equal(report.desktopReleased, true)
      assert.equal(report.writeAuthority, false)
      assert.equal(report.expiresAt, before.expiresAt)
      assert.equal(report.idleTimeoutMs, before.idleTimeoutMs)
      assert.equal(report.reconnects, 1)
    }
    assert.equal(after.idleExpiresAt, before.idleExpiresAt)
    assert.equal(d.tasks.size, 0)
    await assert.rejects(d.send({ action: 'revise', operation: d.revision.operation }),
      /independent-approval-required/)
    const result = await d.write(d.revision)
    assert.equal(result.status, 'verified')
    assert.equal(result.pixels.changedPixels, 1)
    assert.equal((await d.send({ action: 'reconnect' })).reconnects, 2)
    await assert.rejects(d.write(d.revision), /operation-already-used/)
    assert.deepEqual(d.writes, [0.5])
    assert.deepEqual([...d.tasks.values()], writeTasks)
    assert.equal(d.count('/claim'), 1)
    assert.equal(d.count('/bind'), 1)
    assert.deepEqual(d.releases, [{ binds: 1, checks: d.driver.checks }])
    assert.equal(d.driver.launches, d.launches + 1)
  }))

test('an eight-hour author lease cannot extend a 15-minute proposal or outlive its hard limit', t =>
  attached(t, async d => {
    // Advance the operation clock only. Keep I/O, grants and verification real.
    const minute = 60000
    const end = Date.parse(d.info.expiresAt)
    const start = end - 480 * minute
    const initial = await d.send({ action: 'session-status' })
    assert.equal(initial.idleTimeoutMs, 30 * minute)
    assert(Date.parse(initial.idleExpiresAt) >= start + initial.idleTimeoutMs)
    let now = start + 16 * minute
    t.mock.method(Date, 'now', () => now)
    const connected = await d.send({ action: 'reconnect' })
    assert.equal(connected.idleExpiresAt, initial.idleExpiresAt)
    await assert.rejects(d.write(d.revision), /approval-expired/)
    assert.equal(inspect(d.root, d.revision.operation).status, 'prepared')
    assert.equal((await d.send({action:'session-status'})).idleExpiresAt, connected.idleExpiresAt)
    // A real review every 25 simulated minutes keeps the idle window open.
    for (; now < end; now += 25 * minute) {
      const review = await d.send({ action: 'review', operation: d.from })
      assert.equal(review.status, 'verified')
      const info = await d.send({ action: 'session-status' })
      assert.equal(Date.parse(info.expiresAt), end)
      assert.equal(Date.parse(info.idleExpiresAt), Math.min(now + 30 * minute, end))
    }
    now = end
    await assert.rejects(d.send({ action:'reconnect' }), /author-session-expired/)
    assert.equal(d.count('/authorize'),0)
    assert.deepEqual(d.writes,[])
  }, { idle: undefined }))

test('session controls reject another handle or a grant even over the raw author socket', t =>
  attached(t, async d => {
    const socket = paths(d.root).socket + '.a'
    for (const action of ['session-status', 'reconnect']) {
      await assert.rejects(reuse(socket, { action, session: randomUUID() }), /author-session-mismatch/)
      await assert.rejects(reuse(socket, { action, session: d.info.session, grant: d.revision.grant }),
        /unexpected-options/)
      await assert.rejects(reuse(socket, { action, session: d.info.session, operation: d.revision.operation }),
        /unexpected-options/)
    }
    assert.equal((await d.send({ action: 'session-status' })).reconnects, 0)
    assert.equal(inspect(d.root, d.revision.operation).status, 'prepared')
    assert.equal(d.tasks.size, 0)
    assert.deepEqual(d.writes, [])
  }))

test('an idle reconnect rejects an editor whose pinned view has changed', t =>
  attached(t, async d => {
    d.figma.viewport.zoom += 0.5
    await assert.rejects(d.send({ action: 'reconnect' }))
    assert.equal(inspect(d.root, d.revision.operation).status, 'prepared')
    assert.equal(d.count('/authorize'), 0)
    assert.equal(d.driver.launches, d.launches + 1)
    assert.deepEqual(d.writes, [])
  }))

test('reconnect cannot interrupt an author task waiting for its one-use permit', t =>
  attached(t, async d => {
    let attempts = 0
    d.hooks.fetch = async url => {
      if (!url.endsWith('/authorize')) return
      attempts++
      await assert.rejects(d.send({ action: 'reconnect' }), /author-busy/)
    }
    const result = await d.write(d.revision)
    assert.equal(attempts, 1)
    assert.equal(result.status, 'verified')
    assert.equal((await d.send({ action: 'session-status' })).reconnects, 0)
    assert.deepEqual(d.writes, [0.5])
    assert.deepEqual([...d.tasks.values()], writeTasks)
  }))

test('one desktop handoff supports a revision, fresh review, promotion and read-only reconciliation', t =>
  attached(t, async d => {
    const { driver, send, revision, promotion } = d
    const view = () => JSON.stringify([d.figma.currentPage, d.figma.viewport])
    const before = view()
    assert.deepEqual(d.releases, [{ binds: 1, checks: driver.checks }])
    const revised = await write(send, revision)
    assert.equal(revised.status, 'verified')
    assert.equal(revised.pixels.changedPixels, 1)
    assert.equal(revised.after, 0.5)
    assert.deepEqual(d.writes, [0.5])
    assert.equal(inspect(d.root, revision.operation).status, 'verified')
    const review = await send({ action: 'review', operation: d.from })
    assert.equal(review.status, 'verified')
    assert.notEqual(review.directory, d.original.directory)
    assert.notDeepEqual(review.files['frame-1.png'], d.original.files['frame-1.png'])
    assert.deepEqual(review.files['frame-2.png'], d.original.files['frame-2.png'])
    const published = await write(send, promotion)
    assert.equal(published.status, 'verified')
    assert.equal(published.copies[0].source, d.second.id)
    assert.equal(published.copies[0].copy, d.clones[0].id)
    assert.equal(published.copies[0].pixelChanges, 0)
    const observed = await send({ action: 'reconcile', operation: promotion.operation })
    assert.equal(observed.status, 'verified')
    assert.notEqual(observed.directory, published.directory)
    assert.deepEqual(observed.copies, published.copies)
    await assert.rejects(write(send, promotion), /operation-already-used/)
    assert.equal(d.clones.length, 1)
    assert.equal(d.count('/authorize'), 2)
    assert.deepEqual([...d.tasks.values()], [
      ...writeTasks, ['complete'], ...writeTasks, ['complete']
    ])
    assert.equal(view(), before)
    assert.equal((await send({ action: 'end' })).ended, true)
    await Promise.all(driver.plugins)
    assert.equal(driver.closed, d.closed + 1)
    assert.deepEqual(d.releases, [{ binds: 1, checks: driver.checks }])
    assert.ok(ready(d.root))
    await assert.rejects(send({ action: 'review', operation: d.from }), /author-session-unavailable/)
    // The client must refuse a grant alone before trying to reach the socket.
    await assert.rejects(send(revision), /preflight-required/)
    await assert.rejects(write(send, revision), /author-session-unavailable/)
    assert.equal(driver.launches, d.launches + 1)
  }))

test('a paired session cannot substitute for an independent one-use grant', t =>
  attached(t, async d => {
    const { send, revision, promotion } = d
    const session = randomUUID()
    await assert.rejects(send({ ...revision, session, preflight: randomUUID() }), /author-session-mismatch/)
    await assert.rejects(send({ action: 'end', session }), /author-session-mismatch/)
    await assert.rejects(send({ action: 'review', operation: session }), /author-target-mismatch/)
    for (const job of [revision, promotion]) {
      const refused = /independent-approval-required/
      await assert.rejects(send({ action: job.action, operation: job.operation }), refused)
      await assert.rejects(send({ ...job, grant: { ...job.grant, operation: d.from } }), refused)
      await assert.rejects(write(send, { ...job, grant: { ...job.grant, approve: d.grant.approve } }), refused)
      assert.equal(inspect(d.root, job.operation).status, 'prepared')
    }
    await assert.rejects(send({ ...revision, preflight: randomUUID(), script: 'untrusted' }), /unexpected-options/)
    await assert.rejects(send({ action: 'review', operation: d.from, grant: revision.grant }), /unexpected-options/)
    assert.equal(d.count('/authorize'), 0)
    assert.deepEqual(d.writes, [])
    assert.deepEqual(d.clones, [])
    assert.equal((await write(send, revision)).status, 'verified')
    await assert.rejects(write(send, revision), /operation-already-used/)
    assert.deepEqual(d.writes, [0.5])
    assert.equal(d.count('/authorize'), 1)
  }))

test('an attached preview uses a fresh review and needs a new grant for the next edit', t =>
  attached(t, async d => {
    await d.write(d.revision)
    const review = await d.send({ action: 'review', operation: d.from })
    const input = { from: d.from, baseline: basename(review.directory), frame: d.target.parent.id,
      node: d.target.id, property: 'opacity', value: 0.75 }
    const action = 'preview-revision'
    await assert.rejects(d.send({ action, input: { ...input, from: randomUUID() } }), /author-target-mismatch/)
    const proposal = await d.send({ action, input })
    assert.equal(proposal.plan.baseline, input.baseline)
    assert.equal(proposal.plan.edit.before, 0.5)
    const next = command(proposal)
    await assert.rejects(d.send({ ...next, grant: d.revision.grant }), /independent-approval-required/)
    assert.deepEqual(d.writes, [0.5])
    assert.equal(d.count('/authorize'), 1)
    const revised = await d.write(next)
    assert.equal(revised.status, 'verified')
    await assert.rejects(d.write(next), /operation-already-used/)
    const chosen = await d.send({ action: 'preview-promotion', input: { from: revised.operation,
      baseline: basename(revised.directory), frame: input.frame, newPage: 'Chosen revision' } })
    assert.equal(chosen.plan.from, revised.operation)
    assert.equal(inspect(d.root, chosen.plan.operation).status, 'prepared')
    assert.deepEqual(d.clones, [])
    assert.deepEqual(d.writes, [0.5, 0.75])
    assert.equal(d.count('/authorize'), 2)
    assert.equal(d.driver.launches, d.launches + 1)
  }))

test('a changed dependency during authorization leaves an issued operation unresolved without assignment', t =>
  attached(t, async d => {
    d.hooks.fetch = url => { if (url.endsWith('/authorize')) d.target.locked = true }
    await assert.rejects(d.write(d.revision), error => {
      const { operation } = d.revision
      assert.equal(error.message, 'write-unresolved')
      assert.deepEqual(error.operationFailure, { operation, ...inspect(d.root, operation).interruption })
      assert.equal(error.operationFailure.role, 'writer')
      return true
    })
    const row = inspect(d.root, d.revision.operation)
    assert.equal(row.status, 'write-unresolved')
    assert.equal(row.issued, true)
    assert.equal(row.acknowledged, false)
    await assert.rejects(d.write(d.revision))
    assert.deepEqual(d.writes, [])
    assert.equal(d.count('/authorize'), 1)
  }))

test('a lost writer confirmation never reconnects as idle work or replays the assignment', t =>
  attached(t, async d => {
    const operation = d.revision.operation
    const handle = d.info.session
    let lost = 0
    d.hooks.fetch = url => {
      if (url.endsWith('/task/complete') && d.count('/authorize')) {
        lost++
        throw new Error('simulated-disconnect')
      }
    }
    await assert.rejects(d.write(d.revision), /write-unresolved/)
    await Promise.all(d.driver.plugins)
    assert.equal(lost,1)
    assert.deepEqual(d.writes,[0.5])
    assert.equal(inspect(d.root,operation).status,'write-unresolved')
    assert.equal(d.count('/authorize'),1)
    assert.equal(d.count('/next'),3)
    await assert.rejects(d.send({action:'reconnect'}), /author-session-unavailable/)
    d.hooks.fetch = undefined
    const { session } = await startAuthor(d.root,d.from,d.runtime)
    const send = job => sendAuthor(d.root,{session,...job})
    try {
      assert.notEqual(session,handle)
      await assert.rejects(d.send({action:'reconnect'}), /author-session-mismatch/)
      await assert.rejects(write(send, d.revision), /write-unresolved/)
      assert.equal((await send({action:'reconnect'})).writeAuthority,false)
      await assert.rejects(write(send, d.promotion), /write-unresolved/)
      const proof = await send({action:'reconcile',operation})
      assert.equal(proof.status,'verified')
      assert.equal(proof.acknowledged,false)
      await assert.rejects(write(send, d.revision), /operation-already-used/)
      assert.deepEqual(d.writes,[0.5])
      assert.equal(d.count('/authorize'),1)
    } finally { await send({action:'end'}) }
  }))

test('a stale post-assignment render prevents verification and preserves recovery without replay', t =>
  attached(t, async d => {
    d.hooks.stale = true
    await assert.rejects(d.write(d.revision), /revised-unverified/)
    const row = inspect(d.root, d.revision.operation)
    assert.equal(row.status, 'revised-unverified')
    assert.equal(row.acknowledged, true)
    assert.equal(row.role, 'observer')
    assert.equal(row.reason, 'no-visible-change')
    d.hooks.stale = false
    const resumed = await d.send({ action: 'reconnect' })
    assert.equal(resumed.reconnects, 1)
    assert.equal(inspect(d.root, d.revision.operation).status, 'revised-unverified')
    assert.equal(d.count('/authorize'), 1)
    await assert.rejects(d.write(d.revision), /write-unresolved/)
    await assert.rejects(d.write(d.promotion), /write-unresolved/)
    assert.equal(inspect(d.root, d.promotion.operation).status, 'prepared')
    const recovered = await d.send({ action: 'reconcile', operation: d.revision.operation })
    assert.equal(recovered.status, 'verified')
    assert.equal(inspect(d.root, d.revision.operation).status, 'verified')
    assert.deepEqual(d.writes, [0.5])
    assert.equal(d.count('/authorize'), 1)
  }))

test('operator viewport drift after release blocks the edit', t =>
  attached(t, async d => {
    d.figma.viewport.zoom += 0.5
    await assert.rejects(d.write(d.revision))
    assert.equal(inspect(d.root, d.revision.operation).issued, false)
    assert.equal(d.count('/authorize'), 0)
    assert.deepEqual(d.writes, [])
  }))

test('a new author session must resolve a previous unverified edit before authoring', t =>
  attached(t, async d => {
    d.hooks.stale = true
    await assert.rejects(d.write(d.revision), /revised-unverified/)
    await d.send({ action: 'end' })
    await Promise.all(d.driver.plugins)
    d.hooks.stale = false
    const { session } = await startAuthor(d.root, d.from, { ...d.runtime, idle: 15000 })
    const send = command => sendAuthor(d.root, { session, ...command })
    try {
      await assert.rejects(write(send, d.promotion), /write-unresolved/)
      assert.equal(inspect(d.root, d.promotion.operation).status, 'prepared')
      const result = await send({ action: 'reconcile', operation: d.revision.operation })
      assert.equal(result.status, 'verified')
      assert.equal((await send({ action: 'review', operation: d.from })).status, 'verified')
      assert.equal(d.count('/authorize'), 1)
      assert.deepEqual(d.writes, [0.5])
      assert.equal(d.clones.length, 0)
    } finally {
      await send({ action: 'end' })
    }
  }))

test('a failed session review withdraws stale guidance from the local context', t =>
  attached(t, async d => {
    assert.ok(context(d.root, d.from).baseline)
    d.figma.viewport.zoom += 0.5
    await assert.rejects(d.send({ action: 'review', operation: d.from }), error => {
      assert.deepEqual(error.operationFailure, { operation: d.from, ...inspect(d.root, d.from).latestAttempt })
      return true
    })
    assert.equal(context(d.root, d.from).baseline, null)
    assert.equal(d.count('/authorize'), 0)
  }))

test('a returned reconciliation failure retires a disconnected observer', t =>
  attached(t, async d => {
    await d.write(d.revision)
    d.hooks.fetch = url => {
      if (url.endsWith('/task/complete')) throw Error('interrupted-observation')
    }
    const report = await d.send({action:'reconcile',operation:d.revision.operation})
    assert.equal(report.previouslyVerified,true)
    assert.equal(report.status,'revised-unverified')
    assert.equal(report.role,'observer')
    await Promise.all(d.driver.plugins)
    await assert.rejects(d.send({ action:'session-status' }), /author-session-unavailable/)
    assert.equal(d.count('/authorize'),1)
    assert.deepEqual(d.writes,[0.5])
    assert.ok(ready(d.root))
  }))

test('an incorrect editor code cannot attach an author session', async t => {
  const d = await draft(t)
  const codeFromEditor = async () => d.driver.code === '00000000' ? '11111111' : '00000000'
  await assert.rejects(startAuthor(d.root, d.from, { ...d.runtime, codeFromEditor }), /pairing-failed/)
  assert.equal(d.count('/authorize'), 0)
  assert.ok(ready(d.root))
})

test('idle expiry closes the plugin and invalidates the author handle', { timeout: 10000 }, t =>
  attached(t, async d => {
    await Promise.all(d.driver.plugins)
    assert.equal(d.driver.closed, d.closed + 1)
    assert.ok(ready(d.root))
    await assert.rejects(d.write(d.revision))
    assert.deepEqual(d.writes, [])
  }, { idle: 50 }))

// Alternate frames in proposal order so grouping by frame or by target cannot
// accidentally satisfy the ordered receipt and recovery checks.
function layoutInput(d) {
  const first = { frame: d.target.parent.id, node: d.target.id }
  const second = { frame: d.second.id, node: d.second.children[0].id }
  return { from: d.from, baseline: basename(d.original.directory), edits: [
    { ...first, property: 'opacity', value: 0.5 },
    { ...second, property: 'y', value: 3 },
    { ...first, property: 'x', value: 2 }
  ] }
}

test('coordinated corrections have ordered proof, focused changes, local comparisons and independent promotion', t =>
  attached(t, async d => {
    const input = layoutInput(d)
    const prepared = await d.send({ action: 'preview-revision', input })
    const revision = command(prepared)
    const { operation } = revision
    assert.equal(prepared.plan.effect, 'set-coordinated-properties')
    const changes = input.edits.map(({ frame, node, property, value }) =>
      ({ frame, node, property, before: property === 'opacity' ? 1 : 0, after: value }))
    await assert.rejects(d.send({ ...revision, grant: d.revision.grant }), /independent-approval-required/)
    assert.equal(d.count('/authorize'), 0)
    const result = await d.write(revision)
    assert.equal(result.status, 'verified')
    assert.equal(result.digest, prepared.digest)
    assert.deepEqual(result.changes, changes)
    assert.equal(result.unchangedDraftLayers, 2)
    assert.equal(result.referenceUnchanged, true)
    assert.equal(result.viewUnchanged, true)
    assert.deepEqual(result.comparisons.map(c => [c.frame, c.pixels.changedPixels, c.pixels.outsidePixels]),
      [[d.target.parent.id, 2, 0], [d.second.id, 2, 0]])
    assert.equal(d.count('/authorize'), 1)
    assert.deepEqual(d.writes, [0.5])
    assert.equal(inspect(d.root, operation).status, 'verified')
    const focused = focus(d.root, { operation, changed: true })
    assert.deepEqual(focused.changes, changes)
    assert.equal(focused.parentOperation, d.from)
    const html = readFileSync(join(result.directory, 'comparison.html'), 'utf8')
    assert.equal(result.comparisonHash, digest(html))
    assert.match(html, /&lt;img src=x&gt;/)
    assert.doesNotMatch(html, /<img src=x>|<script/i)
    for (const src of ['../before/frame-1.png', 'frame-1.png', '../before/frame-2.png', 'frame-2.png']) {
      assert.ok(html.includes('src="' + src + '"'))
    }
    await assert.rejects(d.write(revision), /operation-already-used/)
    const promote = command(await d.send({ action: 'preview-promotion', input: {
      from: operation, baseline: basename(result.directory), frame: d.target.parent.id, newPage: 'Chosen layout'
    } }))
    await assert.rejects(d.send({ ...promote, grant: revision.grant }), /independent-approval-required/)
    assert.equal(d.count('/authorize'), 1)
    const promoted = await d.write(promote)
    assert.equal(promoted.status, 'verified')
    assert.equal(promoted.copies[0].pixelChanges, 0)
    assert.equal(d.clones[0].children[0].x, 2)
    assert.equal(d.clones[0].children[0].opacity, 0.5)
    assert.equal(d.second.children[0].y, 3)
    assert.deepEqual(d.writes, [0.5])
    assert.equal(d.count('/authorize'), 2)
  }, {}, { layout: true }))

test('coordinated correction tampering withdraws focused evidence and blocks promotion', t =>
  attached(t, async d => {
    const revision = command(await d.send({ action: 'preview-revision', input: layoutInput(d) }))
    const { operation } = revision
    const result = await d.write(revision)
    const input = { from: operation, baseline: basename(result.directory),
      frame: d.second.id, newPage: 'Untrusted' }
    const html = join(result.directory, 'comparison.html')
    const receipt = join(result.directory, 'verified.json')
    const original = readFileSync(html, 'utf8')
    for (const change of [() => writeFileSync(html, original + 'tampered'),
      () => writeFileSync(receipt, JSON.stringify({ ...result, changes: result.changes.toReversed() }))]) {
      assert.equal(inspect(d.root, operation).status, 'verified')
      change()
      assert.equal(inspect(d.root, operation).status, 'damaged')
      assert.equal(focus(d.root, { operation, changed: true }).baseline, null)
      await assert.rejects(d.send({ action: 'preview-promotion', input }), /invalid-operation/)
      writeFileSync(html, original)
    }
    assert.equal(d.count('/authorize'), 1)
    assert.deepEqual(d.clones, [])
  }, {}, { layout: true }))

test('session verification failure reports only observed assignment states from the journal', t =>
  attached(t, async d => {
    const input = layoutInput(d)
    input.edits = input.edits.slice(0, 1)
    const revision = command(await d.send({ action: 'preview-revision', input }))
    const { operation } = revision
    d.hooks.stale = true
    await assert.rejects(d.write(revision), error => {
      assert.equal(error.message, 'revised-unverified')
      assert.deepEqual(error.operationFailure, { operation, ...inspect(d.root, operation).interruption })
      assert.deepEqual(error.operationFailure.assignments, [
        { frame: d.target.parent.id, node: d.target.id, property: 'opacity', state: 'applied' }
      ])
      return true
    })
    assert.equal(d.count('/authorize'), 1)
    assert.deepEqual(d.writes, [0.5])
  }, {}, { layout: true }))

test('coordinated correction interrupted after one assignment reconciles each value without replay', t =>
  attached(t, async d => {
    const input = layoutInput(d)
    const revision = command(await d.send({ action: 'preview-revision', input }))
    const { operation } = revision
    const second = d.second.children[0]
    let attempts = 0
    Object.defineProperty(second, 'y', { configurable: true, get: () => 0,
      set() { attempts++; throw Error('interrupted-second-assignment') } })
    await assert.rejects(d.write(revision), /write-unresolved/)
    assert.equal(attempts, 1)
    assert.deepEqual(d.writes, [0.5])
    assert.equal(d.target.x, 0)
    assert.equal(d.count('/authorize'), 1)
    assert.equal(inspect(d.root, operation).acknowledged, false)
    try { await d.send({ action: 'end' }) } catch { /* already retired */ }
    await Promise.all(d.driver.plugins)
    const { session } = await startAuthor(d.root, d.from, { ...d.runtime, idle: 15000 })
    const send = job => sendAuthor(d.root, { session, ...job })
    try {
      assert.notEqual(session, d.info.session)
      await assert.rejects(write(send, revision), /write-unresolved/)
      for (const state of ['untouched', 'ambiguous']) {
        // Simulate an unrelated subsequent edit between two observations.
        if (state === 'ambiguous') Object.defineProperty(second, 'y', { value: 1, writable: true })
        const report = await send({ action: 'reconcile', operation })
        assert.equal(report.status, 'write-unresolved')
        assert.equal(report.acknowledged, false)
        assert.deepEqual(report.assignments, input.edits.map(({ frame, node, property }, i) =>
          ({ frame, node, property, state: ['applied', state, 'untouched'][i] })))
        assert.equal(focus(d.root, { operation, changed: true }).baseline, null)
        await assert.rejects(write(send, revision), /write-unresolved/)
        await assert.rejects(write(send, d.promotion), /write-unresolved/)
      }
      assert.equal(attempts, 1)
      assert.equal(d.target.x, 0)
      assert.equal(second.y, 1)
      assert.deepEqual(d.writes, [0.5])
      assert.equal(d.count('/authorize'), 1)
    } finally { await send({ action: 'end' }) }
  }, {}, { layout: true }))
