import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, cpSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { reuse } from '../src/socket.mjs'
import { paths, digest } from '../src/local.mjs'
import { inspect } from '../src/journal.mjs'
import { setup } from './support/drawing.mjs'

const receipt = { operation: randomUUID(), action: 'revise', digest: digest('fixture'),
  verifiedAt: new Date().toISOString(), desktopReleased: true, writeAuthority: false }
const grant = { operation: receipt.operation, approve: receipt.digest }
const bytes = JSON.stringify(grant)
const windows = process.platform === 'win32'

// For the queued-input case the parent writes fd 3 before releasing stdin.
// Do not yield between opening the channel and asking for the decision.
const program = `
import assert from 'node:assert/strict'
import fs, { readSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { approvalChannel } from '${new URL('../src/host-approval.mjs', import.meta.url)}'
const controller = new AbortController()
const cancel = () => controller.abort(new Error('operation-cancelled'))
process.once('SIGINT', cancel)
if (process.argv[1] === 'cancel') process.stdin.once('data', cancel)
// Model Node's Windows pipe stat on POSIX in this child only. Keep the
// underlying descriptor real, including the regular-file refusal.
if (process.argv[2] === 'challenge') {
  const stat = fs.fstatSync
  fs.fstatSync = fd => {
    const info = stat(fd)
    if (fd === 3 && (info.isSocket() || info.isFIFO())) {
      info.mode = 0o010000
      info.isSocket = info.isFIFO = () => false
    }
    return info
  }
  syncBuiltinESMExports()
  Object.defineProperty(process, 'platform', { value: 'win32' })
}
const receipt = ${JSON.stringify(receipt)}
if (process.argv[1] === 'queued') readSync(0, Buffer.alloc(1))
try {
  const channel = approvalChannel()
  try {
    const result = await channel.ask(receipt, controller.signal)
    await assert.rejects(channel.ask(receipt, controller.signal), /independent-approval-required/)
    process.stdout.write(JSON.stringify(result))
  } finally { channel.close() }
} catch (error) {
  console.error(JSON.stringify({ error: error.message }))
  process.exitCode = 1
}
`

async function run({ args, root, fd = 'pipe', preload, send, cancel, challenge = windows }) {
  const mode = preload ? 'queued' : cancel ? 'cancel' : 'ask'
  const child = spawn(process.execPath, args ?? ['--input-type=module', '-e', program, mode,
    challenge && !windows ? 'challenge' : 'native'], {
    stdio: ['pipe', 'pipe', 'pipe', fd, 'pipe'], timeout: windows ? 30000 : 8000, windowsHide: true, killSignal: 'SIGKILL',
    env: root ? { ...process.env, CREATIVE_FIGMA_HOME: root } : process.env
  })
  const closed = once(child, 'close')
  const events = []
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  const codes = createInterface({ input: child.stdio[4] })[Symbol.asyncIterator]()
  // Windows named pipes need an explicit close after the last bytes flush.
  if (fd === 'pipe' && windows) child.stdio[3].once('finish', () => child.stdio[3].destroy())
  // Windows may wait for the reader to drain the pipe before finishing
  // shutdown. Release the stdin gate once the bytes have been written.
  if (preload) child.stdio[3].write(preload, () => {
    child.stdin.end('1')
    child.stdio[3].end()
  })
  for await (const line of createInterface({ input: child.stderr })) {
    const event = JSON.parse(line)
    events.push(event)
    if (event.pairingRequired) {
      const code = root && event.pairingRequired === 'author'
        ? readFileSync(join(root,'mock-notice'),'utf8') : (await codes.next()).value
      child.stdin.write(code + '\n')
    }
    if (event.approvalRequired) {
      if (challenge) {
        assert.match(event.approvalRequired.challenge, /^[0-9a-f]{32}$/)
        const token = event.approvalRequired.challenge
        delete event.approvalRequired.challenge
        send?.(child.stdio[3], child, event.approvalRequired, token)
      } else send?.(child.stdio[3], child, event.approvalRequired)
    }
  }
  const [code, signal] = await closed
  assert.equal(signal, null)
  return { code, output, events }
}

test('only a fresh fd 3 response returns the exact grant, once, after EOF', async () => {
  const result = await run({ send(pipe, _child, _ready, challenge) {
    const body = JSON.stringify({ ...grant, challenge }).padEnd(511)
    pipe.write(body.slice(0, 10))
    pipe.end(body.slice(10))
  } })
  assert.deepEqual(result, { code: 0, output: bytes, events: [{ approvalRequired: receipt }] })
})

test('a regular file cannot provide a decision and a grant queued before readiness never authorizes', async () => {
  const fd = openSync(new URL(import.meta.url), 'r')
  try {
    for (const options of [{ fd }, { fd, challenge: true }, { preload: bytes }]) {
      const result = await run(options)
      const notices = windows && options.preload ? [{ approvalRequired: receipt }] : []
      assert.deepEqual(result, { code: 1, output: '', events: [...notices, { error: 'independent-approval-required' }] })
    }
  } finally { closeSync(fd) }
})

test('the Windows pipe challenge is single use and cannot be omitted, queued or carried to a new check', async () => {
  let previous
  const success = await run({ challenge: true, send(pipe, _child, _ready, challenge) {
    previous = challenge
    pipe.end(JSON.stringify({ ...grant, challenge }))
  } })
  assert.deepEqual(success, { code: 0, output: bytes, events: [{ approvalRequired: receipt }] })
  const stale = JSON.stringify({ ...grant, challenge: previous })
  for (const input of [{ preload: stale }, { send: pipe => pipe.end(stale) }, { send: pipe => pipe.end(bytes) }]) {
    assert.deepEqual(await run({ ...input, challenge: true }), { code: 1, output: '',
      events: [{ approvalRequired: receipt }, { error: 'independent-approval-required' }] })
  }
})

test('a cancelled question releases an open fd 3 without waiting for EOF', async () => {
  // On Windows child.kill('SIGINT') forcibly terminates the process.
  const result = await run({ cancel: windows, send: (_, child) =>
    windows ? child.stdin.end('cancel') : child.kill('SIGINT') })
  assert.deepEqual(result, { code: 1, output: '',
    events: [{ approvalRequired: receipt }, { error: 'operation-cancelled' }] })
})

test('empty, malformed, repeated, oversized and unrelated answers fail closed', async () => {
  for (const body of ['', '{', Buffer.from([0xff]), bytes + bytes, bytes.padEnd(512),
    JSON.stringify({ ...grant, approve: grant.approve.slice(-12) }),
    JSON.stringify({ ...grant, operation: randomUUID() }), JSON.stringify({ ...grant, extra: true })]) {
    const result = await run({ send: pipe => pipe.end(body) })
    assert.deepEqual(result, { code: 1, output: '',
      events: [{ approvalRequired: receipt }, { error: 'independent-approval-required' }] })
  }
})

test('explore --apply pairs once, waits for fd 3 and verifies with the same resident', async t => {
  const d = await setup(t)
  const installed = join(d.root, 'installed')
  for (const part of ['bin', 'src', 'bridge', 'examples', 'package.json', 'test/support']) {
    cpSync(new URL('../' + part, import.meta.url), join(installed, part), { recursive: true })
  }
  // Isolate the loopback port and desktop in this disposable installation.
  // The detached fixture uses a private notification file, independent of the approval pipe.
  const receiver = join(installed, 'src', 'receiver.mjs')
  writeFileSync(receiver, readFileSync(receiver, 'utf8').replace('number = port', 'number = 0'))
  mkdirSync(join(installed, 'desktop'))
  writeFileSync(join(installed, 'desktop', 'mac.mjs'), `
    import { writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { simulate } from '../test/support/driver.mjs'
    import { editor } from '../test/support/drawing.mjs'
    const driver = simulate(process.env.CREATIVE_FIGMA_HOME, {
      fetch(url, _, state) {
        if (url.endsWith('/bind')) writeFileSync(join(process.env.CREATIVE_FIGMA_HOME, 'mock-notice'), state.code, { mode:0o600, flag:'wx' })
      }
    })
    driver.document.fileKey = undefined
    editor(driver.document)
    export const launch = driver.launch
  `)
  const operation = d.grant.operation
  const args = [join(installed, 'bin', 'creative-figma'), 'explore', '--apply', operation, '--recipe', d.input.recipe]
  const { code, events, output } = await run({ args, root: d.root, send(pipe, _, ready, challenge) {
    assert.deepEqual(ready, { operation, action: 'explore', digest: d.grant.approve,
      verifiedAt: new Date(ready.verifiedAt).toISOString(), desktopReleased: true, writeAuthority: false })
    assert.equal(inspect(d.root, operation).status, 'prepared')
    pipe.end(JSON.stringify({ ...d.grant, challenge }))
  } })
  assert.equal(code, 0, JSON.stringify(events))
  const address = paths(d.root).socket + '.r'
  const info = await reuse(address, {action:'status'})
  assert.equal(info.from, operation)
  assert.equal(info.attached, false)
  await reuse(address, {action:'stop', resident:info.resident})
  assert.deepEqual(events.map(e => e.pairingRequired ?? 'approval'), ['author', 'approval'])
  assert.equal(JSON.parse(output).status, 'verified')
  assert.equal(inspect(d.root, operation).status, 'verified')
})
