import { test } from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const windows = process.platform === 'win32'

test('packed executable, detached worker and follow-up processes work outside the source tree', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf package-')))
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const home = join(root, 'private')
  const env = { ...process.env, CREATIVE_FIGMA_HOME: home, npm_config_cache: join(root, 'npm'),
    CREATIVE_FIGMA_CHROME: join(root, 'absent browser', 'chrome.exe') }
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  // npm on Windows is a .cmd wrapper. Use the running npm's JS entry point
  // so that archive paths never need a shell or its quoting conventions.
  const npmCli = process.env.npm_execpath || (windows &&
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'))
  const npm = (dir, ...args) => execFileSync(npmCli ? process.execPath : 'npm',
    [...(npmCli ? [npmCli] : []), ...args, '--offline', '--ignore-scripts'], {
      cwd: dir, env, encoding: 'utf8', timeout: 40000, windowsHide: true
    })
  const [pack] = JSON.parse(npm(cwd, 'pack', '--json', '--pack-destination', root))
  assert.equal(pack.name, 'creative-figma')
  assert.ok(pack.files.some(entry => entry.path === 'LICENSE'))
  const engines = ['@jitl/quickjs-ffi-types','@jitl/quickjs-wasmfile-release-sync','cape-render','pngjs','quickjs-emscripten-core']
  assert.deepEqual(pack.bundled.sort(), engines)
  for (const entry of pack.files) {
    if (entry.path.startsWith('node_modules/')) {
      assert.ok(engines.some(name => entry.path.startsWith('node_modules/' + name + '/')))
      assert.doesNotMatch(entry.path, /\.node$|\/node_modules\//)
      continue
    }
    assert.match(entry.path, /^(README\.md$|CHANGELOG\.md$|PRIVACY\.md$|AGENTS\.md$|LICENSE$|package\.json$|(bin|src|desktop|bridge|docs|examples|skills)\/)/)
    assert.doesNotMatch(entry.path, /(\.sock|\.tgz|\.env|receipt\.json|manifest\.json|code\.js)$/)
    assert.doesNotMatch(entry.path, /(?:^|\/)(?:\.|(?:chrome-profile|profile|rehearsal|grants?|sessions?|operations|reads|private)\/)/i)
    assert.doesNotMatch(entry.path, /(?:^|\/)(?:browser|target|issued|started|plan)\.json$|\.(?:pem|key)$/i)
  }
  const archive = join(root, pack.filename)
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex')
  npm(root, 'install', '--no-audit', '--no-fund', '--prefix', root, archive)
  const shim = join(root, 'node_modules', '.bin', windows ? 'creative-figma.cmd' : 'creative-figma')
  const installed = join(root, 'node_modules', 'creative-figma')
  const readPackage = base => JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'))
  const renderer = join(installed, 'node_modules', 'cape-render')
  assert.equal(readPackage(renderer).version, readPackage(installed).dependencies['cape-render'])
  for (const dir of [installed, renderer]) {
    assert.equal(readPackage(dir).license, 'MIT')
    assert.ok(existsSync(join(dir, 'LICENSE')))
  }
  assert.ok(existsSync(shim) && shim.includes(' '))
  // Exercise the actual npm shim on Windows with a fixed command line.
  // Keep dynamic args out of cmd.exe.
  const cli = windows ? process.execPath : shim
  const argv = windows ? [join(installed, 'bin', 'creative-figma')] : []
  const viaCmd = (dir, command, executable = shim) => execFileSync(join(process.env.SystemRoot, 'System32', 'cmd.exe'),
    ['/d', '/s', '/v:off', '/c', '""%CF_TEST_SHIM%" ' + command + '"'], {
      cwd: dir, env: { ...env, CF_TEST_SHIM: executable, CREATIVE_FIGMA_HOME: join(dir, 'private') },
      windowsVerbatimArguments: true, windowsHide: true, encoding: 'utf8', timeout: 45000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  const invoke = (dir, ...args) => execFileSync(cli, [...argv, ...args], {
    cwd: dir, env: { ...env, CREATIVE_FIGMA_HOME: join(dir, 'private') },
    encoding: 'utf8', timeout: windows ? 45000 : 15000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  })
  const command = (...args) => invoke(root, ...args)
  const run = (...args) => JSON.parse(command(...args))
  assert.equal(command('--version').trim(), pack.version)
  assert.equal(command('-v').trim(), pack.version)
  // Exercise the global installation in the README without touching the user's prefix.
  const prefix = join(root, 'global install')
  npm(root, 'install', '--global', '--no-audit', '--no-fund', '--prefix', prefix, archive)
  const globalShim = windows ? join(prefix, 'creative-figma.cmd') : join(prefix, 'bin', 'creative-figma')
  const globalCommand = arg => windows ? viaCmd(root, arg, globalShim) :
    execFileSync(globalShim, [arg], { cwd: root, env, encoding: 'utf8', timeout: 15000 })
  assert.equal(globalCommand('--version').trim(), pack.version)
  const globalGuide = JSON.parse(globalCommand('guide'))
  const globalPackage = join(prefix, ...(windows ? [] : ['lib']), 'node_modules', 'creative-figma')
  assert.equal(globalGuide.example.path, join(realpathSync(globalPackage), 'examples', 'last-light', 'posters.mjs'))
  assert.equal(JSON.parse(globalCommand('skill')).status, 'packaged')
  assert.equal(JSON.parse(globalCommand('status')).total, 0)
  assert.equal(run('auth', 'status').mode, 'autonomous')
  assert.equal(existsSync(home), false)
  const help = command('--help')
  assert.match(help, /Creative Figma CLI/)
  assert.match(help, /creative-figma setup.*--manual/)
  assert.match(help, /creative-figma setup --browser.*--file-key/)
  assert.match(help, /browser status.*browser stop/)
  assert.match(help, /automatically imports.*--json.*take focus/)
  assert.match(help, /resident attach --resident UUID --from UUID/)
  assert.ok(existsSync(join(installed, 'src', 'resident-worker.mjs')))
  assert.throws(() => run('resident','status'), error => {
    const {error: code, next} = JSON.parse(error.stderr)
    return code === 'resident-unavailable' && next.includes('Never replay')
  })
  assert.match(help, /pair --title NAME \[--persistent\]/)
  assert.match(help, /end-reads \[--session UUID\]/)
  const engine = await import(new URL('./src/recipe-runtime.mjs', (await import('node:url')).pathToFileURL(join(installed, 'package.json'))))
  const runtime = await engine.createRuntime('async function draw(api){ return [api.createFrame()] }')
  try {
    assert.deepEqual(await runtime.turn(null), {ops:[['make',1,'createFrame',[]]]})
    assert.deepEqual(await runtime.turn({}), {frames:[1]})
  } finally { runtime.close() }
  const guide = run('guide')
  if (windows) assert.deepEqual(JSON.parse(viaCmd(root, 'guide')), guide)
  assert.equal(guide.example.path, join(realpathSync(installed), 'examples', 'last-light', 'posters.mjs'))
  if (windows) {
    assert.equal(guide.steps[0].command, 'creative-figma.cmd setup --browser')
    assert.match(guide.steps[0].bind, /--file-key KEY/)
  } else assert.match(guide.steps[0].effect, /bring Figma forward.*setup --manual/)
  // A CRLF checkout would change the recipe digest and the executable shebang.
  for (const file of ['bin/creative-figma', 'examples/last-light/posters.mjs', 'examples/derive/stack.mjs']) {
    const bytes = readFileSync(join(installed, file))
    assert.deepEqual(bytes, readFileSync(join(cwd, file)))
    assert.equal(bytes.includes('\r\n'), false, file)
  }
  assert.ok(existsSync(join(installed, 'AGENTS.md')))
  assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).license, 'MIT')
  const license = readFileSync(join(installed, 'LICENSE'), 'utf8')
  assert.match(license, /^MIT License\n/)
  assert.equal(license, readFileSync(join(cwd, 'LICENSE'), 'utf8'))
  const skill = run('skill')
  assert.equal(skill.status, 'packaged')
  const copied = run('skill', 'install', '--dir', realpathSync(root))
  assert.equal(copied.status, 'installed')
  assert.deepEqual(readFileSync(copied.path), readFileSync(skill.path))
  assert.equal(run('skill', 'install', '--dir', realpathSync(root)).status, 'unchanged')
  assert.equal(existsSync(home), false)
  assert.ok(existsSync(join(installed, 'desktop', 'background.swift')))
  // Use an explicitly missing executable. Neither command may start Chrome,
  // create a profile, select Desktop, or emit the requested document.
  const browser = mkdtempSync(join(tmpdir(), 'cf browser-'))
  t.after(() => rmSync(browser, { recursive: true, force: true, maxRetries: 5 }))
  const browserHome = join(browser, 'private')
  const setupBrowser = () => windows
    ? viaCmd(browser, 'setup --browser --title "Private file" --file-key PrivateKey --json')
    : invoke(browser, 'setup', '--browser', '--title', 'Private file', '--file-key', 'PrivateKey', '--json')
  assert.throws(setupBrowser, error => {
    const report = JSON.parse(error.stderr)
    assert.equal(error.status, 1)
    assert.equal(error.stdout, '')
    assert.doesNotMatch(error.stderr, /Private file|PrivateKey|absent browser/)
    if (['darwin', 'win32'].includes(process.platform)) {
      assert.equal(report.error, 'browser-missing')
      assert.match(report.next, /Chrome/)
    } else assert.equal(report.error, 'unsupported-browser-platform')
    return true
  })
  for (const action of ['status', 'stop']) {
    assert.throws(() => invoke(browser, 'browser', action), error =>
      error.status === 1 && JSON.parse(error.stderr).error === 'browser-setup-required')
  }
  assert.equal(existsSync(browserHome), false)
  // Replace just the browser boundary in this disposable installation. Run
  // the installed worker, private channel and shutdown against a login tab.
  writeFileSync(join(installed, 'src', 'browser-pipe.mjs'), `
import { EventEmitter } from 'node:events'
export function executable() {}
export function shutdownGrace() { return { noteWrite() {}, async drain() {} } }
export function launchChrome() {
  return {
    events: new EventEmitter(),
    async send(method) {
      if (method === 'Browser.getVersion') return { product: 'Chrome/100.0.0.0' }
      if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', url: 'https://www.figma.com/login' }] }
      throw Error('unexpected-browser-call')
    },
    async close() {}
  }
}
`)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      for (const check of [setupBrowser, () => invoke(browser, 'browser', 'status')]) {
        assert.throws(check, error => {
          assert.equal(error.status, 2, error.stderr)
          const report = JSON.parse(error.stdout)
          assert.equal(report.error, 'browser-sign-in-required')
          assert.equal(report.backend, 'browser')
          assert.equal(report.connected, true)
          for (const field of ['bound', 'signedIn', 'ready', 'writeAuthority']) assert.equal(report[field], false)
          assert.doesNotMatch(error.stdout, /Private file|PrivateKey/)
          return true
        })
      }
      assert.ok(existsSync(join(browserHome, 'browser.json')))
      assert.ok(!existsSync(join(browserHome, 'bridge')))
    } finally {
      assert.deepEqual(JSON.parse(windows ? viaCmd(browser, 'browser stop') : invoke(browser, 'browser', 'stop')),
        { backend: 'browser', stopped: true })
    }
    assert.throws(() => invoke(browser, 'browser', 'status'), error =>
      error.status === 2 && JSON.parse(error.stdout).error === 'browser-owner-stopped')
  }
  // Replace the desktop boundary inside this disposable installation.
  // Production never selects a mock through a flag, a config or an environment variable.
  // Give all fixture processes one shared test port. Keep testing exclusive
  // ownership without contending with a resident in the user's real home.
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  const local = join(installed, 'src', 'local.mjs')
  const source = readFileSync(local, 'utf8')
  assert.match(source, /^export const port = 47859$/m)
  writeFileSync(local, source.replace(/^export const port = 47859$/m, 'export const port = ' + port))
  const fake = readFileSync(new URL('support/driver.mjs', import.meta.url), 'utf8')
  writeFileSync(join(installed, 'desktop', 'mac.mjs'),
    fake.replace('../../examples/last-light/', '../examples/last-light/')
      .replace('export function launch(options) {', `export function launch(options) {
        if (options.title === 'BusyFixture') throw Error('figma-foreground')`)
      .replace('const figma = state.document', `const figma = state.document
        for (const page of figma.root.children) {
          const label = page.children[0].children[0]
          Object.assign(label, { width: 120, height: 40, hasMissingFont: false })
        }
        if (process.env.FIXTURE_BLANK === 'yes') {
          figma.root.children.splice(1)
          figma.currentPage.children.length = figma.currentPage.selection.length = 0
        }`)
      .replace('closed: end.promise', 'readPairingCode:async () => state.code, closed: end.promise')
      .replace('return { cancel()', 'if (process.env.FIXTURE_NOTICE) writeFileSync(process.env.FIXTURE_NOTICE, state.code, {mode:0o600,flag:"wx"}); return { cancel()') + `
import { existsSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
const registration = join(process.cwd(), 'mock-registration.json')
export async function setupTitle() { return 'Last Light' }
export async function importBridge({ manifest, title }) {
  const idle = readFileSync(join(dirname(manifest), 'code.js'), 'utf8')
  const blocked = join(process.cwd(), 'mock-unsupported-picker')
  if (existsSync(blocked)) {
    writeFileSync(blocked, manifest, { flag: 'a' })
    throw Error('import-picker-unsupported')
  }
  writeFileSync(registration, JSON.stringify({ manifest, title, idle }), { flag: 'wx' })
  return { imported: true }
}
export async function pairingDelay() {}
export async function health(target) {
  if (target?.title === 'BusyFixture') return { ready:false, reason:'figma-foreground' }
  const registered = existsSync(registration)
  return { ready: registered && !!target, inactive: true, registered, accessibility: true,
    registrationState: registered ? 'ready' : 'missing',
    selected: !!target, menuAvailable: !!target, cache: 'hit', documentKey: 'unavailable',
    reason: !registered ? 'bridge-registration-required' : target ? undefined : 'target-required' }
}
`)
  // A separate clean home exercises the manual path through the installed CLI.
  const manual = mkdtempSync(join(tmpdir(), 'cf manual-'))
  t.after(() => rmSync(manual, { recursive: true, force: true, maxRetries: 5 }))
  const blocked = join(manual, 'mock-unsupported-picker')
  const manualManifest = join(manual, 'private', 'bridge', 'manifest.json')
  const manualCode = join(manual, 'private', 'bridge', 'code.js')
  writeFileSync(blocked, '')
  assert.throws(() => invoke(manual, 'setup', '--json'), error => {
    assert.equal(error.status, 2, error.stderr)
    const pending = JSON.parse(error.stdout)
    assert.equal(pending.reason, 'import-picker-unsupported')
    assert.equal(pending.registration, 'attempted')
    assert.equal(pending.manifest, realpathSync(manualManifest))
    assert.match(pending.next, /creative-figma setup --manual.*Only if.*Import plugin from manifest/s)
    assert.doesNotMatch(error.stdout, /Last Light|--auto-import/)
    return !pending.ready && !pending.probe && pending.bridge === 'created'
  })
  const previous = readFileSync(manualCode, 'utf8')
  assert.match(previous, /figma\.closePlugin\(\)/)
  assert.throws(() => invoke(manual, 'setup', '--manual', '--json'), error =>
    error.status === 2 && JSON.parse(error.stdout).reason === 'bridge-registration-required')
  writeFileSync(join(manual, 'mock-registration.json'), JSON.stringify({ manifest: realpathSync(manualManifest) }), { flag: 'wx' })
  const recovered = JSON.parse(invoke(manual, 'setup', '--manual', '--json'))
  assert.equal(recovered.registration, 'existing')
  assert.equal(recovered.ready, true)
  assert.equal(recovered.probe.contentRead, false)
  assert.equal(readFileSync(blocked, 'utf8'), realpathSync(manualManifest))
  assert.equal(readFileSync(manualCode, 'utf8'), previous)
  const target = ['--title', 'Last Light', '--file-key', 'SampleKey']
  const inspect = ['read', '1:2', '--scope', 'text', ...target]
  assert.equal(existsSync(home), false)
  const manifest = join(home, 'bridge', 'manifest.json')
  const code = join(home, 'bridge', 'code.js')
  const registration = join(root, 'mock-registration.json')
  assert.throws(() => command('setup', ...target, '--manual', '--auto-import'), error => {
    assert.match(error.stderr, /conflicting-import-options.*--manual.*--auto-import/)
    assert.doesNotMatch(error.stderr, /Last Light|SampleKey/)
    return error.status === 1 && !error.stdout
  })
  assert.throws(() => command('setup', '--manual', '--manual', '--json'), error => {
    const { error: code, next } = JSON.parse(error.stderr)
    return error.status === 1 && code === 'duplicate-flag' && next.includes('only once') && !error.stdout
  })
  assert.equal(existsSync(home), false)
  assert.throws(() => command('setup', '--manual', '--json'), error => {
    const pending = JSON.parse(error.stdout)
    return error.status === 2 && pending.reason === 'bridge-registration-required' &&
      pending.ready === false && pending.manifest === realpathSync(manifest)
  })
  assert.equal(existsSync(registration), false)
  const idle = readFileSync(code, 'utf8')
  async function expectRetired() {
    // The shared launcher drains only after the last command and plugin exit.
    const until = Date.now()+5000
    while (readFileSync(code,'utf8') !== idle && Date.now() < until)
      await new Promise(resolve=>setTimeout(resolve,50))
    assert.ok(readFileSync(code,'utf8') === idle, 'Desktop entry did not return to idle')
  }
  assert.match(idle, /figma\.closePlugin\(\)/)
  const fresh = run('setup', '--json')
  assert.equal(fresh.ready, true)
  assert.equal(fresh.registration, 'imported')
  assert.equal(fresh.identityVerified, false)
  assert.equal(fresh.pairingRequired, true)
  assert.equal(fresh.probe.binding, 'unverified')
  assert.equal(fresh.probe.contentRead, false)
  assert.equal(readFileSync(code, 'utf8'), idle)
  assert.equal(JSON.parse(readFileSync(manifest)).name, 'Creative Figma Bridge')
  assert.deepEqual(JSON.parse(readFileSync(registration)),
    { manifest: realpathSync(manifest), title: 'Last Light', idle })
  const repeat = run('setup', '--json')
  assert.equal(repeat.registration, 'existing')
  assert.equal(repeat.ready, true)
  assert.equal(repeat.pairingRequired, true)
  assert.equal(readFileSync(code, 'utf8'), idle)
  const setup = run('setup', ...target, '--json')
  assert.equal(setup.ready, true)
  assert.equal(setup.identityVerified, true)
  assert.equal(setup.probe.binding, 'plugin-key')
  assert.equal(setup.probe.contentRead, false)
  const config = join(root, 'target.json')
  writeFileSync(config, JSON.stringify({ title: 'Last Light' }))
  const unkeyed = run('setup', '--config', config, '--json')
  assert.equal(unkeyed.ready, true)
  assert.equal(unkeyed.identityVerified, false)
  assert.equal(unkeyed.probe.binding, 'unverified')
  const guided = command('setup', '--title', 'Last Light')
  assert.match(guided, /Creative Figma/)
  assert.match(guided, /Read-only/)
  assert.deepEqual(readdirSync(home), ['bridge'])
  assert.equal(readFileSync(code, 'utf8'), idle)
  assert.equal(run('init').manifest, realpathSync(manifest))
  try {
    // The installed CLI must pass the worker outcome through as a deferral.
    // No menu, pairing code, launch retry or pending job for the operator.
    assert.throws(() => run('read', '--title', 'BusyFixture', '--file-key', 'SampleKey'), error => {
      const result = JSON.parse(error.stderr)
      assert.equal(result.error, 'pairing-deferred')
      assert.equal(result.routing.connection,'deferred')
      assert.equal(result.routing.queued,false)
      assert.equal(result.routing.dispatch,'unknown')
      assert.equal(result.status, 'deferred')
      assert.equal(result.userActionRequired, false)
      assert.equal(result.queued, false)
      assert.match(result.next, /never dispatched.*without a question/)
      assert.doesNotMatch(error.stderr, /BusyFixture|SampleKey/)
      return error.status === 1 && !error.stdout
    })
    await expectRetired()
    assert.throws(() => run('read', '--title', 'Copy', '--file-key', 'Copy123'), error =>
      JSON.parse(error.stderr).error === 'plugin-context-mismatch')
    const solo = run(...inspect, '--once')
    const first = run('read', ...target)
    assert.equal(first.reader, 'persistent')
    assert.equal(first.desktopReleased, true)
    const second = run(...inspect)
    assert.equal(first.session, second.session)
    assert.equal(second.reused, true)
    assert.deepEqual(second.data, solo.data)
    assert.equal(second.data.texts[0].characters, 'Last Light')
    assert.throws(() => run('init'), error => JSON.parse(error.stderr).error === 'bridge-busy')
    assert.throws(() => command('setup', ...target, '--json'), error =>
      error.status === 1 && JSON.parse(error.stderr).error === 'bridge-busy')
    const layers = run('read', '1:2', ...target)
    assert.equal(layers.session, first.session)
    assert.equal(run('focus', '--receipt', layers.id, '--name', 'Title').target.characters, 'Last Light')
    assert.deepEqual(run('end-reads'), { ended: true })
    assert.deepEqual(run('end-reads'), { ended: false })
    assert.throws(() => run('read', '--title', 'Last Light', '--session', first.session),
      error => JSON.parse(error.stderr).error === 'reader-session-unavailable')
    await expectRetired()
    const recipe = join(installed, 'examples', 'last-light', 'posters.mjs')
    const { plan } = run('explore', '--title', 'Last Light', '--index', first.id,
      '--reference', layers.id, '--recipe', recipe, '--page', 'New Review')
    const apply = ['explore', '--apply', plan.operation, '--recipe', recipe]
    const expected = run('status')
    assert.deepEqual(expected, { total: 1, counts: { prepared: 1 }, attention: [] })
    const history = run('history')
    assert.equal(history.operations[0].operation, plan.operation)
    assert.equal(run('inspect', '--operation', plan.operation).issued, false)
    assert.throws(() => run('reconcile', '--operation', plan.operation), error =>
      JSON.parse(error.stderr).error === 'operation-not-issued')
    for (const bad of [['status', '--apply', plan.operation], ['history', 'extra'],
      ['inspect', '--operation', '../' + plan.operation],
      ['inspect', '--operation', plan.operation, '--operation', plan.operation]]) {
      assert.throws(() => run(...bad))
    }
    assert.deepEqual(run('status'), expected)
    assert.throws(() => run(...apply), error =>
      JSON.parse(error.stderr).error === 'independent-approval-required')
    assert.throws(() => run(...apply, '--yes'))
    assert.match(command('--help'), /revise --verify/)
    assert.throws(() => run('revise', '--apply', plan.operation), error =>
      JSON.parse(error.stderr).error === 'independent-approval-required')
    assert.throws(() => run('revise', '--apply', plan.operation, '--yes'))
    assert.throws(() => run('revise', '--apply', plan.operation, '--verify', plan.operation), error =>
      JSON.parse(error.stderr).error === 'unexpected-options')
    assert.throws(() => run('revise', '--verify', plan.operation, '--verify', plan.operation), error =>
      JSON.parse(error.stderr).error === 'unexpected-options')
    assert.match(command('--help'), /reconcile --operation/)
    assert.throws(() => run('promote', '--apply', plan.operation), error =>
      JSON.parse(error.stderr).error === 'independent-approval-required')
    assert.throws(() => run('promote', '--apply', plan.operation, '--yes'))
    assert.throws(() => run('promote', '--apply', plan.operation, '--status', plan.operation), error =>
      JSON.parse(error.stderr).error === 'unexpected-options')
    assert.throws(() => run('promote', '--frame', '1:4', '--frame', '1:5', '--from', plan.operation))
    assert.throws(() => run('reconcile', '--operation', plan.operation, '--apply', plan.operation))
    assert.throws(() => run('reconcile', '--operation', '../' + plan.operation), error =>
      JSON.parse(error.stderr).error === 'invalid-operation')
    assert.ok(!existsSync(join(home, 'operations', plan.operation, 'started.json')))
    const proposal = run('context', '--operation', plan.operation)
    assert.equal(proposal.baseline, null)
    assert.deepEqual(proposal.frames, [])
    assert.equal(run('focus', '--operation', plan.operation).baseline, null)
    const index = run('read', ...target)
    const outline = run('read', '2:1', ...target, '--scope', 'children')
    assert.equal(outline.data.children[0].id, '2:2')
    const set = run('read', ...target, '--sources', '1:2,2:2')
    const match = run('focus', '--receipt', set.id, '--name', 'Title', '--limit', '1')
    assert.equal(match.ambiguous, true)
    assert.equal(match.pagination.total, 2)
    assert.equal(run('focus', '--receipt', set.id, '--node', '2:3').target.characters, 'First Frost')
    assert.deepEqual(run('end-reads'), { ended: true })
    const explicit = run('read', ...target)
    const native = run('read', ...target, '--sources', '1:3,2:3', '--native')
    assert.equal(native.request.native, true)
    assert.deepEqual(run('end-reads'), { ended: true })
    const derived = run('explore', '--title', 'Last Light', '--derive', '--index', explicit.id,
      '--reference', native.id, '--page', 'Derived', '--recipe', 'stack-sources')
    assert.equal(derived.plan.derive, true)
    assert.equal(run('inspect', '--operation', derived.plan.operation).issued, false)
    const multi = run('explore', '--title', 'Last Light', '--index', index.id, '--reference', set.id,
      '--recipe', recipe, '--page', 'Source comparison')
    assert.deepEqual(multi.plan.sources.map(s => s.target), ['1:2', '2:2'])
    assert.equal(run('inspect', '--operation', multi.plan.operation).issued, false)
    assert.throws(() => run('approve', '--operation', plan.operation, '--recipe', recipe), error =>
      JSON.parse(error.stderr).error === 'approval-terminal-required')
    const explore = ['explore', '--native-only', '--title', 'Last Light', '--page', 'Posters', '--recipe', 'last-light']
    assert.throws(() => run(...explore, '--blank', '--from-node', '1:2'), error =>
      JSON.parse(error.stderr).error === 'invalid-reference-mode' &&
      JSON.parse(error.stderr).next === 'creative-figma guide')
    // A detached worker cannot inherit the foreground CLI's stdin.
    // Only this disposable driver emits the notice into the private fixture.
    for (const mode of [['--blank'], ['--from-node', '1:2'], ['--sources', '1:3,2:3'], ['--sources', '1:3,2:3', '--derive']]) {
      const recipeArgs = mode.includes('--derive') ? [...explore.slice(0, -1), 'stack-sources'] : explore
      const notice = join(root, 'notice-' + mode[0] + (mode.includes('--derive') ? '-derive' : ''))
      const child = spawn(cli, [...argv, ...recipeArgs, ...mode], { cwd: root,
        env: { ...env, FIXTURE_BLANK:mode.includes('--blank') ? 'yes' : 'no', FIXTURE_NOTICE:notice },
        timeout: windows ? 45000 : 10000, windowsHide: true })
      const ended = once(child, 'close')
      let output = '', diagnostics = '', answered = false
      child.stdout.on('data', bytes => { output += bytes })
      child.stderr.on('data', bytes => {
        diagnostics += bytes
        if (!answered && diagnostics.includes('pairingRequired')) {
          answered = true
          child.stdin.end(readFileSync(notice, 'utf8') + '\n')
        }
      })
      assert.equal((await ended)[0], 0, diagnostics)
      assert.deepEqual(JSON.parse(diagnostics), { pairingRequired: 'author', expiresInMs: 60000 })
      const proposal = JSON.parse(output)
      assert.equal(proposal.plan.referenceId, mode[1]?.split(',')[0] ?? null)
      if (mode[0] === '--sources') assert.deepEqual(proposal.plan.sources.map(s => s.target), ['1:3', '2:3'])
      assert.equal(proposal.plan.derive === true, mode.includes('--derive'))
      assert.equal(proposal.plan.recipeHash, mode.includes('--derive') ? derived.plan.recipeHash : guide.example.sha256)
      assert.equal(proposal.nextActor, 'agent')
      assert.equal(proposal.authorization.mode, 'autonomous')
      const expectedCli = windows ? 'creative-figma.cmd' : 'creative-figma'
      assert.equal(proposal.next, expectedCli + ' apply --operation ' +
        proposal.plan.operation + ' --recipe ' + (mode.includes('--derive') ? 'stack-sources' : 'last-light'))
      assert.equal(run('inspect', '--operation', proposal.plan.operation).status, 'prepared')
      const owner = run('resident', 'status')
      assert.equal(owner.managed, true)
      assert.equal(owner.from, proposal.plan.operation)
      assert.equal(owner.writeAuthority, false)
      assert.equal(owner.attached, false)
      assert.equal(run('resident','stop','--resident',owner.resident).stopped, true)
      await expectRetired()
    }
    assert.equal(run('auth', 'revoke').mode, 'manual')
    assert.equal(run('auth', 'status').mode, 'manual')
    assert.throws(() => run('apply', '--operation', plan.operation, '--recipe', recipe), error =>
      JSON.parse(error.stderr).error === 'manual-approval-required')
    t.diagnostic(pack.files.length + ' files, ' + pack.size + ' packed bytes. Simulated browser and desktop.')
    t.diagnostic('SHA-256 ' + sha256 + ' on ' + process.platform + ' with Node ' + process.version)
  } finally {
    let owner
    try { owner = run('resident', 'status') } catch {}
    if (owner?.managed && !owner.attached) run('resident', 'stop', '--resident', owner.resident)
    run('end-reads')
  }
})
