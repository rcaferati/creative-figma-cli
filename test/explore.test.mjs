import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ready } from '../src/local.mjs'
import { setup } from './support/drawing.mjs'

for (const reverse of [false, true]) {
  test('paired writer and separate observer preserve the reference and verify ' +
    (reverse ? 'reversed' : 'normal') + ' stacking', async t => {
    const { root, driver, figma, stats, execute, scripts, dir, grant } = await setup(t, { reverse })
    const protectedState = () => JSON.stringify([figma.root.children.slice(0, 2), figma.currentPage.id, figma.viewport])
    const before = protectedState()
    const result = await execute()
    assert.equal(result.status, 'verified')
    assert.equal(result.operation, grant.operation)
    assert.equal(result.referenceUnchanged, true)
    assert.deepEqual(JSON.parse(readFileSync(join(result.directory, 'verified.json'))), result)
    assert.deepEqual(Object.keys(result.files).sort(), ['frame-1.png', 'frame-2.png', 'layers.json'])
    for (const [name, file] of Object.entries(result.files)) {
      const bytes = readFileSync(join(result.directory, name))
      assert.equal(bytes.length, file.bytes)
      assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256)
    }
    const saved = JSON.parse(readFileSync(join(result.directory, 'layers.json')))
    assert.deepEqual(saved.frames.map(f => f.layers[1].characters), ['Hello One', 'Hello Two'])
    assert.equal(protectedState(), before)
    assert.equal(driver.launches, 3)
    assert.deepEqual(scripts.map(s => s.writer), [false, true, false])
    assert.deepEqual(scripts.map(s => s.createsPage), [false, true, false])
    assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 1)
    assert.equal(stats.pages, 1)
    assert.equal(stats.renders, 2)
    assert.ok(existsSync(join(dir, 'issued.json')))
    const frames = figma.root.children[2].children
    const { order } = JSON.parse(readFileSync(join(dir, 'created.json')))
    assert.deepEqual(order, frames.map(f => f.id))
    assert.deepEqual(result.order, order)
    assert.deepEqual(result.frames.map(f => f.name), ['One', 'Two'])
    assert(result.frames.every(f => f.width === 12 && f.height === 8 && f.count === 2))
    assert.deepEqual(frames.map(f => f.children[0].characters),
      reverse ? ['Hello Two', 'Hello One'] : ['Hello One', 'Hello Two'])
    assert.ok(ready(root))
    await assert.rejects(execute(), /operation-already-used/)
    assert.equal(driver.launches, 3)
    assert.equal(stats.pages, 1)
  })
}

test('incorrect pairing cannot issue a permit or create any document objects', async t => {
  const { driver, runtime, execute, stats, dir, root } = await setup(t)
  runtime.codeFromEditor = async () => driver.code === '00000000' ? '00000001' : '00000000'
  await assert.rejects(execute(), /pairing-failed/)
  assert.equal(driver.endpoints.includes('/authorize'), false)
  assert.equal(existsSync(join(dir, 'issued.json')), false)
  assert.equal(stats.pages, 0)
  assert.ok(ready(root))
  assert(!existsSync(join(dir, 'started.json')))
  runtime.codeFromEditor = async () => driver.code
  assert.equal((await execute()).status, 'verified')
  assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 1)
})

test('missing approval, changed recipe or altered plan stop before dispatch', async t => {
  const { execute, grant, input, dir, driver, stats } = await setup(t)
  const approval = grant.approve
  delete grant.approve
  await assert.rejects(execute(), /independent-approval-required/)
  grant.approve = approval
  const original = readFileSync(input.recipe)
  writeFileSync(input.recipe, 'export async function replacement() { return [] }')
  await assert.rejects(execute(), /recipe-changed/)
  writeFileSync(input.recipe, original)
  const path = join(dir, 'plan.json')
  const saved = JSON.parse(readFileSync(path))
  saved.plan.options.caption = 'Altered'
  writeFileSync(path, JSON.stringify(saved))
  await assert.rejects(execute(), /plan-changed/)
  assert.equal(driver.launches, 2) // initial read and unapproved preflight
  assert(!driver.endpoints.includes('/authorize'))
  assert(!existsSync(join(dir, 'started.json')))
  assert.equal(stats.pages, 0)
})

test('protected content changed before authorization prevents issuing a write', async t => {
  const { execute, figma, stats, dir } = await setup(t)
  figma.currentPage.children[0].children[0].characters = 'Changed while reviewing'
  await assert.rejects(execute(), /reference-changed/)
  assert.equal(existsSync(join(dir, 'issued.json')), false)
  assert.equal(stats.pages, 0)
})

test('a race after the first snapshot is caught by the final check before page creation', async t => {
  const { execute, stats, dir } = await setup(t, {
    fetch(url, opts, driver) {
      if (url.endsWith('/authorize')) driver.document.currentPage.children[0].name = 'Late change'
    }
  })
  await assert.rejects(execute(), /write-unresolved/)
  assert.ok(existsSync(join(dir, 'issued.json')))
  assert.equal(stats.pages, 0)
})

test('losing the desktop after creation but before confirmation never repeats the write', async t => {
  const { root, execute, stats, driver, dir } = await setup(t, {
    fetch(url, opts, state) {
      if (url.endsWith('/complete')) {
        state.takeover()
        throw Error('confirmation lost')
      }
    }
  })
  await assert.rejects(execute(), /write-unresolved/)
  assert.ok(existsSync(join(dir, 'issued.json')))
  assert.equal(existsSync(join(dir, 'created.json')), false)
  assert.equal(JSON.parse(readFileSync(join(dir, 'interruption.json'))).status, 'write-unresolved')
  assert.ok(ready(root))
  await assert.rejects(execute(), /operation-already-used/)
  assert.equal(driver.launches, 2)
  assert.equal(stats.pages, 1)
})

test('failed observation can be repeated independently without a second write', async t => {
  const { execute, inspect, stats, driver, dir, scripts } = await setup(t)
  stats.failRender = true
  await assert.rejects(execute(), /created-unverified/)
  assert.ok(existsSync(join(dir, 'created.json')))
  assert.equal(stats.pages, 1)
  stats.failRender = false
  assert.equal((await inspect()).status, 'verified')
  assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 1)
  assert.deepEqual(scripts.map(s => s.writer), [false, true, false, false])
  assert.equal(stats.pages, 1)
})

test('a forged observer order leaves a created page unverified and permits only fresh inspection', async t => {
  let corrupt = true
  const { execute, inspect, stats, dir, driver } = await setup(t, {
    fetch(url, opts) {
      if (!corrupt || !url.endsWith('/complete')) return
      const body = JSON.parse(opts.body)
      if (!body.result.frames) return
      body.result.order.reverse()
      opts.body = JSON.stringify(body)
    }
  })
  await assert.rejects(execute(), /created-unverified/)
  const failure = JSON.parse(readFileSync(join(dir, 'interruption.json')))
  assert.equal(failure.reason, 'draft-changed')
  assert.equal(failure.status, 'created-unverified')
  corrupt = false
  await assert.rejects(execute(), /operation-already-used/)
  assert.equal((await inspect()).status, 'verified')
  assert.equal(driver.endpoints.filter(path => path === '/authorize').length, 1)
  assert.equal(stats.pages, 1)
})
