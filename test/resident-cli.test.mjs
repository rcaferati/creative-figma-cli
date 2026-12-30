import assert from 'node:assert/strict'
import { execFile, fork, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { paths, ready } from '../src/local.mjs'
import { residentCommand } from '../src/resident.mjs'
import { setup } from './support/drawing.mjs'

const key = 'SyntheticEditor23'
const run = promisify(execFile)
const id = randomUUID()
// Every fresh CLI on Windows also starts its own permission helper.
// Bound the fixture process separately from the bridge's protocol timers.
const cliTimeout = process.platform === 'win32' ? 30000 : 10000

test('resident commands reject missing IDs, positional values and extra authority before connecting', async () => {
  for (const args of [
    [], ['review'], ['status', '--resident', id], ['status', 'unused'], ['status', '--'],
    ['start'], ['start', '--from', 'bad'], ['start', '--from', id, '--background-key', 'a-b'],
    ['start', '--from', id, '--from', id], ['start', '--from', id, '--pair-code', '01234567'],
    ['start', '--from', id, '--resident', id], ['attach', '--resident', id], ['attach', '--from', id],
    ['hold'], ['hold', '--resident', 'bad'], ['hold', '--resident', id, '--minutes', '1000'],
    ['release'], ['release', '--resident', id, '--from', id],
    ['attach', '--resident', id, '--from', id, '--apply', id], ['stop'], ['stop', '--resident', 'bad'],
    ['stop', '--resident', id, '--from', id], ['stop', '--resident', id, '--yes']
  ]) await assert.rejects(residentCommand(args))
})

// Run the real CLI, detached worker, control sockets and plugin in a disposable
// installation. Only the Desktop boundary and HTTP port are test-specific.
async function install(t) {
  const d = await setup(t)
  const { operation: from, pageId, page } = await d.execute()
  const { root } = d
  const cwd = join(root, 'package')
  for (const path of ['package.json', 'bin', 'src', 'bridge']) {
    cpSync(new URL('../' + path, import.meta.url), join(cwd, path), { recursive: true })
  }
  const receiver = join(cwd, 'src', 'receiver.mjs')
  const source = readFileSync(receiver, 'utf8')
  assert.match(source, /number = port/)
  writeFileSync(receiver, source.replace('number = port', 'number = 0'))
  const notification = join(root, 'notification')
  const loss = join(root, 'loss')
  const events = join(root, 'events')
  const driver = new URL('./support/driver.mjs', import.meta.url).href
  mkdirSync(join(cwd, 'desktop'))
  const mock = async function launch(options) {
    if (process.argv.length !== 2 || options.command !== 'Pair') throw Error('invalid-launch')
    const record = event => appendFileSync(events, event + '\n', { mode: 0o600 })
    record('launch')
    const draft = { type: 'PAGE', id: pageId, name: page, getPluginData: () => from }
    let silent = false
    const state = simulate(root, {
      check(editor) {
        if (editor.checks === 1) writeFileSync(notification, editor.code, { mode: 0o600 })
      },
      fetch(url) {
        if (url.endsWith('/authorize')) record('authorization')
        if (url.endsWith('/pulse') && existsSync(loss)) {
          const mode = readFileSync(loss, 'utf8')
          if (mode === 'removed') {
            draft.removed = true
            record('removed')
          }
          if (mode === 'silent') silent = true
        }
        // The challenge reply can still arrive. The plugin disappears before
        // sending the required fresh poll, with no cancellation or final reply.
        if (silent && url.endsWith('/next')) {
          record('silent')
          return new Promise(() => {})
        }
      }
    })
    state.document.fileKey = key
    state.document.root.children.push(draft)
    const desktop = await state.launch(options)
    if (!options.backgroundKey) return desktop
    if (options.backgroundKey !== key) throw Error('invalid-target')
    return { ...desktop, readPairingCode: () => state.code }
  }
  writeFileSync(join(cwd, 'desktop', 'mac.mjs'), [
    'import { simulate } from ' + JSON.stringify(driver),
    "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'",
    'const { root, notification, loss, events, pageId, page, from, key } = ' +
      JSON.stringify({ root, notification, loss, events, pageId, page, from, key }),
    'export ' + mock.toString()
  ].join('\n'))
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: root, CREATIVE_FIGMA_HOME: root }
  if (process.platform === 'win32') {
    Object.assign(env, { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root, USERPROFILE: root })
  }
  const options = { cwd, env, timeout: cliTimeout, windowsHide: true }
  const cli = join(cwd, 'bin', 'creative-figma')
  const worker = join(cwd, 'src', 'resident-worker.mjs')
  const command = async (...args) => {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], options)
    assert.equal(stderr, '')
    assert.ok(!stdout.includes(key))
    if (existsSync(notification)) assert.ok(!stdout.includes(JSON.stringify(readFileSync(notification, 'utf8'))))
    return JSON.parse(stdout)
  }
  const resident = (...args) => command('resident', ...args)
  const status = () => resident('status')
  const attach = owner => resident('attach', '--resident', owner, '--from', from)
  const stop = owner => resident('stop', '--resident', owner)
  const clean = () => {
    assert.ok(ready(root))
    for (const ext of ['', '.a', '.r']) assert.equal(existsSync(paths(root).socket + ext), false)
  }
  const abandoned = () => {
    assert.throws(() => ready(root), /bridge-not-idle/)
    for (const ext of ['.a', '.r']) assert.equal(existsSync(paths(root).socket + ext), true)
  }
  const trace = () => readFileSync(events, 'utf8').trim().split('\n')
  return { cli, worker, env, cwd, from, resident, status, attach, stop, command, clean, abandoned, notification, loss, trace }
}

const refusal = code => error => error.code === 1 && !error.stdout && JSON.parse(error.stderr).error === code

test('start exits after the owner is ready, separate processes attach and detach without authority', async t => {
  const d = await install(t)
  await assert.rejects(d.status(), refusal('resident-unavailable'))
  await assert.rejects(d.attach(id), refusal('resident-unavailable'))
  await assert.rejects(d.stop(id), refusal('resident-unavailable'))
  assert.equal(existsSync(d.notification), false)
  const info = await d.resident('start', '--from', d.from, '--background-key', key)
  const owner = info.resident
  try {
    assert.equal(info.from, d.from)
    assert.equal(info.backgroundPaired, true)
    assert.equal(info.session, undefined)
    assert.equal(info.writeAuthority, false)
    assert.equal((await d.status()).resident, owner)
    await assert.rejects(d.resident('hold', '--resident', id), refusal('resident-mismatch'))
    await assert.rejects(d.resident('hold', '--resident', owner), refusal('resident-hold-unsupported'))
    await assert.rejects(d.resident('release', '--resident', owner), refusal('resident-hold-unsupported'))
    await assert.rejects(d.attach(id), refusal('resident-mismatch'))
    const attached = await d.attach(owner)
    try {
      assert.ok(attached.session)
      assert.equal(attached.writeAuthority, false)
      assert.equal((await d.status()).attached, true)
      await assert.rejects(d.attach(owner), refusal('resident-attached'))
      await assert.rejects(d.stop(owner), refusal('resident-attached'))
    } finally {
      await d.command('end-author', '--session', attached.session)
    }
    assert.equal((await d.status()).attached, false)
  } finally {
    await d.stop(owner)
  }
  d.clean()
  await assert.rejects(d.status(), refusal('resident-unavailable'))
})

async function prompt(d) {
  const child = spawn(process.execPath, [d.cli, 'resident', 'start', '--from', d.from],
    { env: d.env, cwd: d.cwd, timeout: cliTimeout, windowsHide: true })
  const closed = once(child, 'close')
  const firstLine = Promise.withResolvers()
  let output = '', errors = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => {
    errors += chunk
    if (errors.includes('\n')) firstLine.resolve()
  })
  // Pipe reads can split the diagnostic. Surface an early exit instead of
  // waiting indefinitely for a line that the worker will never send.
  await Promise.race([firstLine.promise, closed])
  assert.ok(errors.endsWith('\n'), 'missing complete pairing prompt')
  assert.deepEqual(JSON.parse(errors), { pairingRequired: 'author', expiresInMs: 60000 })
  return { child, closed, output: () => output, errors: () => errors }
}

test('the launching process relays one private author prompt and releases stdin', async t => {
  const d = await install(t)
  const p = await prompt(d)
  const code = readFileSync(d.notification, 'utf8')
  p.child.stdin.write(code + '\r\n')
  assert.deepEqual(await p.closed, [0, null])
  const info = JSON.parse(p.output())
  try {
    assert.equal(info.backgroundPaired, undefined)
    assert.equal((await d.status()).resident, info.resident)
    assert.equal(p.errors().trim().split('\n').length, 1)
    assert.ok(!p.output().includes(JSON.stringify(code)))
  } finally {
    await d.stop(info.resident)
  }
  d.clean()
})

test('a refused challenge produces one error and no resident or leaked code', async t => {
  const d = await install(t)
  const p = await prompt(d)
  const code = readFileSync(d.notification, 'utf8')
  const wrong = code === '00000000' ? '11111111' : '00000000'
  p.child.stdin.end(wrong + '\n')
  assert.deepEqual(await p.closed, [1, null])
  assert.equal(p.output(), '')
  const lines = p.errors().trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[1]).error, 'pairing-failed')
  assert.ok(!p.errors().includes(code) && !p.errors().includes(wrong))
  d.clean()
})

test('losing the launching process during a prompt retires the worker and resets the bridge', async t => {
  const d = await install(t)
  const p = await prompt(d)
  p.child.kill('SIGKILL')
  await p.closed
  for (let i = 0; i < 100; i++) {
    try { d.clean(); break } catch { await delay(25) }
  }
  d.clean()
  await assert.rejects(d.status(), refusal('resident-unavailable'))
})

async function launchWorker(d, timeout = cliTimeout) {
  const child = fork(d.worker, [], { cwd: d.cwd, env: d.env, execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout, windowsHide: true })
  const exit = once(child, 'exit')
  const message = once(child, 'message')
  child.send({ action: 'start', from: d.from, backgroundKey: key })
  const [reply] = await Promise.race([message, exit])
  assert.ok(reply?.ready?.resident, 'worker failed before reporting readiness')
  return { child, exit, owner: reply.ready.resident }
}

// Keep a child handle so cleanup and exit are independently observable, even
// after the worker disconnects from the launching CLI.
async function withOwner(d, run, signal) {
  const { child, exit, owner } = await launchWorker(d, process.platform === 'win32' ? 90000 : 20000)
  try {
    const started = once(child, 'message')
    child.send({ accept: owner })
    const [reply] = await Promise.race([started, exit])
    assert.deepEqual(reply, { started: owner })
    await run(owner)
    if (signal) assert(child.kill(signal))
    // Do not confuse the fixture's safety timeout with a clean exit.
    const closed = await Promise.race([exit, delay(3000, null, { ref: false })])
    if (signal === 'SIGKILL' || (signal && process.platform === 'win32')) {
      assert.deepEqual(closed, [null, signal])
      d.abandoned()
    } else {
      assert.deepEqual(closed, [0, null])
      d.clean()
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exit
  }
}

for (const [mode, error, name] of [
  ['removed', 'context-changed', 'the target draft disappears'],
  ['silent', 'bridge-timeout', 'the plugin disappears after the pulse']
]) {
  test('resident lifecycle closes the worker when ' + name, async t => {
    const d = await install(t)
    const journal = await d.command('status')
    await withOwner(d, async owner => {
      const { session } = await d.attach(owner)
      await d.command('end-author', '--session', session)
      writeFileSync(d.loss, mode, { flag: 'wx', mode: 0o600 })
      await assert.rejects(d.attach(owner), refusal(error))
    })
    await assert.rejects(d.status(), err => {
      assert(refusal('resident-unavailable')(err))
      assert.match(JSON.parse(err.stderr).next, /never replay/i)
      return true
    })
    assert.deepEqual(d.trace(), ['launch', mode])
    assert.deepEqual(await d.command('status'), journal)
  })
}

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test('resident lifecycle isolates an explicit replacement after attached worker ' + signal, async t => {
    const d = await install(t)
    const journal = await d.command('status')
    let old
    await withOwner(d, async owner => {
      old = await d.attach(owner)
      assert.equal(old.writeAuthority, false)
    }, signal)
    await assert.rejects(d.status(), refusal('resident-unavailable'))
    await assert.rejects(d.attach(old.resident), refusal('resident-unavailable'))
    await assert.rejects(d.command('session-status', '--session', old.session), refusal('session-unavailable'))
    await assert.rejects(d.command('review', '--operation', d.from, '--session', old.session),
      refusal('author-session-unavailable'))
    assert.deepEqual(await d.command('status'), journal)
    if (signal === 'SIGKILL' || process.platform === 'win32') {
      // The exact fixture worker has exited. Setup preserves the abandoned
      // entry, and only an explicit init should reset it before pairing.
      await assert.rejects(d.command('setup', '--json'), err => {
        assert(refusal('bridge-not-idle')(err))
        assert.match(JSON.parse(err.stderr).next, /confirmed worker crash/)
        return true
      })
      d.abandoned()
      assert.equal((await d.command('init')).initialized, true)
    }
    assert.deepEqual(d.trace(), ['launch'])
    await withOwner(d, async owner => {
      assert.notEqual(owner, old.resident)
      await assert.rejects(d.attach(old.resident), refusal('resident-mismatch'))
      await assert.rejects(d.stop(old.resident), refusal('resident-mismatch'))
      const fresh = await d.attach(owner)
      assert.notEqual(fresh.session, old.session)
      assert.equal(fresh.writeAuthority, false)
      await assert.rejects(d.command('end-author', '--session', old.session), err => {
        assert(refusal('author-session-mismatch')(err))
        assert.match(JSON.parse(err.stderr).next, /creative-figma resident status/)
        return true
      })
      assert.equal((await d.status()).attached, true)
      await d.command('end-author', '--session', fresh.session)
      assert.deepEqual(await d.stop(owner), { resident: owner, stopped: true })
    })
    assert.deepEqual(d.trace(), ['launch', 'launch'])
    assert.deepEqual(await d.command('status'), journal)
  })
}

test('a paired worker without an acknowledged handoff closes its sockets on IPC loss', async t => {
  const d = await install(t)
  const { child, exit } = await launchWorker(d)
  child.disconnect()
  assert.deepEqual(await exit, [0, null])
  d.clean()
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  test('a detached worker shuts down cleanly on ' + signal, {
    skip: process.platform === 'win32' && 'child.kill forcibly terminates a Windows process (covered above)'
  }, async t => {
    const d = await install(t)
    const { child, owner, exit } = await launchWorker(d)
    const started = once(child, 'message')
    child.send({ accept: owner })
    try {
      const [reply] = await Promise.race([started, exit])
      assert.deepEqual(reply, { started: owner })
      assert.equal((await d.status()).resident, owner)
    } finally {
      child.kill(signal)
    }
    assert.deepEqual(await exit, [0, null])
    d.clean()
  })
}
