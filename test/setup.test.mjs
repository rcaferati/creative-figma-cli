import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { simulate } from './support/driver.mjs'
import { parse } from '../src/commands.mjs'
import { run } from '../src/main.mjs'
import { guide, setupHint } from '../src/setup.mjs'
import { ready } from '../src/local.mjs'
import { start } from '../src/session.mjs'

const title = ['--title', 'Last Light']
const keyed = [...title, '--file-key', 'SampleKey']
function fixture(t, opts) {
  const base = mkdtempSync(join(tmpdir(), 'cf-setup-'))
  const root = join(base, 'new')
  const driver = simulate(root, opts)
  const launch = job => start(job, { root, driver, number: 0, claimTimeout: 1500 })
  const runJob = job => run(job, { root, driver, launch, number: 0 })
  const setup = (...args) => runJob(parse(['setup', ...args]))
  t.after(async () => {
    await Promise.all(driver.plugins)
    rmSync(base, { recursive: true, force: true })
  })
  return { root, driver, runJob, setup }
}

test('setup parses only one explicit target and never consumes a pairing code', () => {
  assert.deepEqual(parse(['setup']), { action: 'setup' })
  assert.deepEqual(parse(['setup', '--json']), { action: 'setup', json: true })
  assert.deepEqual(parse(['setup', '--auto-import']), { action: 'setup', autoImport: true })
  assert.deepEqual(parse(['setup', '--manual', '--json']), { action: 'setup', autoImport: false, json: true })
  for (const flag of ['--auto-import', '--manual']) {
    assert.throws(() => parse(['setup', flag, flag]), /duplicate-flag/)
    for (const command of ['init', 'health', 'probe', 'pair', 'read']) {
      assert.throws(() => parse([command, ...(command === 'init' ? [] : title), flag]))
    }
  }
  for (const flags of [['--manual', '--auto-import'], ['--auto-import', '--manual']]) {
    assert.throws(() => parse(['setup', ...flags, ...keyed]), /conflicting-import-options/)
  }
  for (const args of [['--json','--json'], ['--file-key','File'], ['--title',''], [...title,...title],
    [...title, '--config', 'wrong'], ['--once'], ['--pair-code','-'], ['--apply','x'], ['1:2']]) {
    assert.throws(() => parse(['setup', ...args]))
  }
  assert.throws(() => parse(['probe', ...title, '--json']))
})

test('setup without a selected title never probes and repeat checks preserve the manifest and idle script', async t => {
  const { root, setup, driver } = fixture(t)
  const first = await setup()
  const p = ready(root)
  assert.equal(first.bridge, 'created')
  assert.equal(first.manifest, p.manifest)
  assert.equal(first.ready, false)
  assert.equal(first.reason, 'target-required')
  assert.equal(first.identityVerified, false)
  const files = [p.manifest, p.code]
  const before = files.map(f => lstatSync(f).ino)
  assert.equal((await setup()).bridge, 'existing')
  assert.deepEqual(files.map(f => lstatSync(f).ino), before)
  unlinkSync(p.code)
  assert.equal((await setup()).bridge, 'repaired')
  assert.equal(lstatSync(p.manifest).ino, before[0])
  assert.equal(driver.launches, 0)
  assert.deepEqual(readdirSync(root), ['bridge'])
})

test('setup leaves foreign, staged and dangling paths intact even if another file is missing', async t => {
  const { setup, root, driver } = fixture(t)
  await setup()
  const p = ready(root)
  const task = readFileSync(p.code, 'utf8') + '// pending approval\n'
  unlinkSync(p.manifest)
  writeFileSync(p.code, task)
  await assert.rejects(setup(...title), /bridge-not-idle/)
  assert.equal(readFileSync(p.code, 'utf8'), task)
  assert(!existsSync(p.manifest))
  writeFileSync(p.code, 'another plugin')
  await assert.rejects(setup(), /different-plugin/)
  unlinkSync(p.code)
  symlinkSync(join(root, 'missing'), p.manifest, 'junction')
  await assert.rejects(setup(), /unsafe-bridge-file/)
  assert(lstatSync(p.manifest).isSymbolicLink())
  unlinkSync(p.manifest)
  writeFileSync(p.manifest, 'another manifest', { mode: 0o600 })
  await assert.rejects(setup(), /different-manifest/)
  assert(!existsSync(p.code))
  assert.equal(driver.launches, 0)
})

test('a successful setup probe closes immediately without creating any reader or content', async t => {
  const { setup, root, driver } = fixture(t)
  const original = JSON.stringify(driver.document.root)
  for (const [args, expected] of [[title, false], [keyed, true]]) {
    const result = await setup(...args)
    assert(result.ready)
    assert.equal(result.identityVerified, expected)
    assert.equal(result.pairingRequired, !expected)
    if (expected) assert.doesNotMatch(result.next, /creative-figma pair/)
    else assert.match(result.next, /creative-figma explore directly.*pairing code.*standalone reads.*creative-figma pair --title/)
    assert.equal(result.probe.contentRead, false)
    assert(!JSON.stringify(result).includes('SampleKey'))
    assert.equal(JSON.stringify(driver.document.root), original)
    assert.deepEqual(readdirSync(root), ['bridge'])
    assert(!existsSync(ready(root).socket))
  }
  assert.equal(driver.code, undefined)
  assert.deepEqual(driver.endpoints, ['/claim', '/next', '/stopped', '/claim', '/next', '/stopped'])
  await Promise.all(driver.plugins)
  assert.equal(driver.closed, 2)
})

test('unavailable or conflicting keys never silently fall back to unkeyed setup', async t => {
  const { setup, root, driver } = fixture(t)
  assert.equal((await setup(...title, '--file-key', 'Other')).reason, 'document-mismatch')
  driver.document.fileKey = null
  const result = await setup(...keyed)
  assert.equal(result.reason, 'pairing-required')
  assert.equal(result.ready, false)
  assert.equal(driver.launches, 2)
  ready(root)
})

test('desktop prerequisites are actionable and block dispatch', async t => {
  const { setup, driver } = fixture(t)
  for (const reason of ['accessibility-required','expected-one-figma','inactive-window-required','menu-busy',
    'swift-helper-unavailable','macos-required','document-mismatch','bridge-registration-required',
    'target-ambiguous-or-unselected','menu-unavailable']) {
    driver.health = async () => ({ ready: false, reason })
    const result = await setup(...title)
    assert.equal(result.reason, reason)
    assert.equal(result.ready, false)
    assert(result.next.length > 15)
  }
  assert.equal(driver.launches, 0)
})

test('cold reporting may use the normal guarded launcher, never after a mismatch', async t => {
  const { setup, driver } = fixture(t)
  driver.health = async () => ({ inactive: true, registered: true, ready: false,
    reportingRequired: true, reason: 'tab-unavailable' })
  assert((await setup(...title)).ready)
  driver.health = async () => ({ inactive: true, registered: true, ready: false,
    reportingRequired: true, reason: 'document-mismatch' })
  assert(!(await setup(...title)).ready)
  assert.equal(driver.launches, 1)
})

function installable(driver) {
  const state = { installed: false, imports: [], titles: 0 }
  driver.setupTitle = async () => { state.titles++; return 'Last Light' }
  driver.health = async () => ({
    registered: state.installed, registrationState: state.installed ? 'ready' : 'missing',
    inactive: true, accessibility: true, selected: true, ready: state.installed,
    reason: state.installed ? undefined : 'bridge-registration-required'
  })
  driver.importBridge = async request => {
    state.imports.push(request)
    assert.equal(state.installed, false)
    state.installed = true
    return { imported: true }
  }
  return state
}

test('manual setup never opens the system picker when an import would be needed', async t => {
  const { driver, setup } = fixture(t)
  const state = installable(driver)
  for (const args of [[], ['--json'], title, keyed]) {
    const report = await setup('--manual', ...args)
    assert.equal(report.reason, 'bridge-registration-required')
    assert.match(report.next, /Import plugin from manifest.*Go to Folder.*creative-figma setup --manual/s)
    assert.doesNotMatch(report.next, /Cancel any|--auto-import/)
    assert.equal(report.ready, false)
    assert(!report.probe)
  }
  assert.equal(state.imports.length, 0)
  assert.equal(driver.launches, 0)
})

test('a new registration uses the local manifest once and the discovered title only for a content-free probe', async t => {
  const { driver, runJob, root, setup } = fixture(t)
  const output = []
  const state = installable(driver)
  const report = await guide(parse(['setup']), runJob, {
    interactive: true, write: line => output.push(line), question: () => assert.fail('prompt')
  })
  assert(report.ready)
  assert.equal(report.registration, 'imported')
  assert.equal(report.probe.contentRead, false)
  assert.equal(report.identityVerified, false)
  assert.equal(driver.launches, 1)
  assert.equal(state.titles, 1)
  assert.deepEqual(state.imports, [{ manifest: ready(root).manifest, title: 'Last Light' }])
  assert.match(output[0], /Figma and its file picker/)
  assert.match(output.join('\n'), /Imported Creative Figma Bridge/)
  assert.match(output.join('\n'), /requires pairing/)
  assert.doesNotMatch(output.join('\n'), /Last Light|incomplete|run creative-figma setup/)
  assert.match(output.at(-1), /Setup complete/)
  assert.equal((await setup(...title)).registration, 'existing')
  assert.equal(state.titles, 1)
  assert.equal(state.imports.length, 1)
  assert.deepEqual(readdirSync(root), ['bridge'])
})

test('JSON setup and the legacy alias import once without passing a file key to the picker', async t => {
  for (const flags of [[], ['--auto-import']]) {
    const { driver, runJob, root } = fixture(t)
    const state = installable(driver)
    const output = []
    const result = await guide(parse(['setup', '--json', ...keyed, ...flags]), runJob, {
      interactive: true, write: line => output.push(line)
    })
    assert.equal(output.length, 1)
    assert.equal(JSON.parse(output[0]).registration, 'imported')
    assert.doesNotMatch(output[0], /Last Light|SampleKey/)
    assert.deepEqual(state.imports, [{ manifest: ready(root).manifest, title: 'Last Light' }])
    assert.equal(state.titles, 0)
    assert.equal(driver.launches, 1)
    assert(result.ready && result.identityVerified)
    assert.equal(result.probe.contentRead, false)
  }
})

test('setup refuses a missing, busy or ambiguous editor and never installs over another plugin', async t => {
  const { driver, setup } = fixture(t)
  const state = installable(driver)
  const health = driver.health
  for (const patch of [{ registrationState: 'unknown' }, { registrationState: 'conflict' },
    { registrationState: 'hot-reload' }, { menuBusy: true }, { inactive: false },
    { accessibility: false }, { selected: false }, { reason: 'document-mismatch' }]) {
    driver.health = async () => ({ ...await health(), ...patch })
    const result = await setup()
    assert(!result.ready)
    assert.doesNotMatch(result.next, /Import plugin from manifest/)
  }
  assert.equal(driver.launches, 0)
  assert.equal(state.imports.length, 0)
})

test('every failed picker stops once, preserves safe diagnostics and directs a registration check before manual import', async t => {
  const { driver, setup, root } = fixture(t)
  installable(driver)
  let issued = 0
  const failures = ['import-not-ready', 'import-focus-unavailable', 'import-menu-unavailable', 'import-picker-unavailable',
    'import-picker-ambiguous', 'import-picker-unsupported', 'import-folder-unavailable',
    'import-path-unverified', 'import-selection-unverified', 'import-cancelled', 'import-unconfirmed',
    'desktop-context-lost', 'desktop-timeout', 'helper-interrupted', 'helper-disconnected', 'import-return-required',
    'bridge-registration-required']
  for (const mode of [...failures, 'stale', 'no-confirmation', 'private-helper-detail']) {
    const before = issued
    driver.importBridge = async () => {
      issued++
      if (mode === 'stale') return { imported: true }
      if (mode === 'no-confirmation') return { imported: false }
      throw Object.assign(Error('private picker title and path'), { code: mode })
    }
    const result = await setup(...keyed)
    assert.equal(issued, before + 1)
    assert.equal(result.registration, 'attempted')
    assert.equal(result.reason, failures.includes(mode) ? mode : 'import-unconfirmed')
    if (mode === 'import-focus-unavailable') assert.match(result.next, /bring Figma Desktop to the front/)
    assert.equal(result.manifest, ready(root).manifest)
    assert.match(result.next, /Check Plugins → Development.*creative-figma setup --manual.*Only if.*Import plugin from manifest/s)
    assert.doesNotMatch(result.next, /creative-figma setup(?! --manual)/)
    assert.doesNotMatch(JSON.stringify(result), /private-helper-detail|private picker|SampleKey|Last Light|--auto-import/)
    assert(!result.ready && !result.probe)
  }
  assert.equal(driver.launches, 0)
})

test('lost confirmation prints the local path and manual setup checks an existing registration without reimport', async t => {
  const { driver, root, runJob, setup } = fixture(t)
  const state = installable(driver)
  const register = driver.importBridge
  driver.importBridge = async request => {
    await register(request)
    throw Error('import-unconfirmed')
  }
  const output = []
  const pending = await guide(parse(['setup']), runJob, {
    interactive: true, write: line => output.push(line)
  })
  assert.equal(pending.ready, false)
  assert.equal(driver.launches, 0)
  assert.equal(state.imports.length, 1)
  const rendered = output.join('\n')
  assert.ok(rendered.includes(JSON.stringify(ready(root).manifest)))
  assert.match(rendered, /may already be registered/)
  assert.doesNotMatch(rendered, /Last Light|--auto-import|Imported Creative Figma Bridge|Setup complete/)
  const recovered = await setup('--manual')
  assert.equal(recovered.ready, true)
  assert.equal(recovered.registration, 'existing')
  assert.equal(recovered.probe.contentRead, false)
  assert.equal(state.imports.length, 1)
  assert.equal(driver.launches, 1)
})

test('an unsafe return from the picker requires manual verification before the probe', async t => {
  for (const failure of ['helper', 'health']) {
    const { driver, root, runJob, setup } = fixture(t)
    const state = installable(driver)
    const register = driver.importBridge
    const health = driver.health
    driver.importBridge = async request => {
      await register(request)
      if (failure === 'helper') throw Error('import-return-required')
      driver.health = async () => ({ ...await health(), inactive: false })
      return { imported: true }
    }
    const output = []
    const result = await guide(parse(['setup', ...keyed]), runJob, {
      interactive: true, write: line => output.push(line)
    })
    assert.equal(result.reason, 'import-return-required')
    assert.equal(result.registration, 'attempted')
    assert.equal(driver.launches, 0)
    assert.equal(result.ready, false)
    const message = output.join('\n')
    assert.ok(message.includes(JSON.stringify(ready(root).manifest)))
    assert.match(message, /return focus to the terminal.*may already be registered.*setup --manual/s)
    assert.doesNotMatch(message, /Last Light|SampleKey|in the background|Imported Creative Figma Bridge|Setup complete/)
    assert.equal(setupHint(result.reason), result.next)
    driver.health = health
    const recovered = await setup('--manual', ...keyed)
    assert.equal(recovered.registration, 'existing')
    assert(recovered.ready && recovered.identityVerified)
    assert.equal(state.imports.length, 1)
    assert.equal(driver.launches, 1)
  }
})

test('a fresh registration check reports the specific blocker and never probes or imports twice', async t => {
  for (const [patch, reason] of [
    [{ registrationState: 'conflict' }, 'registration-conflict'],
    [{ registrationState: 'hot-reload' }, 'hot-reload-enabled'],
    [{ registrationState: 'unknown' }, 'registration-unknown'],
    [{ accessibility: false }, 'accessibility-required'],
    [{ menuBusy: true }, 'menu-busy']
  ]) {
    const { driver, setup } = fixture(t)
    const state = installable(driver)
    const health = driver.health
    driver.health = async () => ({ ...await health(), ...(state.installed && patch) })
    const report = await setup()
    assert.equal(report.reason, reason)
    assert.equal(report.ready, false)
    assert.match(report.next, /creative-figma setup --manual/)
    assert.equal(state.imports.length, 1)
    assert.equal(driver.launches, 0)
  }
})

test('a registered bridge with a failed connection gets verification steps without a second import', async t => {
  const { setup, driver, root } = fixture(t)
  const state = installable(driver)
  const original = driver.launch
  for (const code of ['bridge-timeout', 'private-launch-detail']) {
    driver.launch = async () => { throw Object.assign(Error('private-launch-detail'), { code }) }
    const report = await setup(...keyed)
    assert.equal(report.ready, false)
    assert.equal(report.reason, code === 'bridge-timeout' ? code : 'bridge-verification-failed')
    assert.equal(report.registration, code === 'bridge-timeout' ? 'imported' : 'existing')
    assert.equal(report.manifest, ready(root).manifest)
    assert.match(report.next, /Do not import it again.*setup --manual/)
    assert.doesNotMatch(JSON.stringify(report), /private-launch-detail|Last Light|SampleKey/)
  }
  driver.launch = original
  assert.equal((await setup('--manual', ...keyed)).ready, true)
  assert.equal(state.imports.length, 1)
})

test('setup checks the idle entry again immediately before importing', async t => {
  const { driver, root, setup } = fixture(t)
  const state = installable(driver)
  const health = driver.health
  driver.health = async () => {
    writeFileSync(ready(root).code, 'changed')
    return health()
  }
  await assert.rejects(setup(), /bridge-not-idle/)
  assert.equal(state.imports.length, 0)
  assert.equal(driver.launches, 0)
})

test('a wrong tab in the plugin stops the wizard with a recovery step and leaves the bridge idle', async t => {
  const { setup, driver, root } = fixture(t)
  const result = await setup('--title', 'Wrong file')
  assert.equal(result.ready, false)
  assert.equal(result.reason, 'plugin-context-mismatch')
  assert.match(result.next, /title/)
  assert.equal(driver.launches, 1)
  assert.deepEqual(driver.endpoints, ['/claim'])
  ready(root)
})

test('without a target the CLI never prompts or opens a plugin', async t => {
  const { driver, runJob } = fixture(t)
  for (const [interactive, args] of [[true,['--json']], [false,[]], [true,[]]]) {
    const output = []
    const result = await guide(parse(['setup', ...args]), runJob, {
      interactive, write: line => output.push(line), question: async () => {
        assert(interactive && !args.length)
        return ''
      }
    })
    assert(!result.ready)
    if (args.length) assert.equal(JSON.parse(output.join('')).reason, 'target-required')
  }
  assert.equal(driver.launches, 0)
})
