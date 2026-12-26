import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canRestart, idleShutdown } from '../src/resident-idle.mjs'

const ready = { ready:true, documentKey:'matching', offSpace:false, inactive:true,
  registered:true, selected:true, menuBusy:false, menuAvailable:true, reportingRequired:false }

function fixture(t, { eligible = () => null, probe = async () => ready, onHold } = {}) {
  t.mock.timers.enable({ apis:['setTimeout','Date'], now:Date.UTC(2026, 0, 1) })
  const signals = []
  let retired = 0
  const idle = idleShutdown({
    eligible, onHold,
    probe(signal) { signals.push(signal); return probe() },
    retire() { retired++ }
  })
  return {
    ...idle, signals, get retired() { return retired },
    // Let the timer's awaited readiness result settle before assertions.
    async tick(ms) { t.mock.timers.tick(ms) },
    scheduled(ms, held, detail) {
      const checkAt = new Date(Date.now() + ms).toISOString()
      assert.deepEqual(idle.status(), held ? { checkAt, held, ...(detail && { detail }) } : { checkAt })
    }
  }
}

test('cold launch plus a single command counts as one use', async t => {
  const d = fixture(t)
  d.detached(false)
  await d.tick(1000)
  d.suspend()
  d.detached()
  d.scheduled(60_000)
  await d.tick(60_000)
  assert.equal(d.retired, 1)
})

test('cold restart requires explicit confirmation of every readiness condition', () => {
  assert.equal(canRestart(ready), true)
  assert.equal(canRestart(null), false)
  for (const [name, value] of Object.entries(ready)) {
    const unsafe = name === 'documentKey' ? ['unavailable','mismatch'] : [!value, String(value)]
    for (const invalid of [...unsafe, undefined]) assert.equal(canRestart({ ...ready, [name]:invalid }), false, name)
  }
})

test('quiet residents check at 60 seconds and retire only once', async t => {
  const d = fixture(t)
  d.detached()
  d.scheduled(60_000)
  await d.tick(59_999)
  assert.equal(d.signals.length, 0)
  await d.tick(1)
  assert.equal(d.retired, 1)
  assert.equal(d.status(), undefined)
  await d.tick(600_000)
  assert.equal(d.signals.length, 1)
  assert.equal(d.retired, 1)
})

test('a burst replaces the original deadline with 120 seconds from the last detach', async t => {
  const d = fixture(t)
  d.detached()
  await d.tick(30_000)
  d.suspend()
  d.detached()
  d.scheduled(120_000)
  await d.tick(119_999)
  assert.equal(d.signals.length, 0)
  await d.tick(1)
  assert.equal(d.retired, 1)
})

test('an explicit creative hold survives attachments without implicit renewal and expires automatically', async t => {
  const d = fixture(t)
  d.detached()
  d.hold(Infinity)
  const until = new Date(Date.now() + 600_000).toISOString()
  assert.equal(d.creativeHoldUntil(), until)
  d.scheduled(600_000, 'creative-session', 'explicit-hold')
  await d.tick(240_000)
  d.suspend()
  d.detached()
  assert.equal(d.creativeHoldUntil(), until)
  d.scheduled(360_000, 'creative-session', 'explicit-hold')
  await d.tick(359_999)
  assert.equal(d.signals.length, 0)
  await d.tick(1)
  assert.equal(d.creativeHoldUntil(), undefined)
  assert.equal(d.retired, 1)
})

test('hold renewal respects the hard deadline and release preserves the original quiet period', async t => {
  const d = fixture(t)
  const hard = Date.now() + 610_000
  d.detached()
  d.hold(hard)
  await d.tick(20_000)
  d.hold(hard)
  assert.equal(d.creativeHoldUntil(), new Date(hard).toISOString())
  d.scheduled(590_000, 'creative-session', 'explicit-hold')
  d.release()
  d.release()
  assert.equal(d.creativeHoldUntil(), undefined)
  d.scheduled(40_000)
  await d.tick(40_000)
  assert.equal(d.retired, 1)
})

test('a hold cancels pending readiness and release still respects unresolved work', async t => {
  const result = Promise.withResolvers()
  let unresolved = false
  const d = fixture(t, { probe:() => result.promise, eligible:() => unresolved ? 'verification' : null })
  d.detached()
  await d.tick(60_000)
  d.hold(Infinity)
  assert.equal(d.signals[0].aborted, true)
  result.resolve(ready)
  await d.tick(1)
  assert.equal(d.retired, 0)
  unresolved = true
  d.release()
  await d.tick(1)
  d.scheduled(60_000, 'verification')
  assert.equal(d.signals.length, 1)
  assert.equal(d.retired, 0)
})

test('unsafe restart checks back off to five minutes and recover when ready', async t => {
  let safe = false
  const d = fixture(t, { probe:async () => ({ ...ready, offSpace:!safe }) })
  d.detached()
  await d.tick(60_000)
  for (const delay of [60_000, 120_000, 240_000, 300_000, 300_000]) {
    d.scheduled(delay, 'readiness', 'other-desktop')
    await d.tick(delay)
    assert.equal(d.retired, 0)
  }
  safe = true
  await d.tick(300_000)
  assert.equal(d.retired, 1)
})

test('an old readiness answer cannot retire a resident after another task has already detached', async t => {
  const first = Promise.withResolvers()
  let response = first.promise
  const d = fixture(t, { probe:() => response })
  d.detached()
  await d.tick(60_000)
  assert.deepEqual(d.status(), { checking:true })
  d.suspend()
  assert.equal(d.signals[0].aborted, true)
  d.detached()
  response = ready
  first.resolve(ready)
  await d.tick(0)
  assert.equal(d.retired, 0)
  d.scheduled(60_000)
  await d.tick(60_000)
  assert.equal(d.retired, 1)
})

test('a new verification hold during a probe prevents retirement and repeated desktop checks', async t => {
  const first = Promise.withResolvers()
  let hold = null
  const d = fixture(t, { eligible:() => hold, probe:() => first.promise })
  d.detached()
  await d.tick(60_000)
  hold = 'verification'
  first.resolve(ready)
  await d.tick(0)
  d.scheduled(60_000, 'verification')
  await d.tick(60_000)
  assert.equal(d.signals.length, 1)
  assert.equal(d.retired, 0)
  hold = null
  await d.tick(120_000)
  assert.equal(d.retired, 1)
})

test('journal errors and rejected probes defer shutdown until both checks succeed', async t => {
  let failing = 'journal'
  const d = fixture(t, {
    eligible() {
      if (failing === 'journal') throw Error('journal unavailable')
      return null
    },
    async probe() {
      if (failing === 'probe') throw Error('probe unavailable')
      return ready
    }
  })
  d.detached()
  await d.tick(60_000)
  d.scheduled(60_000, 'check-unavailable', 'eligibility-failed')
  assert.equal(d.signals.length, 0)
  failing = 'probe'
  await d.tick(60_000)
  d.scheduled(120_000, 'check-unavailable', 'readiness-failed')
  assert.equal(d.retired, 0)
  failing = null
  await d.tick(120_000)
  assert.equal(d.retired, 1)
})

test('diagnostics contain the current cause, omit private fields and expire on attach', async t => {
  const log = []
  let health = { ready:false, reason:'figma-foreground', title:'private file', fileKey:'private' }
  const d = fixture(t, { probe:() => health, onHold:entry => log.push(entry) })
  d.detached()
  await d.tick(60_000)
  d.scheduled(60_000, 'readiness', 'figma-foreground')
  assert.deepEqual(log[0], { at:new Date().toISOString(), ...d.status() })
  health = { ready:false, reason:'Editor text: 1234' }
  await d.tick(60_000)
  d.scheduled(120_000, 'readiness', 'probe-not-ready')
  assert.equal(log.length, 2)
  assert.doesNotMatch(JSON.stringify(log), /private|1234/)
  d.suspend()
  assert.equal(d.status(), undefined)
})

test('a diagnostic write failure preserves the connection and does not suppress another check', async t => {
  let health = { ...ready, menuBusy:true }
  const d = fixture(t, { probe:() => health, onHold() { throw Error('read only') } })
  d.detached()
  await d.tick(60_000)
  assert.equal(d.status().recorded, false)
  assert.equal(d.status().detail, 'menu-busy')
  assert.equal(d.retired, 0)
  health = ready
  await d.tick(60_000)
  assert.equal(d.retired, 1)
})
