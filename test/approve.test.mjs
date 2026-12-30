import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { temporaryHome } from './support/home.mjs'
import { initialize } from '../src/local.mjs'
import { join } from 'node:path'
import test from 'node:test'
import { digest, record } from '../src/local.mjs'
import { kinds } from '../src/outcomes.mjs'
import { once, verifiedRead } from '../src/plan.mjs'

// Run the packaged CLI against an inert coordinator in a temporary copy.
// The test never starts a bridge, persists an approval or calls a writer.
const recorder = String.raw`
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { inspect } from './journal.mjs'
import { kinds } from './outcomes.mjs'
import { read } from './plan.mjs'
import { resolveRecipe } from './onboarding.mjs'

export async function runReadyWrite(root, job, runtime, ask) {
  const { operation, session, backgroundKey } = job
  const { action } = inspect(root, operation)
  const { plan, digest } = read(join(root, kinds[action].folder, operation, 'plan.json'))
  const flag = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined
  assert.deepEqual(job, { operation: flag('--operation'), session: flag('--session'), backgroundKey: flag('--background-key'),
    recipe: action === 'explore' ? resolveRecipe(flag('--recipe')) : undefined })
  assert.deepEqual(Object.keys(runtime).sort(), ['codeFromEditor', 'driver', 'signal'])
  const controller = new AbortController()
  const signal = AbortSignal.any([runtime.signal, controller.signal])
  const manual = !plan.binding && !backgroundKey && !session
  console.error('Checking writer')
  if (manual) assert.equal(await runtime.codeFromEditor('writer', signal), 'first-code')
  if (plan.fault === 'refused') throw new Error('stale-baseline')
  const ready = { operation, action, digest, verifiedAt: new Date().toISOString(),
    writeAuthority: false, ...(plan.binding
      ? { backend: 'browser', binding: plan.binding, browserVerified: true,
        target: plan.title, expiresAt: plan.expiresAt, effect: plan.effect }
      : { desktopReleased: true }), ...plan.override }
  console.error('Writer verified')
  if (plan.fault === 'lost') controller.abort(new Error('bridge-disconnected'))
  if (plan.fault === 'disconnect') setImmediate(() => controller.abort(new Error('bridge-disconnected')))
  assert.deepEqual(await ask(ready, signal), { operation, approve: digest })
  console.error('Confirmed')
  if (manual) assert.equal(await runtime.codeFromEditor('observer', signal), 'second-code')
  return { operation, status: 'verified', referenceUnchanged: true }
}
`

function fixture(t) {
  const { root, cleanup } = temporaryHome('cf-operator-')
  t.after(cleanup)
  for (const item of ['bin', 'src', 'bridge', 'desktop', 'examples', 'package.json']) {
    cpSync(new URL('../' + item, import.meta.url), join(root, item), { recursive: true })
  }
  const cli = join(root, 'bin', 'creative-figma')
  writeFileSync(join(root, 'src', 'ready-write.mjs'), recorder)
  const env = { ...process.env, CREATIVE_FIGMA_HOME: root }
  const builtin = join(root, 'examples', 'last-light', 'posters.mjs')
  const custom = join(root, 'my recipe.mjs')
  writeFileSync(custom, 'export async function custom() { throw Error("must never run") }')
  function prepare(action = 'explore', extra = {}) {
    const operation = randomUUID()
    const dir = join(root, kinds[action].folder, operation)
    mkdirSync(dir, { mode: 0o700, recursive: true })
    const plan = { action, operation, version: 1, title: 'PRIVATE document', page: 'New page',
      expiresAt: new Date(Date.now() + 60000).toISOString(), referenceId: null, options: { hint: '\x1b[2J\u202e' },
      index: randomUUID(), reference: randomUUID(),
      ...(action === 'explore' && !extra.referenceId ? { blank: true, reference: null, referenceHash: null } : {}),
      recipeHash: digest(readFileSync(builtin)), effect: 'create-one-new-draft-page', ...extra }
    if (plan.blank && plan.binding) {
      const data = { kind: 'index', pageId: '1:1', pages: [{ id: '1:1', name: 'Base' }], children: [] }
      record({ base: root }, { id: plan.index, session: randomUUID(), read: 1, request: { kind: 'index' },
        titleHash: digest(plan.title), documentWrites: 0, backend: 'browser', binding: 'browser-key',
        browser: plan.binding, instance: digest(randomUUID()) }, { data })
      const index = verifiedRead(root, plan.index, ['index']).record
      plan.indexHash = digest(JSON.stringify(data))
      plan.readEvidenceHash = digest(JSON.stringify([index, null]))
    }
    const hash = digest(JSON.stringify(plan))
    once(dir, 'plan.json', { plan, digest: hash })
    return { dir, operation, hash, plan, args: ['approve', '--operation', operation] }
  }
  return { root, cli, env, builtin, custom, prepare }
}

test('piped consent, environment overrides, extra flags and repeated options cannot authorize writes', t => {
  const { env, cli, prepare } = fixture(t)
  const { args, hash, operation } = prepare()
  for (const [extra, reason] of [[[], 'approval-terminal-required'], [['--yes'], 'invalid-arguments'],
    [['--approve', hash], 'invalid-arguments'], [['--driver', 'fake'], 'invalid-arguments'],
    [['--operation', operation], 'unexpected-options'], [['--background-key', 'File123'], 'approval-terminal-required']]) {
    const result = spawnSync(process.execPath, [cli, ...args, '--recipe', 'last-light', ...extra], {
      input: hash.slice(-12) + '\n', env: { ...env, CREATIVE_FIGMA_APPROVE: hash }, encoding: 'utf8'
    })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(JSON.parse(result.stderr).error, reason)
  }
})

// The coordinator in this disposable copy is inert. Use two in-memory
// streams for a private console so the Windows challenge and browser binding
// checks run on every host, including Windows without Python or POSIX ptys.
const consoleFixture = String.raw`
import { PassThrough } from 'node:stream'
import { approveCommand } from './src/approve.mjs'
const [mode, suffix, ...args] = process.argv.slice(1)
const input = new PassThrough()
const screen = new PassThrough()
input.isTTY = screen.isTTY = true
Object.defineProperty(process, 'stdin', { value: input })
Object.defineProperty(process, 'stderr', { value: screen })
let text = ''
screen.on('data', chunk => {
  text += chunk
  if (!text.endsWith('\n> ')) return
  const challenge = text.match(/Type ([0-9a-f]{12}), a space/)[1]
  const line = mode === 'fresh' ? challenge + ' ' + suffix :
    mode === 'wrong' ? challenge + ' ' + suffix + '1' : mode === 'missing' ? suffix : mode + ' ' + suffix
  input.end(line + '\n')
})
if (mode === 'queued') input.write(suffix + '\n')
try {
  const result = await approveCommand(args.slice(1))
  console.log(JSON.stringify({ text, result }))
} catch (error) {
  console.log(JSON.stringify({ text, error: error.message }))
}
`

test('browser consent checks the exact file, workspace and fresh Windows challenge before handoff', t => {
  const f = fixture(t)
  const approval = join(f.root, 'src', 'approve.mjs')
  if (process.platform !== 'win32') {
    writeFileSync(approval, readFileSync(approval, 'utf8').replace("process.platform === 'win32'", 'true'))
  }
  const binding = { backend: 'browser', fileKey: 'SampleKey', workspace: randomUUID() }
  const entry = f.prepare('explore', { binding })
  function attempt(mode, { args, hash } = entry, extra = []) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', consoleFixture, mode, hash.slice(-12),
      ...args, '--recipe', 'last-light', ...extra], {
      cwd: f.root, env: f.env, encoding: 'utf8', timeout: 15000, windowsHide: true
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return JSON.parse(result.stdout)
  }
  const { result, text, error } = attempt('fresh')
  assert.equal(error, undefined)
  assert.equal(result.status, 'verified')
  assert.match(text, /Writer verified[\s\S]*Chrome[\s\S]*SampleKey[\s\S]*Collaborators[\s\S]*Confirmed/)
  assert.match(text, /original pages and source layers unchanged/)
  assert.doesNotMatch(text, /Desktop released|pairingRequired/)
  assert.ok(!text.includes(binding.workspace))
  const stale = text.match(/Type ([0-9a-f]{12}), a space/)[1]
  for (const mode of ['queued', 'missing', 'wrong', stale]) {
    const refusal = attempt(mode)
    assert.equal(refusal.error, 'approval-declined')
    assert.doesNotMatch(refusal.text, /Confirmed/)
  }
  assert.equal(attempt('fresh', entry, ['--background-key', binding.fileKey]).error, 'unexpected-options')
  for (const override of [{ backend: 'desktop' }, { desktopReleased: true }, { browserVerified: false },
    { target: 'Different title' }, { expiresAt: new Date().toISOString() }, { effect: 'unexpected-effect' },
    { binding: null }, { binding: { ...binding, fileKey: 'Other' } },
    { binding: { ...binding, workspace: randomUUID() } }]) {
    const refusal = attempt('fresh', f.prepare('explore', { binding, override }))
    assert.equal(refusal.error, 'invalid-write-preflight')
    assert.doesNotMatch(refusal.text, /Review one write|Confirmed/)
  }
})

// Use a kernel pseudo-terminal for stdin and stderr only. Answer each prompt
// when it appears, with optional changes while pairing or awaiting consent.
const pty = String.raw`
import json, os, pty, re, signal, subprocess, sys
args, answer, replace, during, interrupt, queued = json.load(sys.stdin)
os.umask(0o077)
master, slave = pty.openpty()
if queued is not None: os.write(master, (queued+'\n').encode())
child = subprocess.Popen(args, stdin=slave, stderr=slave, stdout=subprocess.PIPE)
os.close(slave)
screen = b''
steps = {b'"pairingRequired":"writer"': 'first-code' if queued is None else None,
         b'\n> ': answer, b'"pairingRequired":"observer"': 'second-code'}
while True:
    try: block = os.read(master, 4096)
    except OSError: break
    if not block: break
    screen += block
    for marker in list(steps):
        if marker not in screen: continue
        reply = steps.pop(marker)
        if reply == 'policy-confirm':
            reply = re.search(rb'Digest +([a-f0-9]{64})', screen).group(1)[-12:].decode()
        if replace and marker == during.encode():
            with open(replace[0], 'w') as f: f.write(replace[1])
        if interrupt and marker == during.encode():
            child.send_signal(getattr(signal, interrupt))
        elif reply is not None:
            os.write(master, (reply+'\n').encode())
os.close(master)
print(json.dumps(dict(status=child.wait(), stderr=screen.decode(), stdout=child.stdout.read().decode())))
`
const skip = (process.platform === 'win32' || !existsSync('/usr/bin/python3')) && 'Requires Python with POSIX ptys'
function terminal({ cli, env }, args, answer, { replace, during = '\n> ', interrupt, queued } = {}) {
  const result = spawnSync('/usr/bin/python3', ['-c', pty], {
    input: JSON.stringify([[process.execPath, cli, ...args], answer, replace, during, interrupt, queued]),
    env, encoding: 'utf8', timeout: 8000
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  return JSON.parse(result.stdout)
}

test('enabling scoped or autonomous writes requires a fresh operator decision, revocation does not', { skip }, t => {
  const f = fixture(t)
  f.env.CREATIVE_FIGMA_HOME = join(f.root, 'isolated')
  initialize(f.env.CREATIVE_FIGMA_HOME)
  const scoped = ['auth', 'scoped', '--file-key', 'SampleKey', '--page-id', '3:4']
  const run = (...args) => spawnSync(process.execPath, [f.cli, 'auth', ...args],
    { env: f.env, input: 'yes\n', encoding: 'utf8', timeout: 5000 })
  assert.equal(JSON.parse(run('manual').stdout).mode, 'manual')
  for (const args of [['autonomous'], scoped.slice(1)]) {
    assert.equal(JSON.parse(run(...args).stderr).error, 'authorization-terminal-required')
    const refused = terminal(f, ['auth', ...args], '')
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /approval-declined/)
    assert.equal(JSON.parse(run('status').stdout).mode, 'manual')
  }
  const accepted = terminal(f, scoped, 'policy-confirm')
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.match(accepted.stderr, /SampleKey, existing page 3:4/)
  assert.equal(JSON.parse(run('status').stdout).scope, 'page')
  const auto = terminal(f, ['auth', 'autonomous'], 'policy-confirm')
  assert.equal(auto.status, 0, auto.stderr)
  assert.equal(JSON.parse(run('status').stdout).mode, 'autonomous')
  assert.equal(JSON.parse(run('revoke').stdout).mode, 'manual')
})

test('operator reviews exact effects after writer verification and before observation', { skip }, t => {
  const f = fixture(t)
  const source = { parentOperation: randomUUID(), baseline: 'review-' + randomUUID(), pageId: '1:1' }
  for (const [entry, recipe, detail] of [
    [f.prepare(), 'last-light', /None \(blank start\)/],
    [f.prepare('explore', { referenceId: '1:3', sources: ['1:3', '2:3'].map(target => ({
      target, path: [{ name: 'Page' }, { name: 'Title\u202e' }], layerCount: 1, sha256: digest(target)
    })) }), 'last-light', /Protected.*1:3.*Title[\s\S]*Protected.*2:3.*Title/],
    [f.prepare('explore', { referenceId: '1:2', recipeHash: digest(readFileSync(f.custom)) }), f.custom, /"1:2"/],
    [f.prepare('revise', { ...source, effect: 'set-one-property', edit: { frame: '2:2', node: '2:3',
      name: 'Time', property: 'characters', before: '19:30', value: '20:00' } }), null, /19:30[\s\S]*20:00/],
    [f.prepare('revise', { ...source, effect: 'set-coordinated-properties', edit: [
      { frame: '2:2', node: '2:3', name: 'Time', property: 'y', before: 3, value: 6 },
      { frame: '2:4', node: '2:5', name: 'Button', property: 'width', before: 100, value: 104 }
    ] }), null, /partial edit[\s\S]*1\. .*2:2.*2:3.*Time.*"y".*3.*6[\s\S]*2\. .*2:4.*2:5.*Button.*"width".*100.*104/],
    [f.prepare('promote', { ...source, effect: 'append-editable-copies', picks: [{ source: '2:2', name: 'One' }],
      destination: { create: false, id: '1:4', name: 'Approved' } }), null, /Append to.*Approved[\s\S]*2:2/]
  ]) {
    const { args, hash, operation, plan } = entry
    const result = terminal(f, recipe ? [...args, '--recipe', recipe] : args, hash.slice(-12))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /pairingRequired.*writer[\s\S]*Writer verified[\s\S]*Review one write[\s\S]*Desktop released[\s\S]*Type the last 12[\s\S]*Confirmed[\s\S]*pairingRequired.*observer/)
    assert(result.stderr.includes(hash) && result.stderr.includes(plan.effect.replaceAll('-', ' ')))
    assert(result.stderr.includes(plan.title))
    assert.match(result.stderr, detail)
    assert.doesNotMatch(result.stderr, /[\x1b\u202e]/)
    if (recipe) assert.match(result.stderr, /trusted plugin code/)
    assert.deepEqual(JSON.parse(result.stdout), {
      operation, status: 'verified', referenceUnchanged: true, next: 'creative-figma context --operation ' + operation,
      routing: {connection:'unknown',dispatch:'acknowledged',verification:'verified',delivery:'verified'}
    })
  }
})

test('background pairing and an existing author both require the same interactive decision', { skip }, t => {
  const f = fixture(t)
  const session = randomUUID()
  const draft = f.prepare()
  const revision = f.prepare('revise', { parentOperation: randomUUID(), baseline: 'review-' + randomUUID(),
    pageId: '1:1', effect: 'set-one-property', edit: { frame: '2:2', node: '2:3',
      name: 'Time', property: 'characters', before: '19:30', value: '20:00' } })
  for (const [entry, flags, detail] of [
    [draft, ['--recipe', 'last-light', '--background-key', 'PrivateFile123'], /pair in the background/],
    [revision, ['--session', session], new RegExp('Session +' + session)]
  ]) {
    const result = terminal(f, [...entry.args, ...flags], entry.hash.slice(-12))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /Writer verified[\s\S]*Type the last 12[\s\S]*Confirmed/)
    assert.match(result.stderr, detail)
    assert.doesNotMatch(result.stderr + result.stdout, /pairingRequired|PrivateFile123/)
    assert.equal(JSON.parse(result.stdout).operation, entry.operation)
  }
  for (const [entry, flags, reason] of [
    [revision, ['--session', session, '--background-key', 'PrivateFile123'], 'unexpected-options'],
    [revision, ['--session', 'invalid'], 'invalid-author-session'],
    [draft, ['--recipe', 'last-light', '--session', session], 'unexpected-options'],
    [draft, ['--recipe', 'last-light', '--background-key', 'bad-key'], 'invalid-background-key']
  ]) {
    const result = terminal(f, [...entry.args, ...flags])
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(JSON.parse(result.stderr).error, reason)
  }
})

test('a correct digest queued before live verification cannot authorize a write', { skip }, t => {
  const f = fixture(t)
  const draft = f.prepare()
  const revision = f.prepare('revise', { parentOperation: randomUUID(), baseline: 'review-' + randomUUID(),
    pageId: '1:1', effect: 'set-one-property', edit: { frame: '2:2', node: '2:3',
      name: 'Time', property: 'characters', before: '19:30', value: '20:00' } })
  for (const [entry, flags, prefix = ''] of [
    [draft, ['--recipe', 'last-light'], 'first-code\n'],
    [draft, ['--recipe', 'last-light', '--background-key', 'PrivateFile123']],
    [revision, ['--session', randomUUID()]]
  ]) {
    const result = terminal(f, [...entry.args, ...flags], null, { queued: prefix + entry.hash.slice(-12) })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Writer verified[\s\S]*"error":"approval-declined"/)
    assert.doesNotMatch(result.stderr, /Confirmed|pairingRequired.*observer/)
  }
})

test('only fresh read-only verification of this proposal can open the prompt', { skip }, t => {
  const f = fixture(t)
  const during = '"pairingRequired":"writer"'
  function refuse(entry, reason, replace) {
    const result = terminal(f, [...entry.args, '--recipe', 'last-light'], entry.hash.slice(-12), { during, replace })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Checking writer/)
    assert.doesNotMatch(result.stderr, /Review one write|PRIVATE|Type the last 12|Confirmed|pairingRequired.*observer/)
    assert(result.stderr.includes('"error":"' + reason + '"'), result.stderr)
    assert(!existsSync(join(entry.dir, 'started.json')))
  }
  refuse(f.prepare('explore', { fault: 'refused' }), 'stale-baseline')
  refuse(f.prepare('explore', { fault: 'lost' }), 'bridge-disconnected')
  for (const override of [{ operation: randomUUID() }, { action: 'revise' }, { digest: digest('other') },
    { verifiedAt: new Date(0).toISOString() }, { desktopReleased: false }, { writeAuthority: true }]) {
    refuse(f.prepare('explore', { override }), 'invalid-write-preflight')
  }
  const pending = f.prepare()
  const plan = { ...pending.plan, page: 'Other target' }
  refuse(pending, 'plan-changed', [join(pending.dir, 'plan.json'), JSON.stringify({ plan, digest: digest(JSON.stringify(plan)) })])
  refuse(f.prepare(), 'recipe-changed', [f.builtin, 'export async function changed() {}'])
})

test('disconnect, terminal signals and expiry close a pending approval with no handoff', { skip }, t => {
  const f = fixture(t)
  function interrupt(entry, reason, signal) {
    const result = terminal(f, [...entry.args, '--recipe', 'last-light'], null, { interrupt: signal })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Type the last 12/)
    assert.doesNotMatch(result.stderr, /Confirmed|pairingRequired.*observer/)
    assert(result.stderr.includes('"error":"' + reason + '"'), result.stderr)
  }
  interrupt(f.prepare('explore', { fault: 'disconnect' }), 'bridge-disconnected')
  for (const signal of ['SIGINT', 'SIGTERM']) interrupt(f.prepare(), 'operation-cancelled', signal)
  interrupt(f.prepare('explore', { expiresAt: new Date(Date.now() + 1500).toISOString() }), 'approval-expired')
})

test('declines, invalid records, spent plans and stale proposal or recipe bytes stop before handoff', { skip }, t => {
  const f = fixture(t)
  function refuse(entry, reason, answer = entry.hash.slice(-12), replace) {
    const result = terminal(f, [...entry.args, '--recipe', 'last-light'], answer, { replace })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /Confirmed|pairingRequired.*observer/)
    assert(result.stderr.includes('"error":"' + reason + '"'), result.stderr)
    if (!replace && answer === entry.hash.slice(-12)) assert.doesNotMatch(result.stderr, /Checking writer|PRIVATE/)
  }
  const a = f.prepare()
  refuse(a, 'approval-declined', '')
  refuse(a, 'approval-declined', 'yes')
  refuse(f.prepare('explore', { recipeHash: digest('old') }), 'recipe-changed')
  refuse(f.prepare('explore', { expiresAt: new Date(0).toISOString() }), 'approval-expired')
  const b = f.prepare()
  once(b.dir, 'started.json', { operation: b.operation, digest: b.hash, at: new Date().toISOString() })
  refuse(b, 'operation-not-prepared')
  const c = f.prepare()
  mkdirSync(join(f.root, 'revisions', c.operation), { recursive: true, mode: 0o700 })
  refuse(c, 'operation-not-prepared')
  const d = f.prepare()
  refuse(d, 'operation-not-prepared', undefined, [join(d.dir, 'started.json'),
    JSON.stringify({ operation: d.operation, digest: d.hash, at: new Date().toISOString() })])
  const plan = { ...a.plan, page: 'Other target' }
  refuse(a, 'plan-changed', undefined,
    [join(a.dir, 'plan.json'), JSON.stringify({ plan, digest: digest(JSON.stringify(plan)) })])
  refuse(f.prepare(), 'recipe-changed', undefined, [f.builtin, 'export async function changed() {}'])
})
