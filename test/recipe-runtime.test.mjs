import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../src/recipe-runtime.mjs'
import { posters } from '../examples/last-light/posters.mjs'

async function runtime(t, body, ...args) {
  const worker = await createRuntime('async function draw(api, page, options, check) {\n' + body + '\n}', ...args)
  t.after(() => worker.close())
  return worker
}

test('compile checks syntax before signaling readiness and does not execute the recipe', async t => {
  await assert.rejects(createRuntime('async function draw() { not valid }'), /invalid-recipe-syntax/)
  const guest = await runtime(t, 'throw Error("private text")')
  await assert.rejects(guest.turn(null), {message:'recipe-runtime-failed'})
  await assert.rejects(guest.turn(null), {message:'recipe-runtime-failed'})
})

test('native measurements resume the original calculation and a frame handle stays local', async t => {
  const guest = await runtime(t, `
    const frame = api.createFrame()
    frame.name = options.name
    await Promise.resolve()
    frame.resize(frame.width * 2, 250)
    return [frame]
  `, {name:'Instrument · 01'})
  assert.deepEqual(await guest.turn(null), {ops:[
    ['make', 1, 'createFrame', []],
    ['set', 1, 'name', 'Instrument · 01'],
    ['get', 1, 'width', null]
  ]})
  assert.deepEqual(await guest.turn({value:255.5}), {ops:[['call', 1, 'resize', [511, 250]]]})
  assert.deepEqual(await guest.turn({}), {frames:[1]})
  await assert.rejects(guest.turn({}), /recipe-runtime-closed/)
})

test('unchanged Last Light crosses batch boundaries and preserves the logical frame order', async t => {
  const guest = await createRuntime(posters.toString(), {reverse:true})
  t.after(() => guest.close())
  const frames = [], methods = new Set()
  let batch = await guest.turn(null), full = false
  while (batch.ops) {
    assert.ok(batch.ops.length <= 256)
    full ||= batch.ops.length === 256
    for (const [kind, id, key] of batch.ops) {
      methods.add(key)
      if (kind === 'make' && key === 'createFrame') frames.push(id)
    }
    // Scripted native responses check the protocol only, never the artwork.
    const [kind, id, key] = batch.ops.at(-1)
    const answer = { type:id === 0 ? 'PAGE' : 'TEXT', width:100, height:30, children:id === 0 ? [] : [{$node:-id}] }
    batch = await guest.turn(kind === 'get' ? {value:answer[key]} : {})
  }
  assert.ok(full && methods.has('createInstance') && methods.has('setRangeFontName'))
  assert.equal(frames.length, 2)
  assert.deepEqual(batch.frames, frames.reverse())
})

test('each draw has a fresh guest without host globals, imports, direct exchange or earlier state', async t => {
  const body = `
    if (typeof process !== 'undefined' || typeof require !== 'undefined' ||
        typeof fetch !== 'undefined' || typeof figma !== 'undefined' ||
        typeof exchange !== 'undefined' || typeof send !== 'undefined' ||
        typeof globalThis.previous !== 'undefined' ||
        api.createFrame.constructor('return typeof process')() !== 'undefined') throw Error()
    globalThis.previous = 1
    let loaded = false
    try { await import('node:fs'); loaded = true } catch {}
    if (loaded) throw Error()
    return [api.createFrame()]
  `
  for (let i = 0; i < 2; ++i) {
    const guest = await runtime(t, body)
    assert.deepEqual(await guest.turn(null), {ops:[['make', 1, 'createFrame', []]]})
    assert.deepEqual(await guest.turn({value:1}), {frames:[1]})
  }
})

test('an unsettled promise, invalid handles and resource exhaustion fail with bounded diagnostics', async t => {
  const stalled = await runtime(t, 'await new Promise(() => {})')
  await assert.rejects(stalled.turn(null), /recipe-runtime-stalled/)
  const invalid = await runtime(t, 'return [page]')
  await assert.rejects(invalid.turn(null), /invalid-draft-frames/)
  await assert.rejects(createRuntime('x'.repeat(1024*1024 + 1)), /invalid-recipe-size/)
  const oversized = await runtime(t, 'return [api.createFrame()]')
  await oversized.turn(null)
  await assert.rejects(oversized.turn({value:'x'.repeat(4*1024*1024)}), /recipe-runtime-limit/)
})

test('only one turn can run, and close cancels both a pending turn and a paused getter', async t => {
  const guest = await runtime(t, 'for (;;) {}')
  await assert.rejects(guest.turn({}), /invalid-recipe-turn/)
  const turn = guest.turn(null)
  await assert.rejects(guest.turn({}), /invalid-recipe-turn/)
  guest.close()
  await assert.rejects(turn, /recipe-runtime-closed/)
  const paused = await runtime(t, 'const a = api.createFrame(); a.name = String(a.width); return [a]')
  await paused.turn(null)
  paused.close()
  paused.close()
  await assert.rejects(paused.turn({value:123}), /recipe-runtime-closed/)
})

test('an infinite guest loop times out while the host event loop advances', {timeout:15000}, async t => {
  const guest = await runtime(t, 'while (true) {}')
  let advanced = false
  setImmediate(() => { advanced = true })
  await assert.rejects(guest.turn(null), /recipe-runtime-timeout/)
  assert.equal(advanced, true)
})
