// The only real browser runs headlessly with a disposable blank profile.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [role, arch, windowsRoot] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.equal(process.arch, arch)
assert.ok(['owner', 'visitor'].includes(role))
const stage = dirname(process.cwd())
assert.match(stage, /^[A-Z]:\\cf-ci-[a-f0-9]{10}$/i)
const scratch = join(stage, role)
// Start-Process -UseNewEnvironment may omit the interactive user's system paths.
assert.match(windowsRoot, /^[a-z]:\\Windows$/i)
const system = join(windowsRoot, 'System32')
Object.assign(process.env, {
  SystemRoot: windowsRoot, windir: windowsRoot, SystemDrive: windowsRoot.slice(0, 2),
  ComSpec: join(system, 'cmd.exe')
})
const tools = dirname(process.execPath)
const identity = execFileSync(join(system, 'whoami.exe'), [], { encoding: 'utf8' }).trim().toLowerCase()
assert.equal(identity.split('\\').at(-1), 'cf' + role[0] + stage.slice(-10))
const groups = execFileSync(join(system, 'whoami.exe'), ['/groups', '/fo', 'csv'], { encoding: 'utf8' })
assert.doesNotMatch(groups, /"S-1-5-32-544"/, 'The fixture must run outside Administrators')
console.log(role, process.platform, process.arch, process.version, 'standard user')

const temp = join(scratch, 'tmp')
mkdirSync(temp)
Object.assign(process.env, {
  TEMP: temp, TMP: temp, HOME: scratch, USERPROFILE: scratch,
  APPDATA: join(scratch, 'Roaming'), LOCALAPPDATA: join(scratch, 'Local'),
  PATH: [tools, system, join(system, 'WindowsPowerShell', 'v1.0'), process.env.SystemRoot].join(';'),
  CREATIVE_FIGMA_HOME: join(scratch, 'unused'), CREATIVE_FIGMA_CHROME: join(scratch, 'missing.exe'),
  npm_config_cache: join(scratch, 'npm-cache'), npm_config_offline: 'true',
  npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false'
})
const { privateAddress, privateDir } = await import('../../src/private-platform.mjs')
const { openSocket, reuse } = await import('../../src/socket.mjs')
const home = join(stage, 'owner', 'private workspace')
const socket = privateAddress(home, 'browser.sock')
const ready = join(stage, 'owner', 'ready')
const complete = join(stage, 'visitor', 'complete')
const mark = path => writeFileSync(path, 'ok', { flag: 'wx' })
async function waitFor(path) {
  const deadline = Date.now() + 60000
  while (!existsSync(path)) {
    assert.ok(Date.now() < deadline, 'Fixture did not signal readiness')
    await delay(200)
  }
}

if (role === 'visitor') {
  await waitFor(ready)
  const denied = e => ['EPERM', 'EACCES'].includes(e.code)
  assert.throws(() => readFileSync(socket), denied)
  await assert.rejects(reuse(socket, { action: 'visitor' }),
    e => denied(e) || e.message === 'unsafe-private-directory')
  mark(complete)
  console.log('Second account denied access to the private file and control channel.')
} else {
  privateDir(home, true)
  const seen = []
  const close = await openSocket(socket, job => ({ count: seen.push(job.action) }))
  try {
    assert.deepEqual(await reuse(socket, { action: 'first' }), { count: 1 })
    mark(ready)
    await waitFor(complete)
    assert.deepEqual(await reuse(socket, { action: 'last' }), { count: 2 })
    assert.deepEqual(seen, ['first', 'last'])
  } finally { close() }
  assert.equal(await reuse(socket, {}), null)
  console.log('Owner succeeded before and after the access refusal. Channel closed.')

  // Fail the job if Chrome discovery or transport fails. Still collect both suites.
  delete process.env.CREATIVE_FIGMA_CHROME
  try {
    const { smokeChrome } = await import('./chrome.mjs')
    await smokeChrome()
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    process.env.CREATIVE_FIGMA_CHROME = join(scratch, 'missing.exe')
  }

  // Exercise the ordinary npm.cmd entry point. No dependency install or registry.
  for (const command of ['npm.cmd test', 'npm.cmd run test:package']) {
    console.log(command)
    const result = spawnSync(join(system, 'cmd.exe'), ['/d', '/c', command], {
      stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: true
    })
    if (result.error) throw result.error
    if (result.status !== 0) process.exitCode = 1
  }
}
