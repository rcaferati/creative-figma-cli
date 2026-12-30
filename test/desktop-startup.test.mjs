import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { health, launch } from '../desktop/mac.mjs'
import { compiledHelper } from '../desktop/swift-helper.mjs'
import { waitForPairing } from '../src/pair-readiness.mjs'

const target = { title:'Destination', backgroundKey:'DestinationId' }

test('a local failure drains restoration evidence without arming or accepting a late Pair', async () => {
  for (const reason of ['aborted','arming-failed']) {
    for (const confirmed of [false,true]) {
      const child = new EventEmitter()
      child.stdin = new PassThrough()
      child.stdout = new PassThrough()
      const runtime = { platform:'darwin', spawn:() => child,
        compiledHelper:async () => ({ executable:() => '/fixture' }) }
      const controller = new AbortController()
      const barrier = Promise.withResolvers()
      const request = launch({ ...target, command:'Pair', signal:controller.signal,
        onReady:() => barrier.promise }, runtime)
      await tick()
      child.stdout.write('ROUTED tab\nREADY unavailable\n')
      await tick()
      if (reason === 'aborted') {
        controller.abort()
        barrier.resolve()
      } else barrier.reject(Error('staging failed'))
      await tick()
      assert.ok(child.stdin.writableEnded)
      assert.equal(child.stdin.read().toString(), JSON.stringify(target) + '\n')
      child.stdout.write('SENT\nRESTORE checking\nRESTORE req')
      child.stdout.write('uested\n')
      if (confirmed) child.stdout.write('RESTORE confirmed\n')
      child.stdout.end('ERROR pair-start-interrupted\n')
      child.emit('close', 1)
      await assert.rejects(request, {
        code:confirmed ? reason : 'route-restore-unconfirmed',
        navigation:{route:'tab', restoration:confirmed ? 'confirmed' : 'requested'}
      })
    }
  }
})

test('the cold availability deadline interrupts even a compiler that has not finished unwinding', async () => {
  const compiler = Promise.withResolvers()
  let signal, spawned = false
  const runtime = { platform:'darwin',
    compiledHelper(options) { signal = options?.signal; return compiler.promise },
    spawn() { spawned = true; throw Error('unexpected launch') } }
  const driver = { health:options => health(options, runtime) }
  // The watchdog keeps the event loop alive for the unref'ed timeout.
  // The compiler only finishes once the request has already returned.
  let watchdog
  const stalled = new Promise((_, reject) => {
    watchdog = setTimeout(() => reject(Error('probe did not cancel')), 5000)
  })
  try {
    const request = waitForPairing(driver, target, undefined, { remaining:() => 20 })
    await assert.rejects(Promise.race([request, stalled]), /pairing-deferred/)
    assert.equal(signal.aborted, true)
  } finally {
    clearTimeout(watchdog)
    compiler.resolve({executable:() => '/fixture'})
  }
  await tick()
  assert.equal(spawned, false)
})

test('toolchain lookup and compilation receive cancellation and never publish a late build', {
  skip:process.platform === 'win32'
}, async t => {
  const cache = mkdtempSync(join(tmpdir(), 'cf-abort-'))
  t.after(() => rmSync(cache, {recursive:true,force:true}))
  for (const phase of ['lookup','compile']) {
    const controller = new AbortController()
    const {signal} = controller
    const events = []
    const build = compiledHelper({ cache, signal,
      async resolveToolchain(received) {
        events.push('lookup')
        assert.equal(received, signal)
        if (phase === 'lookup') controller.abort()
        return {compiler:'fixture',sdk:'fixture',version:'fixture'}
      },
      async compile(_, args, options) {
        events.push('compile')
        assert.equal(options.signal, signal)
        controller.abort()
        writeFileSync(args.at(-1), 'incomplete')
      }
    })
    await assert.rejects(build, {name:'AbortError'})
    assert.deepEqual(events, phase === 'lookup' ? ['lookup'] : ['lookup','compile'])
    assert.deepEqual(readdirSync(cache), [])
  }
})
