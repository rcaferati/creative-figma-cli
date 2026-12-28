import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { temporaryHome } from './support/home.mjs'
import { drawTwin } from './support/drawing.mjs'
import { authCommand } from '../src/authorization.mjs'
import { checkBrowserWrites } from '../src/journal.mjs'

const title = ['--title', 'Last Light']
const target = [...title, '--file-key', 'A']

function withoutProof(file, check) {
  const hidden = file + '.held'
  renameSync(file, hidden)
  try { check() } finally { renameSync(hidden, file) }
}

function unresolved(run, operation, reason) {
  const id = ['--operation', operation]
  assert.throws(() => run('reconcile', ...id), error => {
    const report = JSON.parse(error.stdout)
    assert.equal(report.reason, reason)
    return error.status === 2 && report.status === 'write-unresolved'
  })
  assert.equal(run('inspect', ...id).status, 'write-unresolved')
}

// Use the real CLI and resident process. The copied package has no launch
// code for Chrome or Desktop. Its only transport leads to an in-memory file.
function install(t, fontTimeoutMs) {
  const { root, cleanup } = temporaryHome('cf b-')
  const home = join(root, 'private')
  const cwd = join(root, 'installed')
  for (const part of ['bin', 'src', 'bridge', 'examples', 'package.json', 'test/support']) {
    cpSync(new URL('../' + part, import.meta.url), join(cwd, part), { recursive: true })
  }
  mkdirSync(join(cwd, 'desktop'))
  writeFileSync(join(cwd, 'desktop', 'mac.mjs'), 'export function launch(){throw Error("unexpected-desktop")}')
  writeFileSync(join(cwd, 'src', 'browser-pipe.mjs'), "export * from '../test/support/browser-pipe.mjs'")
  const recipe = join(root, 'custom drawing.mjs')
  writeFileSync(recipe, 'export ' + drawTwin.toString())
  const bin = join(cwd, 'bin', 'creative-figma')
  const env = { ...process.env, CREATIVE_FIGMA_HOME: home, CREATIVE_FIGMA_CHROME: join(root, 'absent') }
  if (fontTimeoutMs !== undefined) env.CREATIVE_FIGMA_FONT_TIMEOUT_MS = String(fontTimeoutMs)
  const options = { cwd, env, timeout: 30000, windowsHide: true }
  const runFrom = (folder, ...args) => JSON.parse(execFileSync(process.execPath, [bin, ...args],
    { ...options, cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  const run = (...args) => runFrom(cwd, ...args)
  const setup = (folder = cwd) => runFrom(folder, 'setup', '--browser', ...target, '--json')
  const trace = () => readFileSync(join(home, 'events'), 'utf8').trim().split('\n')
  const reload = (replacement = '') => writeFileSync(join(home, 'reload'), replacement, { flag: 'wx' })
  // This editor fixture deliberately has no renderer. The installed preview has a separate integration test.
  const propose = () => run('explore', '--native-only', ...title, '--page', 'Test drafts', '--blank',
    '--recipe', recipe, '--options', '{"caption":"Test "}')
  const journal = (id, action) =>
    join(home, { explore: 'operations', revise: 'revisions', promote: 'promotions' }[action], id)
  const issued = (id, action = 'explore') => existsSync(join(journal(id, action), 'issued.json'))
  function proof({ plan, digest }) {
    const dir = journal(plan.operation, plan.action)
    const file = join(dir, 'browser-proof.json')
    const permit = JSON.parse(readFileSync(join(dir, 'issued.json')))
    const record = JSON.parse(readFileSync(file))
    assert.equal(record.version, 1)
    assert.equal(record.operation, plan.operation)
    assert.equal(record.digest, digest)
    assert.deepEqual(record.binding, plan.binding)
    assert.ok(permit.checkpoint && permit.instance)
    assert.equal(record.checkpoint, permit.checkpoint)
    assert.equal(record.instance, permit.instance)
    return { file, result: record.result }
  }
  t.after(async () => {
    try {
      if (existsSync(join(home, 'events'))) {
        // The final CLI's Windows ACL helper can briefly outlive its parent.
        // Run it outside the disposable installation, then wait for the
        // detached owner's exit, not just its stop acknowledgment.
        assert.deepEqual(runFrom(process.cwd(), 'browser', 'stop'), { backend: 'browser', stopped: true })
        const deadline = Date.now() + 5000
        while (trace().at(-1) !== 'owner-exit' && Date.now() < deadline) await delay(25)
        assert.deepEqual(trace().slice(-2), ['stop', 'owner-exit'])
        assert.ok(!trace().includes('metadata-write'))
        assert.ok(!existsSync(join(home, 'bridge')))
      }
    } finally {
      // Node 22's synchronous recursive deletion may propagate a nested
      // EBUSY immediately while Windows releases the last directory handle.
      const deadline = Date.now() + 5000
      for (;;) {
        try { cleanup(); break } catch (error) {
          if (process.platform !== 'win32' || error.code !== 'EBUSY' || Date.now() >= deadline) throw error
          await delay(100)
        }
      }
    }
  })

  const writeFlags = ({ plan, session }) => plan.action === 'explore' ? ['--recipe', recipe]
    : session ? ['--session', session] : []

  // A synthetic test host answers only the isolated fixture's exact proposal
  // on its inherited pipe. No live process or preloaded decision is involved.
  async function attempt(proposal, decision) {
    const { plan, digest } = proposal
    const child = spawn(process.execPath, [bin, plan.action, '--apply', plan.operation, ...writeFlags(proposal)],
      { ...options, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })
    const closed = once(child, 'close')
    let output = '', notices = 0, failure
    child.stdout.on('data', chunk => { output += chunk })
    const pipe = child.stdio[3]
    if (process.platform === 'win32') pipe.once('finish', () => pipe.destroy())
    try {
      for await (const line of createInterface({ input: child.stderr })) {
        const event = JSON.parse(line)
        if (event.error) { failure = event; continue }
        const ready = event.approvalRequired
        assert.ok(ready && ++notices === 1)
        assert.equal(ready.operation, plan.operation)
        assert.equal(ready.action, plan.action)
        assert.equal(ready.digest, digest)
        assert.deepEqual(ready.binding, plan.binding)
        assert.equal(ready.browserVerified, true)
        assert.equal(ready.desktopReleased, undefined)
        assert.equal(ready.writeAuthority, false)
        assert.equal(ready.target, plan.title)
        assert.equal(ready.expiresAt, plan.expiresAt)
        assert.equal(ready.effect, plan.effect)
        assert.match(ready.visibility, /collaborators/)
        assert.match(ready.protected, /view/)
        assert.equal(issued(plan.operation, plan.action), false)
        if (plan.action === 'explore') assert.ok(!trace().includes('create'))
        if (decision === 'change') appendFileSync(recipe, '\n// changed during review')
        if (decision === 'reload') reload()
        if (decision === 'drop') writeFileSync(join(home, 'drop-completion'), '', { flag: 'wx' })
        if (decision === 'missing-font') writeFileSync(join(home, 'missing-font'), '', { flag: 'wx' })
        if (decision === 'decline') pipe.end()
        else pipe.end(JSON.stringify({ operation: plan.operation, approve: digest, challenge: ready.challenge }))
      }
      const [code, signal] = await closed
      assert.equal(signal, null)
      if (decision === 'font-refusal') {
        assert.equal(notices, 0)
        assert.equal(code, 1)
        assert.equal(issued(plan.operation, plan.action), false)
        return failure
      }
      assert.equal(notices, 1, failure?.error)
      if (plan.action !== 'revise' && ['confirm', 'drop', 'missing-font'].includes(decision)) {
        const events = trace()
        const start = events.lastIndexOf('owned://authorize')
        assert.ok(start !== -1)
        const end = events.indexOf('proof-before-complete', start)
        assert.ok(end > start)
        assert.deepEqual(events.slice(start, end), ['owned://authorize', 'create', 'owned://checkpoint', 'owned://complete'])
      }
      if (decision === 'confirm') {
        assert.equal(code, 0, failure?.error)
        assert.ok(!failure)
        return JSON.parse(output)
      }
      assert.equal(code, 1)
      assert.equal(output, '')
      assert.ok(failure)
      if (decision === 'missing-font' || decision === 'failed-load') {
        assert.ok(issued(plan.operation, plan.action))
        return failure
      }
      assert.equal(issued(plan.operation, plan.action), decision === 'drop')
      if (decision !== 'drop') assert.ok(!trace().includes('create'))
      return failure.error
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
    }
  }
  // run() supplies neither a TTY nor fd 3. The installed CLI has to derive
  // authority from its own private home, including after a process restart.
  const apply = proposal => run('apply', '--operation', proposal.plan.operation, ...writeFlags(proposal))
  return { setup, run, trace, reload, propose, attempt, apply, issued, proof, root, recipe, cwd }
}

test('autonomous Chrome writes verify the draft, linked revision and promoted copy without operator input', t => {
  const { setup, run, propose, apply, trace, proof } = install(t)
  setup()
  assert.equal(run('auth', 'status').mode, 'autonomous')
  const proposal = propose()
  assert.equal(proposal.nextActor, 'agent')
  assert.match(proposal.next, / apply --operation /)
  const draft = apply(proposal)
  assert.equal(draft.status, 'verified')
  assert.deepEqual(draft.order, proof(proposal).result.frameIds)
  const { session } = run('author', '--from', draft.operation)
  let revision
  try {
    const review = run('review', '--operation', draft.operation, '--session', session)
    const { frames: [frame] } = JSON.parse(readFileSync(join(review.directory, 'layers.json')))
    const edits = [{ frame: frame.id, node: frame.layers[1].id, property: 'x', value: 2 }]
    const change = run('revise', '--from', draft.operation, '--baseline', basename(review.directory),
      '--edits', JSON.stringify(edits), '--session', session)
    assert.equal(change.session, session)
    revision = apply(change)
    assert.equal(revision.status, 'verified')
    assert.equal(revision.unchangedDraftLayers, 3)
    assert.equal(revision.comparisons[0].pixels.outsidePixels, 0)
  } finally {
    run('end-author', '--session', session)
  }
  const promotion = run('promote', '--from', revision.operation, '--baseline', basename(revision.directory),
    '--frame', draft.order[0], '--new-page', 'Chosen')
  const copy = apply(promotion)
  assert.equal(copy.status, 'verified')
  assert.equal(copy.copies[0].pixelChanges, 0)
  assert.equal(copy.copies[0].copy, proof(promotion).result.copies[0].copy)
  assert.deepEqual(run('status').attention, [])
  assert.throws(() => apply(promotion), error => JSON.parse(error.stderr).error === 'operation-not-prepared')
  assert.equal(trace().filter(event => event.endsWith('/authorize')).length, 3)
  assert.equal(trace().filter(event => event === 'create').length, 2)
})

test('switching a prepared Chrome operation to manual refuses automatic execution and preserves the host path', async t => {
  const { setup, run, propose, apply, trace, issued, attempt } = install(t)
  setup()
  const proposal = propose()
  assert.throws(() => run('apply', '--operation', proposal.plan.operation, '--recipe', 'last-light'),
    error => JSON.parse(error.stderr).error === 'recipe-changed')
  run('auth', 'manual')
  assert.equal(run('auth', 'status').mode, 'manual')
  assert.throws(() => apply(proposal), error => JSON.parse(error.stderr).error === 'manual-approval-required')
  assert.equal(issued(proposal.plan.operation), false)
  assert.equal(run('inspect', '--operation', proposal.plan.operation).status, 'prepared')
  assert.ok(!trace().some(event => event.endsWith('/authorize') || event === 'create'))
  assert.equal((await attempt(proposal, 'confirm')).status, 'verified')
  assert.equal(trace().filter(event => event.endsWith('/authorize')).length, 1)
})

test('the browser owner enforces updated document, page and session boundaries without restarting', async t => {
  const { root, setup, run, propose, apply, issued, trace } = install(t)
  setup()
  // The synthetic operator can configure only this disposable fixture.
  const scope = (...args) => authCommand(join(root, 'private'), ['scoped', ...args], async () => {})
  await scope('--file-key', 'A')
  const draft = apply(propose())
  assert.equal(draft.status, 'verified')
  const { session } = run('author', '--from', draft.operation)
  try {
    const promotion = run('promote', '--from', draft.operation, '--baseline', basename(draft.directory),
      '--frame', draft.order[0], '--new-page', 'Chosen', '--session', session)
    const outside = error => JSON.parse(error.stderr).error === 'outside-authorization-scope'
    await scope('--file-key', 'A', '--page-id', draft.pageId)
    assert.throws(() => apply(promotion), outside)
    await scope('--session', session)
    assert.throws(() => run('apply', '--operation', promotion.plan.operation), outside)
    assert.equal(issued(promotion.plan.operation, 'promote'), false)
    assert.equal(apply(promotion).status, 'verified')
  } finally {
    run('end-author', '--session', session)
  }
  assert.equal(trace().filter(event => event.endsWith('/authorize')).length, 2)
})

test('autonomous apply surfaces an independent observer failure and only read-only recovery can complete it', t => {
  const { setup, run, propose, apply, reload, trace, root } = install(t, 500)
  setup()
  const proposal = propose()
  const id = ['--operation', proposal.plan.operation]
  // The fixture marks a label as missing its font after the writer completes.
  writeFileSync(join(root, 'private', 'missing-font'), '', { flag: 'wx' })
  assert.throws(() => apply(proposal), error => {
    const failure = JSON.parse(error.stderr)
    assert.equal(failure.error, 'created-unverified')
    assert.equal(failure.reason, 'browser-font-unavailable')
    return failure.role === 'observer'
  })
  assert.equal(run('inspect', ...id).status, 'created-unverified')
  assert.throws(() => apply(proposal), error => JSON.parse(error.stderr).error === 'operation-not-prepared')
  reload('fonts')
  setup()
  assert.equal(run('reconcile', ...id).status, 'verified')
  assert.equal(trace().filter(event => event.endsWith('/authorize')).length, 1)
  assert.equal(trace().filter(event => event === 'create').length, 1)
})

test('superseded revisions point to the verified successor without replay or a spurious hold', async t => {
  const { root, setup, propose, attempt, run, trace } = install(t)
  setup()
  const home = join(root, 'private')
  const draft = await attempt(propose(), 'confirm')
  function revision(x) {
    const review = run('review', '--operation', draft.operation)
    const { frames: [f] } = JSON.parse(readFileSync(join(review.directory, 'layers.json')))
    const edits = [{ frame: f.id, node: f.layers[1].id, property: 'x', value: x }]
    return run('revise', '--from', draft.operation, '--baseline', basename(review.directory),
      '--edits', JSON.stringify(edits))
  }
  const a = await attempt(revision(2), 'confirm')
  const b = await attempt(revision(3), 'confirm')
  const c = revision(4)
  const check = () => checkBrowserWrites(home, c.plan.binding)
  const inspect = () => run('inspect', '--operation', a.operation)
  const redirect = id => error => {
    const report = JSON.parse(error.stdout)
    assert.equal(report.status, 'superseded')
    assert.equal(report.supersededBy, id)
    assert.equal(report.next, 'creative-figma reconcile --operation ' + id)
    return error.status === 2
  }
  check()
  assert.throws(() => run('reconcile', '--operation', a.operation), redirect(b.operation))
  assert.throws(() => run('revise', '--verify', a.operation), redirect(b.operation))
  assert.deepEqual(inspect().attempts, [])
  check()

  // A previous CLI could have already recorded this obsolete mismatch.
  const record = join(home, 'revisions', a.operation, 'reconcile-' + randomUUID() + '.json')
  const failure = { operation: a.operation, at: new Date().toISOString(), status: 'revised-unverified' }
  const failed = reason => writeFileSync(record, JSON.stringify({ ...failure, reason }), { mode: 0o600 })
  failed('edit-mismatch')
  assert.throws(check, /write-unresolved/)
  assert.equal(run('status').attention[0].supersededBy, b.operation)
  run('reconcile', '--operation', draft.operation)
  assert.throws(check, /write-unresolved/)
  const current = run('reconcile', '--operation', b.operation)
  assert.equal(current.status, 'verified')
  assert.equal(inspect().resolvedBy, b.operation)
  assert.equal(inspect().latestAttempt.reason, 'edit-mismatch')
  assert.deepEqual(run('status').attention, [])
  check()
  withoutProof(join(current.directory, 'layers.json'), () => assert.throws(check, /write-unresolved/))
  failed('reference-changed')
  assert.throws(check, /write-unresolved/)
  failed('edit-mismatch')
  assert.equal(trace().filter(s => s === 'owned://authorize').length, 3)
  const latest = await attempt(c, 'confirm')
  assert.equal(latest.status, 'verified')
  assert.throws(() => run('reconcile', '--operation', a.operation), redirect(latest.operation))
  assert.equal(trace().filter(s => s === 'owned://authorize').length, 4)
  assert.equal(inspect().resolvedBy, b.operation)
  check()
})

test('resident failure should identify the operation, cause and recovery step', async t => {
  const { setup, propose, attempt, run } = install(t, 0)
  setup()
  const { operation: from } = await attempt(propose(), 'confirm')
  const owner = run('resident', 'start', '--from', from)
  const control = ['--resident', owner.resident]
  try {
    const attachment = run('resident', 'attach', ...control, '--from', from)
    const session = ['--session', attachment.session]
    const review = run('review', '--operation', from, ...session)
    const { frames: [f] } = JSON.parse(readFileSync(join(review.directory, 'layers.json')))
    const changes = [{ frame: f.id, node: f.layers[1].id, property: 'x', value: 2 }]
    const proposal = run('revise', '--from', from, '--baseline', basename(review.directory),
      '--edits', JSON.stringify(changes), ...session)
    const failure = await attempt(proposal, 'missing-font')
    const id = proposal.plan.operation
    const record = run('inspect', '--operation', id)
    assert.equal(record.reason, 'browser-font-unavailable')
    assert.equal(failure.operation, id)
    assert.equal(failure.reason, record.reason)
    assert.equal(failure.stage, record.stage)
    assert.equal(failure.role, record.role)
    assert.equal(failure.next, 'creative-figma inspect --operation ' + id)
  } finally {
    try { run('resident', 'stop', ...control) }
    catch (e) { assert.equal(JSON.parse(e.stderr).error, 'resident-unavailable') }
  }
})

test('browser setup selects the exact editor among two identically titled tabs and invalidates a reload', t => {
  const { setup, run, reload, root } = install(t)
  const project = join(root, 'temporary project')
  mkdirSync(project)
  const initial = setup(project)
  // Windows will refuse the move if the detached owner retained the
  // project as its working directory. The owner must remain available.
  renameSync(project, project + ' moved')
  assert.equal(initial.backend, 'browser')
  assert.equal(initial.designTabs, 2)
  assert.equal(initial.writeAuthority, false)
  assert.equal(initial.ready, true)
  assert.equal(initial.signedIn, true)
  assert.equal(initial.capabilities.privateMarkers, false)
  assert.equal(initial.checkpointStorage, 'private-browser-journal')
  assert.equal(initial.writeCapable, true)
  assert.equal(run('health', ...target).instance, initial.instance)
  assert.equal(run('status').backend, 'browser')
  for (const command of [['init'], ['setup', '--manual', '--json']]) {
    assert.throws(() => run(...command), error =>
      error.status === 1 && JSON.parse(error.stderr).error === 'explicit-browser-setup-required')
  }
  assert.equal(run('browser', 'status').instance, initial.instance)
  reload()
  assert.throws(() => run('browser', 'status'), error =>
    error.status === 2 && JSON.parse(error.stdout).error === 'browser-context-changed')
  assert.notEqual(setup().instance, initial.instance)
})

test('one-shot and persistent browser reads across CLI exits are bound and read-only', t => {
  const { setup, run, trace } = install(t)
  const initial = setup()
  assert.throws(() => run('read', ...title, '--file-key', 'B', '--once'), error =>
    error.status === 1 && /document-mismatch|backend-target-mismatch/.test(JSON.parse(error.stderr).error))
  const first = run('read', ...target, '--once')
  assert.equal(first.browser.fileKey, 'A')
  assert.equal(first.instance, initial.instance)
  assert.equal(first.documentWrites, 0)
  assert.deepEqual(first.data.children, [])
  const bundled = run('explore', '--native-only', ...title, '--page', 'Last Light posters', '--blank', '--recipe', 'last-light')
  assert.deepEqual(bundled.plan.binding, first.browser)
  assert.equal(bundled.plan.recipeHash, run('guide').example.sha256)
  assert.equal(run('inspect', '--operation', bundled.plan.operation).issued, false)
  const paired = run('pair', '--persistent', ...title)
  const session = ['--session', paired.session]
  const before = run('session-status', ...session)
  assert.equal(before.reconnects, 0)
  assert.equal(before.writeAuthority, false)
  assert.equal(before.backend, 'browser')
  assert.deepEqual(run('reconnect', ...session), { ...before, reconnects: 1 })
  const next = run('read', ...title, ...session)
  assert.equal(next.session, paired.session)
  assert.equal(next.instance, initial.instance)
  assert.equal(next.read, 2)
  assert.equal(next.documentWrites, 0)
  assert.deepEqual(next.data, first.data)
  assert.equal(run('end-reads', ...session).ended, true)
  assert.throws(() => run('read', ...title, ...session), error =>
    error.status === 1 && /session-unavailable/.test(JSON.parse(error.stderr).error))
  assert.ok(!trace().some(event => ['writer', 'create', 'owned://authorize'].includes(event)))
})

test('a dropped browser drawing reply stays unresolved until the checkpoint is observed without replay', async t => {
  const { setup, run, attempt, propose, trace, reload, proof } = install(t)
  setup()
  const proposal = propose()
  const id = ['--operation', proposal.plan.operation]
  await attempt(proposal, 'drop')
  assert.equal(run('inspect', ...id).status, 'write-unresolved')
  assert.equal(trace().filter(event => event === 'lost-confirmation-0').length, 1)
  reload()
  setup()
  const { file, result } = proof(proposal)
  withoutProof(file, () => unresolved(run, proposal.plan.operation, 'draft-checkpoint-missing'))
  const recovered = run('reconcile', ...id)
  assert.equal(recovered.status, 'verified')
  assert.equal(recovered.acknowledged, false)
  assert.equal(recovered.pageId, result.pageId)
  assert.deepEqual(recovered.order, result.frameIds)
  assert.deepEqual(recovered.frames.map(frame => frame.name), ['One', 'Two'])
  assert.equal(run('inspect', ...id).status, 'verified')
  assert.equal(trace().filter(event => event === 'owned://authorize').length, 1)
  assert.equal(trace().filter(event => event === 'create').length, 1)
})

test('a missing font at preflight stops a promotion before requesting approval', async t => {
  const { setup, attempt, propose, run, reload, trace } = install(t, 0)
  setup()
  const draft = await attempt(propose(), 'confirm')
  const promotion = run('promote', '--from', draft.operation, '--baseline', basename(draft.directory),
    '--frame', draft.order[0], '--new-page', 'Selected')
  reload('font-unavailable')
  setup()
  const failure = await attempt(promotion, 'font-refusal')
  assert.equal(failure.error, 'browser-font-unavailable')
  assert.equal(run('inspect', '--operation', promotion.plan.operation).status, 'prepared')
  assert.equal(failure.missingFonts.layers, 1)
  for (const event of ['owned://authorize', 'create']) {
    assert.equal(trace().filter(e => e === event).length, 1, event)
  }
})

test('a rejected native font load reports the exact request without replaying the recipe', async t => {
  const { setup, run, propose, attempt, root, trace } = install(t)
  setup()
  writeFileSync(join(root, 'custom drawing.mjs'), `export async function drawTwin(figma) {
    await figma.loadFontAsync({ family: 'Newsreader', style: 'Italic' })
  }`)
  const proposal = propose()
  const failure = await attempt(proposal, 'failed-load')
  assert.equal(failure.error, 'write-unresolved')
  assert.equal(failure.reason, 'browser-font-unavailable')
  assert.deepEqual(failure.failedFontLoad, { family: 'Newsreader', style: 'Italic' })
  assert.deepEqual(run('inspect', '--operation', proposal.plan.operation).interruption.failedFontLoad, failure.failedFontLoad)
  assert.equal(trace().filter(e => e === 'owned://authorize').length, 1)
  assert.equal(trace().filter(e => e === 'create').length, 1)
})

test('a browser font timeout preserves the issued draft and recovers through observation only', async t => {
  const { setup, run, attempt, propose, trace, reload, proof } = install(t, 500)
  assert.equal(setup().fontTimeoutMs, 500)
  const proposal = propose()
  const id = ['--operation', proposal.plan.operation]
  const failure = await attempt(proposal, 'missing-font')
  assert.equal(failure.error, 'created-unverified')
  assert.equal(failure.role, 'observer')
  assert.equal(failure.reason, 'browser-font-unavailable')
  function checkFonts({ layers, faces, truncated, waitedMs }) {
    assert.equal(layers, 1)
    assert.deepEqual(faces, [{ family: 'IBM Plex Mono', style: 'Medium' }])
    assert.equal(truncated, false)
    assert.ok(Number.isFinite(waitedMs) && waitedMs > 0)
  }
  checkFonts(failure.missingFonts)
  const interrupted = run('inspect', ...id)
  assert.equal(interrupted.status, 'created-unverified')
  assert.deepEqual(interrupted.interruption.missingFonts, failure.missingFonts)
  const { frameIds } = proof(proposal).result

  // The first index read needs no fonts. The next read goes over the
  // reusable session socket, which must retain the same diagnostics.
  const session = run('pair', '--persistent', ...title).session
  assert.throws(() => run('read', ...title, '--sources', frameIds.join(','), '--session', session), error => {
    const report = JSON.parse(error.stderr)
    assert.equal(report.error, 'browser-font-unavailable')
    checkFonts(report.missingFonts)
    return error.status === 1
  })
  reload('fonts')
  setup()
  const recovered = run('reconcile', ...id)
  assert.equal(recovered.status, 'verified')
  assert.deepEqual(recovered.order, frameIds)
  assert.deepEqual(run('inspect', ...id).interruption, interrupted.interruption)
  const { frames } = JSON.parse(readFileSync(join(recovered.directory, 'layers.json')))
  assert.equal(frames[0].layers[1].hasMissingFont, false)
  const events = trace()
  assert.deepEqual(events.filter(e => e.startsWith('font-')), ['font-pending', 'font-ready'])
  for (const event of ['writer', 'owned://authorize', 'create', 'owned://checkpoint']) {
    assert.equal(events.filter(e => e === event).length, 1, event)
  }
})

test('a decline, changed recipe or reload after browser preflight issues no permit and creates no page', async t => {
  const { setup, propose, attempt, trace } = install(t)
  setup()
  assert.match(await attempt(propose(), 'decline'), /approval/)
  assert.match(await attempt(propose(), 'change'), /recipe-changed/)
  assert.match(await attempt(propose(), 'reload'), /context-changed|stale|disconnected|cancelled/)
  assert.ok(!trace().includes('owned://authorize'))
})

test('one browser fixture decision creates two editable drafts and fresh observers verify them after reload', async t => {
  const { setup, run, reload, propose, issued, attempt, trace, proof } = install(t)
  const initial = setup()
  const proposal = propose()
  const { plan } = proposal
  assert.equal(plan.binding.fileKey, 'A')
  assert.equal(plan.blank, true)
  assert.ok(!trace().includes('writer'))
  const result = await attempt(proposal, 'confirm')
  assert.equal(result.status, 'verified')
  assert.equal(result.browserObservation, 'issuing-editor')
  assert.ok(issued(plan.operation))
  assert.equal(run('inspect', '--operation', plan.operation).status, 'verified')
  reload()
  assert.notEqual(setup().instance, initial.instance)
  const checkpoint = proof(proposal)
  withoutProof(checkpoint.file, () => {
    const before = trace()
    assert.throws(() => run('review', '--operation', plan.operation), error =>
      error.status === 1 && JSON.parse(error.stderr).error === 'invalid-journal')
    assert.deepEqual(trace(), before)
  })
  const review = run('review', '--operation', plan.operation)
  assert.equal(review.browserObservation, 'different-editor')
  assert.equal(review.pageId, checkpoint.result.pageId)
  assert.deepEqual(review.order, checkpoint.result.frameIds)
  assert.deepEqual(review.frames.map(frame => frame.name), ['One', 'Two'])
  assert.deepEqual(review.order, result.order)
  const { frames } = JSON.parse(readFileSync(join(review.directory, 'layers.json')))
  for (const [index, frame] of frames.entries()) {
    assert.deepEqual(frame.layers.map(layer => layer.type), ['FRAME', 'TEXT'])
    assert.equal(frame.layers[1].characters, 'Test ' + frame.name)
    const file = 'frame-' + (index + 1) + '.png'
    assert.equal(review.files[file].sha256, result.files[file].sha256)
  }
  const index = run('read', ...target, '--once')
  assert.equal(index.data.pages.length, 2)
  assert.deepEqual(index.data.children, [])
  const pair = run('pair', '--persistent', ...title)
  const sources = run('read', ...title, '--sources', review.order.join(','), '--session', pair.session)
  run('end-reads', '--session', pair.session)
  const explicit = run('explore', ...title, '--page', 'Studies', '--recipe', 'last-light',
    '--index', pair.id, '--reference', sources.id)
  assert.deepEqual(explicit.plan.binding, plan.binding)
  assert.deepEqual(explicit.plan.sources.map(source => source.target), review.order)
  assert.equal(run('inspect', '--operation', explicit.plan.operation).issued, false)
  for (const name of ['writer', 'owned://authorize', 'create', 'owned://checkpoint']) {
    assert.equal(trace().filter(event => event === name).length, 1, name)
  }
})

for (const [replacement, reason] of [['page', 'wrong-draft'], ['frame', 'draft-changed']]) {
  test('a reloaded browser draft with a replacement ' + replacement + ' ID fails review without a retry', async t => {
    const { setup, run, reload, propose, attempt, trace } = install(t)
    const initial = setup()
    const result = await attempt(propose(), 'confirm')
    reload(replacement)
    assert.notEqual(setup().instance, initial.instance)
    const page = run('read', ...target, '--once').data.pages[1]
    const frames = run('read', page.id, ...target, '--once', '--scope', 'children').data.children
    assert.equal(page.name, 'Test drafts')
    assert.deepEqual(frames.map(f => f.name), ['One', 'Two'])
    assert.equal(page.id === result.pageId, replacement !== 'page')
    assert.equal(frames[0].id === result.order[0], replacement !== 'frame')
    assert.equal(frames[1].id, result.order[1])
    assert.throws(() => run('review', '--operation', result.operation), error =>
      error.status === 1 && JSON.parse(error.stderr).error === reason)
    const { latestAttempt } = run('inspect', '--operation', result.operation)
    assert.equal(latestAttempt.status, 'created-unverified')
    assert.equal(latestAttempt.reason, reason)
    for (const event of ['writer', 'owned://authorize', 'create', 'owned://checkpoint']) {
      assert.equal(trace().filter(e => e === event).length, 1, event)
    }
  })
}

test('browser resident reattaches without authority, corrects both drafts and recovers a lost promotion once', async t => {
  const { setup, run, propose, attempt, trace, reload, proof } = install(t)
  setup()
  const { operation: from } = await attempt(propose(), 'confirm')
  const owner = run('resident', 'start', '--from', from)
  const control = ['--resident', owner.resident]
  const attach = () => run('resident', 'attach', ...control, '--from', from)
  let frame, revision, handle
  try {
    assert.equal(owner.writeAuthority, false)
    assert.equal(owner.backend, 'browser')
    handle = attach()
    const first = handle.session
    assert.equal(run('end-author', '--session', first).detached, true)
    handle = attach()
    assert.notEqual(handle.session, first)
    assert.equal(handle.writeAuthority, false)
    assert.throws(() => run('review', '--operation', from, '--session', first), error =>
      JSON.parse(error.stderr).error === 'author-session-mismatch')
    const session = ['--session', handle.session]
    const review = run('review', '--operation', from, ...session)
    const { frames } = JSON.parse(readFileSync(join(review.directory, 'layers.json')))
    frame = frames[0].id
    const edits = frames.map(({ id, layers }, i) => ({
      frame: id, node: layers[1].id, property: i ? 'y' : 'x', value: i ? 3 : 2
    }))
    const change = run('revise', '--from', from, '--baseline', basename(review.directory),
      '--edits', JSON.stringify(edits), ...session)
    revision = await attempt(change, 'confirm')
    assert.equal(revision.browserObservation, 'issuing-editor')
    assert.equal(revision.unchangedDraftLayers, 2)
    assert.deepEqual(revision.comparisons.map(c => [c.pixels.changedPixels, c.pixels.outsidePixels]), [[2, 0], [2, 0]])
  } finally {
    if (handle?.session) run('end-author', '--session', handle.session)
    run('resident', 'stop', ...control)
  }
  const promotion = run('promote', '--from', revision.operation, '--baseline', basename(revision.directory),
    '--frame', frame, '--new-page', 'Chosen')
  const operation = promotion.plan.operation
  await attempt(promotion, 'drop')
  const unknown = run('inspect', '--operation', operation)
  assert.equal(unknown.status, 'write-unresolved')
  assert.equal(unknown.acknowledged, false)
  const permits = () => trace().filter(path => path.endsWith('/authorize')).length
  assert.equal(permits(), 3)
  assert.equal(trace().filter(event => event === 'lost-confirmation-1').length, 1)
  const checkpoint = proof(promotion)
  reload()
  setup()
  withoutProof(checkpoint.file, () => unresolved(run, operation, 'destination-stamp-mismatch'))
  const result = run('reconcile', '--operation', operation)
  assert.equal(result.status, 'verified')
  assert.equal(result.browserObservation, 'different-editor')
  assert.equal(JSON.parse(readFileSync(join(result.directory, 'verified.json'))).browserObservation, 'different-editor')
  assert.equal(result.acknowledged, false)
  assert.equal(result.copies.length, 1)
  assert.equal(result.copies[0].source, frame)
  assert.equal(result.copies[0].pixelChanges, 0)
  assert.deepEqual(result.destination, checkpoint.result.destination)
  assert.deepEqual(checkpoint.result.copies, [{ source: frame, copy: result.copies[0].copy }])
  assert.deepEqual(run('status').attention, [])
  // A retained receipt cannot stand in for the browser's lost ID witness.
  const promotionStatus = () => run('promote', '--status', operation)
  assert.equal(promotionStatus().status, 'verified')
  withoutProof(checkpoint.file, () => {
    assert.equal(run('inspect', '--operation', operation).status, 'damaged')
    assert.throws(promotionStatus, error => JSON.parse(error.stderr).error === 'draft-checkpoint-missing')
  })
  const bytes = readFileSync(checkpoint.file)
  const { sha256, ...witness } = JSON.parse(bytes)
  witness.result.copies[0].copy = '12345:67890'
  const hash = createHash('sha256').update(JSON.stringify(witness)).digest('hex')
  assert.notEqual(hash, sha256)
  try {
    writeFileSync(checkpoint.file, JSON.stringify({ ...witness, sha256: hash }))
    assert.throws(promotionStatus, error => JSON.parse(error.stderr).error === 'draft-checkpoint-invalid')
    assert.equal(run('inspect', '--operation', operation).status, 'damaged')
  } finally {
    writeFileSync(checkpoint.file, bytes)
  }
  assert.equal(promotionStatus().status, 'verified')
  reload('copy')
  setup()
  assert.throws(() => run('reconcile', '--operation', operation), error => {
    const changed = JSON.parse(error.stdout)
    return error.status === 2 && changed.previouslyVerified && changed.reason === 'unexpected-copy'
  })
  const warning = promotionStatus()
  assert.equal(warning.status, 'verified')
  assert.equal(warning.attention, true)
  assert.equal(warning.latestAttempt.reason, 'unexpected-copy')
  assert.equal(warning.next, 'creative-figma reconcile --operation ' + operation)
  assert.equal(permits(), 3)
  assert.equal(trace().filter(event => event === 'create').length, 2)
  assert.equal(trace().filter(event => event === 'owned://checkpoint').length, 2)
})


test('a document resident executes newly written recipes in one bound Chrome editor and revisits earlier drafts', t => {
  const { setup, run, propose, apply, trace, proof, recipe, cwd } = install(t)
  for (const part of ['quickjs-emscripten-core','@jitl/quickjs-ffi-types','@jitl/quickjs-wasmfile-release-sync']) {
    cpSync(new URL('../node_modules/' + part, import.meta.url), join(cwd,'node_modules',part), {recursive:true})
  }
  setup()
  const first = apply(propose())
  const prior = trace().length
  const owner = run('resident','start','--document','--from',first.operation)
  try {
    assert.equal(owner.documentResident, true)
    assert.equal(owner.writeAuthority, false)
    const index = run('read', ...target, '--once')
    assert.equal(index.documentWrites, 0)
    assert.equal(index.data.pages.length, 2)
    assert.equal(index.browser.fileKey, 'A')
    for (const name of ['Meridian','Conjunction']) {
      writeFileSync(recipe,'export async function draw(api){ const frame = api.createFrame(); frame.name = "'+name+'"; const t = api.createText(); t.characters = frame.name; t.x = frame.width / 4; frame.appendChild(t); return [frame] }')
      const next = run('explore', '--native-only',...title,'--recipe',recipe,'--page',name,'--sources',first.frames[0].id)
      assert.equal(apply(next).status, 'verified')
      proof(next)
      assert.equal(run('resident','status').resident,owner.resident)
    }
    const last = run('review','--operation',first.operation)
    assert.equal(last.status,'verified')
    assert.deepEqual(last.files,first.files)
    assert.equal(run('resident','status').from,first.operation)
    const events = trace().slice(prior)
    assert.equal(events.filter(e=>e.endsWith('/claim')).length,1)
    assert.equal(events.filter(e=>e.endsWith('/authorize')).length,2)
    assert.equal(events.filter(e=>e.endsWith('/checkpoint')).length,2)
    assert.equal(events.filter(e=>e.endsWith('/recipe')).length,8)
    assert.equal(events.filter(e=>e==='release').length,0)
  } finally {
    try { run('resident','stop','--resident',owner.resident) } catch {}
  }
})

for (const mode of ['direct','document']) {
  test('a lost '+mode+' Chrome client reply triggers reconciliation and never a second grant', t => {
    const {run, setup, trace, root, cwd, recipe, propose, apply, proof} = install(t)
    setup()
    let resident, next
    if (mode==='document') {
      for (const part of ['quickjs-emscripten-core','@jitl/quickjs-ffi-types','@jitl/quickjs-wasmfile-release-sync']) {
        cpSync(new URL('../node_modules/'+part,import.meta.url),join(cwd,'node_modules',part),{recursive:true})
      }
      const a=apply(propose())
      resident=run('resident','start','--document','--from',a.operation).resident
      writeFileSync(recipe,'export async function poster(api){ const f=api.createFrame(); f.name="New print"; const t=api.createText(); t.characters=f.name; f.appendChild(t); return [f] }')
      next=run('explore', '--native-only', ...title,'--page','Next','--sources',a.frames[0].id,'--recipe',recipe)
    } else next=propose()
    try {
      const start=trace().length
      const operation=next.plan.operation
      const log=join(root,'lost-reply.log')
      const report=JSON.parse(execFileSync(process.execPath,[
        '--import',new URL('./support/drop-client-reply.mjs',import.meta.url).href,join(cwd,'bin','creative-figma'),
        'apply','--operation',operation,'--recipe',recipe
      ],{cwd,env:{...process.env,CREATIVE_FIGMA_HOME:join(root,'private'),TEST_LOST_OPERATION:operation,
        TEST_LOST_EVENTS:log},stdio:'pipe',timeout:30000,windowsHide:true}))
      assert.equal(report.status,'verified')
      assert.deepEqual(report.recovery,{mode:'read-only',replayed:false})
      assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),
        ['preflight',resident?'explore':'decide','reply-dropped','reconcile'])
      assert.equal(proof(next).result.pageId,report.pageId)
      const events=trace().slice(start)
      assert.equal(events.filter(e=>e.endsWith('/authorize')).length,1)
      assert.equal(events.filter(e=>e.endsWith('/checkpoint')).length,1)
      assert.equal(events.filter(e=>e==='create').length,1)
      assert.equal(run('inspect','--operation',operation).attempts.at(-1).status,'verified')
    } finally {
      if(resident)try { run('resident','stop','--resident',resident) } catch (e) { assert.match(String(e.stderr),/resident-unavailable/) }
    }
  })
}

test('browser CLI can append twice to one page, then inspect each batch and the original independently', t => {
  const { setup, run, propose, apply, trace, recipe } = install(t)
  setup()
  const first = apply(propose())
  const original = run('read', ...target, '--once').data.pages
  const subsequent = []
  for (let i = 0; i < 2; i++) {
    const next = run('explore', '--native-only',...title,'--recipe',recipe,'--destination',first.pageId)
    subsequent.push(apply(next))
  }
  assert.deepEqual(run('read', ...target, '--once').data.pages, original)
  for (const batch of [first, ...subsequent]) {
    const current = run('review','--operation', batch.operation)
    assert.equal(current.status, 'verified')
    assert.deepEqual(current.files, batch.files)
  }
  assert.equal(trace().filter(e=>e.endsWith('/authorize')).length,3)
})

test('source-free print creates an independent page in a populated file and supports later edits', t => {
  const { setup, run, propose, apply, recipe, root, proof } = install(t)
  setup()
  const existing = apply(propose())
  const bytes = readFileSync(join(existing.directory, 'frame-1.png'))
  const sha = data => createHash('sha256').update(data).digest('hex')
  const frame = sha(bytes)
  const options = { caption: 'Series ' }
  const hashes = { recipe: sha(readFileSync(recipe)), options: sha(JSON.stringify(options)) }
  const layoutHash = sha('{}')
  const print = JSON.stringify({ kind: 'cape-print', version: 1, language: 'compat',
    options, hashes, layoutHash, selection: 'frames', roots: 2, frames: [frame, frame],
    comparison: frame, sourceIds: [] })
  const path = join(root, 'print-' + sha(print) + '.json')
  writeFileSync(path, print)
  writeFileSync(join(root, 'layout.json'), '{}')
  for (const name of ['frame-01', 'frame-02', 'comparison']) writeFileSync(join(root, name + '.png'), bytes)
  writeFileSync(join(root, 'render.json'), JSON.stringify({ kind: 'local-render', version: 1,
    print: sha(print), hashes, layoutHash, selection: 'frames', returned: [1, 2],
    frames: [{ sha256: frame }, { sha256: frame }], comparison: { sha256: frame }, warningCount: 0 }))
  const pair = ['--recipe', recipe, '--print', path]
  const create = (...flags) => run('explore', ...title, '--page', 'Separate page', ...flags, ...pair)
  assert.throws(() => create('--blank'), err => err.stderr.includes('document-not-blank'))
  const proposal = create()
  assert.equal(proposal.plan.independentPage, true)
  assert.equal(proposal.plan.blank, undefined)
  assert.equal(proposal.plan.reference, null)
  assert.equal(proposal.plan.effect, 'create-one-new-draft-page')
  const draft = run('apply', '--operation', proposal.plan.operation, ...pair)
  assert.equal(draft.status, 'verified')
  assert.deepEqual(draft.order, proof(proposal).result.frameIds)
  assert.ok(draft.pageId && existing.pageId)
  assert.notEqual(existing.pageId, draft.pageId)
  assert.throws(() => create(), err => err.stderr.includes('destination-exists'))
  const review = run('review', '--operation', draft.operation)
  const { frames: [first] } = JSON.parse(readFileSync(join(review.directory, 'layers.json')))
  const edits = [{ frame: first.id, node: first.layers[1].id, property: 'x', value: 2 }]
  const change = run('revise', '--from', draft.operation, '--baseline', basename(review.directory),
    '--edits', JSON.stringify(edits))
  assert.equal(change.plan.independentIndexHash, proposal.plan.indexHash)
  const revised = apply(change)
  assert.equal(revised.status, 'verified')
  const promotion = run('promote', '--from', revised.operation, '--baseline', basename(revised.directory),
    '--frame', draft.order[0], '--new-page', 'Chosen')
  assert.equal(apply(promotion).status, 'verified')
  assert.deepEqual(run('status').attention, [])
})

test('a Mac setup owner at Recents can serve a hidden editor and a verified write without a second launch',
  { skip:process.platform !== 'darwin' }, t => {
    const { run, trace, propose, apply, root } = install(t)
    writeFileSync(join(root, 'recents'), '')
    const stopped = e => e.status === 2
    assert.throws(() => run('setup','--browser','--json'), stopped)
    const setup = () => run('setup','--browser','--background','--open',...target,'--json')
    const connected = setup()
    assert.equal(connected.background, true)
    assert.equal(connected.writeCapable, true)
    assert.equal(connected.writeAuthority, false)
    assert.equal(setup().instance, connected.instance)
    assert.throws(() => run('setup','--browser',...target,'--json'),
      e => stopped(e) && JSON.parse(e.stdout).error === 'browser-mode-mismatch')
    assert.equal(run('browser','status').background, true)
    assert.equal(apply(propose()).status, 'verified')
    assert.equal(trace().filter(e => e === 'create').length, 1)
    assert.deepEqual(trace().filter(e => ['owner','hidden','restricted'].includes(e)), ['owner','restricted','hidden'])
  })

test('quiet setup never displaces a bound visible editor', { skip:process.platform !== 'darwin' }, t => {
  const { setup, run } = install(t)
  const before = setup()
  assert.throws(() => run('setup','--browser','--background','--open',...target,'--json'),
    e => JSON.parse(e.stdout).error === 'browser-mode-mismatch')
  assert.equal(run('browser','status').instance, before.instance)
})
