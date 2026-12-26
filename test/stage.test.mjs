import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { diagnosticFields, dispatch, validStage } from '../src/one-shot.mjs'
import { loadPlan, read, recipe, uuid } from '../src/plan.mjs'
import { ready } from '../src/local.mjs'
import { setup } from './support/drawing.mjs'

// Exercise the full staged plugin/host protocol in the synthetic editor.
// Intercept the failure before the higher-level operation classifies the
// outcome, so an unresolved write cannot hide a missing diagnostic.
function draw({ root, grant, runtime, input }) {
  const ctx = loadPlan(root, grant.operation)
  const { source, sha256 } = recipe(input.recipe)
  assert.equal(ctx.plan.recipeHash, sha256)
  return dispatch(ctx, { ...runtime, grant: () => grant, source })
}

test('only fixed diagnostic labels reach operation summaries', () => {
  assert.equal(validStage('verify'), true)
  for (const stage of [null, undefined, 'secret', 'constructor', ['create-page']]) {
    assert.equal(validStage(stage), false)
    assert.deepEqual(diagnosticFields({ stage, role: 'untrusted' }), {})
  }
  assert.deepEqual(diagnosticFields({ role: 'writer', stage: 'load-page', detail: 'private' }),
    { stage: 'load-page', role: 'writer' })
})

test('copy diagnostics accept only bounded IDs, layer index and a known field', () => {
  const detail = { source: 'I1:2;3:4', copy: 'I9:2;3:4', index: 2, property: 'segments' }
  const sanitize = (overrides, reason = 'copy-layer-mismatch') => diagnosticFields({
    reason, copyMismatch: { ...detail, value: 'private', ...overrides }
  })
  assert.deepEqual(sanitize({}), { copyMismatch: detail })
  assert.deepEqual(sanitize({}, 'plugin-task-failed'), {})
  for (const invalid of [
    { source: 'private' }, { copy: detail.source }, { copy: '1:2;private' },
    { copy: '1'.repeat(512) + ':2' }, { index: -1 }, { index: 10000 }, { index: 0.5 },
    { property: 'constructor' }, { property: 'segments.private' }, { property: ['name'] }
  ]) assert.deepEqual(sanitize(invalid), {})
})

function unavailable() { throw Error('sensitive-error-detail') }
for (const stage of ['create-page', 'initialize-page', 'load-page', 'run-recipe',
  'validate-draft', 'finalizing-draft']) {
  test('a failed draw reports ' + stage + ' without leaking the editor exception or replaying', async t => {
    const blocked = []
    const ctx = await setup(t, { fetch(url, options) {
      if (url.endsWith('/blocked')) blocked.push(JSON.parse(options.body))
    } })
    const { figma, driver, dir, stats } = ctx
    const create = figma.createPage
    figma.createPage = () => {
      if (stage === 'create-page') unavailable()
      const page = create()
      if (stage === 'load-page') page.loadAsync = unavailable
      if (stage === 'run-recipe') figma.createText = unavailable
      const set = page.setPluginData
      page.setPluginData = (key, value) => {
        if (stage === 'initialize-page' && key === 'creative-figma-operation') unavailable()
        if (stage === 'finalizing-draft' && key === 'creative-figma-completed') unavailable()
        set(key, value)
      }
      if (stage === 'validate-draft') {
        const make = figma.createFrame
        figma.createFrame = () => Object.assign(make(), { type: 'RECTANGLE' })
      }
      return page
    }
    const reason = stage === 'validate-draft' ? 'invalid-draft-frames' : 'plugin-task-failed'
    await assert.rejects(draw(ctx), { message: reason, stage, role: 'writer' })
    assert.deepEqual(blocked, [{ reason, stage }])
    assert.equal(driver.endpoints.filter(x => x === '/authorize').length, 1)
    assert.equal(stats.pages, stage === 'create-page' ? 0 : 1)
    assert(uuid(read(join(dir, 'issued.json')).checkpoint))
    assert(!existsSync(join(dir, 'created.json')))
    ready(ctx.root)
  })
}

test('host rejection during preflight records no permit or page', async t => {
  const ctx = await setup(t)
  ctx.figma.currentPage.children[0].name = 'Changed while reviewing'
  await assert.rejects(draw(ctx), { message: 'reference-changed', stage: 'capture-baseline', role: 'writer' })
  assert(!existsSync(join(ctx.dir, 'issued.json')))
  assert.equal(ctx.stats.pages, 0)
})

test('unknown labels cannot smuggle content or role through a blocked reply', async t => {
  const ctx = await setup(t, { fetch(url, options) {
    if (url.endsWith('/blocked')) options.body = JSON.stringify({
      reason: 'private', role: 'observer', stage: 'private'
    })
  } })
  ctx.figma.createPage = unavailable
  await assert.rejects(draw(ctx), { message: 'plugin-task-failed', stage: 'wait-for-result', role: 'writer' })
})

test('a failed observer is distinct from the writer and cannot issue another permit', async t => {
  const ctx = await setup(t)
  await ctx.execute()
  ctx.stats.failRender = true
  await assert.rejects(ctx.inspect(), { message: 'plugin-task-failed', stage: 'observe', role: 'observer' })
  assert.equal(ctx.driver.endpoints.filter(x => x === '/authorize').length, 1)
  assert.equal(ctx.stats.pages, 1)
})
