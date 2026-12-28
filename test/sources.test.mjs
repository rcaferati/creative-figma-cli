import assert from 'node:assert/strict'
import test from 'node:test'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setup } from './support/drawing.mjs'
import { parse, validate } from '../src/commands.mjs'
import { apply, prepareExplore } from '../src/explore.mjs'
import { focusReceipt } from '../src/focus-receipt.mjs'
import { focus } from '../src/focus.mjs'
import { loadPlan, preview } from '../src/plan.mjs'
import { inspect } from '../src/journal.mjs'
import { reconcileOperation } from '../src/recovery.mjs'
import { digest } from '../src/local.mjs'
import { run } from '../src/main.mjs'
import { start } from '../src/session.mjs'

const target = ['--title', 'Last Light']
const sources = '1:3,2:3'
const options = d => ({ 'native-only': true, title: d.input.title, page: d.input.page, recipe: d.input.recipe, sources })

test('only bounded, ordered sets of distinct IDs are accepted at both CLI and socket', async t => {
  const valid = parse(['read', ...target, '--sources', sources])
  assert.deepEqual(valid.request, { kind: 'sources', targets: ['1:3', '2:3'] })
  for (const bad of ['', '1:3,', '1:3,1:3', '1:2,text', '1:3,,2:3',
    Array.from({length: 17}, (_, i) => '1:' + i).join(',')]) {
    assert.throws(() => parse(['read', ...target, '--sources', bad]), /invalid-source-list/)
  }
  for (const extra of [['--scope', 'render'], ['1:3'], ['--sources', '2:3']]) {
    assert.throws(() => parse(['read', ...target, '--sources', sources, ...extra]))
  }
  for (const bad of [{ targets: [] }, { targets: ['1:2', '1:2'] }, { script: '' }, { target: '2:2' }]) {
    assert.throws(() => validate({ ...valid, request: { ...valid.request, ...bad } }), /invalid-read-scope/)
  }
  const d = await setup(t)
  const count = d.driver.launches
  for (const conflict of [{ 'from-node': '1:2' }, { blank: true }, { index: d.input.index }, { sources: '1:2,1:2' }]) {
    await assert.rejects(prepareExplore(d.root, { ...options(d), ...conflict }, d.runtime), /invalid-(reference-mode|source-list)/)
  }
  assert.equal(d.driver.launches, count)
})

test('one persistent reader discovers another page, focuses locally and supplies a single cross-page proposal', async t => {
  const d = await setup(t)
  const { root, driver, figma, runtime } = d
  const before = JSON.stringify([figma.currentPage, figma.viewport, figma.root])
  const cli = (...args) => run(parse(args), { ...runtime, root, launch: job => start(job, { ...runtime, root }) })
  const count = driver.launches
  const active = () => driver.endpoints.filter(p => p === '/result').length
  await cli('pair', ...target, '--persistent')
  const index = await cli('read', ...target, '--pair-code', driver.code)
  const handle = ['--session', index.session]
  try {
    const page = focusReceipt(root, { receipt: index.id, name: 'Approved' }).target
    const list = await cli('read', ...target, ...handle, page.id, '--scope', 'children')
    const frame = focusReceipt(root, { receipt: list.id, name: 'Previous event' }).target
    const config = join(root, 'config.json')
    writeFileSync(config, JSON.stringify({ title: d.input.title, aliases: { previous: frame.id, cover: '1:2' } }))
    const tree = await cli('read', ...handle, '--config', config, '--sources', 'cover,previous')
    assert.equal(tree.count, 2)
    const calls = active()
    const ambiguous = focusReceipt(root, { receipt: tree.id, name: 'Title', limit: '1' })
    assert.equal(ambiguous.ambiguous, true)
    assert.equal(ambiguous.pagination.total, 2)
    assert.equal(ambiguous.target, null)
    const other = focusReceipt(root, { receipt: tree.id, name: 'Title', frame: frame.id })
    assert.equal(other.target.characters, 'First Frost')
    assert.equal(other.target.source.path[0].id, page.id)
    assert(!('editable' in other.target))
    assert.equal(active(), calls)
    const selected = await cli('read', ...target, ...handle, '--sources', sources)
    assert.equal(selected.session, index.session)
    assert.equal(selected.documentWrites, 0)
    assert.equal(selected.desktopReleased, true)
    const overview = focusReceipt(root, { receipt: selected.id })
    assert.deepEqual(overview.frames.map(f => f.pageId), ['1:1', '2:1'])
    const overlap = await cli('read', ...target, ...handle, '--sources', '1:2,1:3')
    assert.equal(focusReceipt(root, { receipt: overlap.id }).frames.length, 2)
    assert.throws(() => focusReceipt(root, { receipt: overlap.id, node: '1:3' }), /ambiguous-focus-scope/)
    assert.equal(focusReceipt(root, { receipt: overlap.id, frame: '1:3' }).target.characters, 'Last Light')
    await cli('end-reads', ...handle)
    const input = { ...d.input, index: index.id, reference: selected.id }
    const { plan } = preview(root, input)
    assert.deepEqual(plan.sources.map(s => s.target), ['1:3', '2:3'])
    assert.deepEqual(plan.sources.map(s => s.sha256), overview.frames.map(f => f.sha256))
    assert.equal(plan.sources[1].path.length, 3)
    assert.equal(loadPlan(root, plan.operation).reference.sources.length, 2)
    assert.throws(() => preview(root, { ...input, index: d.input.index }), /unrelated-reference/)
    assert.throws(() => preview(root, { ...input, title: 'Another file' }), /unrelated-reference/)
    assert.throws(() => preview(root, { ...input, reference: list.id }), /invalid-reference/)
    assert.equal(driver.launches, count + 1)
    assert.equal(driver.endpoints.includes('/authorize'), false)
    assert.equal(JSON.stringify([figma.currentPage, figma.viewport, figma.root]), before)
    appendFileSync(join(selected.directory, 'data.json'), ' ')
    assert.throws(() => loadPlan(root, plan.operation), /invalid-reference/)
    assert.throws(() => focusReceipt(root, { receipt: selected.id }), /invalid-reference/)
  } finally { await cli('end-reads') }
})

test('a trusted recipe receives ordered protected inputs and the fresh review checks both', async t => {
  const d = await setup(t)
  writeFileSync(d.input.recipe, `export async function draw(api) {
    if (!Object.isFrozen(api.sourceIds)) throw Error('mutable order')
    const result = api.createFrame()
    for (const id of api.sourceIds) {
      const source = await api.getNodeByIdAsync(id)
      if (source.clone !== undefined) throw Error('unprotected')
      const label = api.createText()
      label.characters = source.characters
      result.appendChild(label)
    }
    return [result]
  }`)
  const { plan, digest } = await prepareExplore(d.root, { ...options(d), sources: '2:3,1:3' }, d.runtime)
  const operation = plan.operation
  assert.equal(plan.referenceId, '2:3')
  assert.deepEqual(plan.sources.map(s => s.target), ['2:3', '1:3'])
  assert.equal(d.stats.pages, 0)
  const execute = grant => apply(d.root, operation, d.input.recipe, () => grant, d.runtime)
  await assert.rejects(execute(d.grant), /independent-approval-required/)
  const result = await execute({ operation, approve: digest })
  assert.equal(result.referenceUnchanged, true)
  assert.deepEqual(focus(d.root, { operation }).sources,
    { receipt: plan.reference, sha256: plan.referenceHash, targets: ['2:3', '1:3'] })
  const { frames } = JSON.parse(readFileSync(join(result.directory, 'layers.json')))
  assert.deepEqual(frames[0].layers.slice(1).map(n => n.characters), ['First Frost', 'Last Light'])
  await assert.rejects(execute({ operation, approve: digest }), /operation-already-used/)
  assert.equal(d.driver.endpoints.filter(path => path === '/authorize').length, 1)
})

test('a full set of long instance IDs fits the reader request and response envelopes', async t => {
  const { root, runtime, figma, driver } = await setup(t)
  const ids = Array.from({ length: 16 }, (_, i) => 'I2:' + i + ';1:2'.repeat(125))
  const parent = figma.currentPage
  for (const id of ids) parent.children.push({ id, parent, type: 'RECTANGLE', name: 'Instance detail' })
  const cli = (...args) => run(parse(args), { ...runtime, root, launch: job => start(job, { ...runtime, root }) })
  await cli('pair', ...target)
  await cli('read', ...target, '--pair-code', driver.code)
  const set = await cli('read', ...target, '--sources', ids.join(','))
  assert.deepEqual(set.request.targets, ids)
  assert.equal(set.count, 16)
  assert.equal(set.reused, true)
  await cli('end-reads')
})

for (const change of ['content', 'ancestor', 'sibling-order', 'missing']) {
  test('stale secondary source refused before issuance · ' + change, async t => {
    const d = await setup(t)
    const { plan, digest } = await prepareExplore(d.root, options(d), d.runtime)
    const frame = d.figma.root.children[1].children[0]
    if (change === 'content') frame.children[0].characters = 'Changed'
    if (change === 'ancestor') frame.name = 'Moved'
    if (change === 'sibling-order') frame.children.unshift({ id: '2:9', type: 'RECTANGLE' })
    if (change === 'missing') frame.children.length = 0
    const operation = plan.operation
    await assert.rejects(apply(d.root, operation, d.input.recipe, () => ({ operation, approve: digest }), d.runtime),
      /reference-changed|plugin-task-failed/)
    assert.equal(d.stats.pages, 0)
    assert.equal(inspect(d.root, operation).issued, false)
  })
}

test('an omitted or reordered source in a rewritten plan cannot override receipt order', async t => {
  const d = await setup(t)
  const { plan } = await prepareExplore(d.root, options(d), d.runtime)
  const file = join(d.root, 'operations', plan.operation, 'plan.json')
  for (const pins of [undefined, plan.sources.slice(0, 1), plan.sources.slice().reverse()]) {
    const revised = { ...plan, sources: pins }
    writeFileSync(file, JSON.stringify({ plan: revised, digest: digest(JSON.stringify(revised)) }))
    assert.throws(() => loadPlan(d.root, plan.operation), /reference-changed/)
  }
  assert.equal(existsSync(join(d.root, 'operations', plan.operation, 'issued.json')), false)
})

test('source drift between host authorization and the last check prevents creation', async t => {
  const d = await setup(t, { fetch(url, opts, driver) {
    if (url.endsWith('/authorize')) driver.document.root.children[1].children[0].name = 'Renamed'
  } })
  const { plan, digest } = await prepareExplore(d.root, options(d), d.runtime)
  const operation = plan.operation
  await assert.rejects(apply(d.root, operation, d.input.recipe, () => ({ operation, approve: digest }), d.runtime),
    e => e.message === 'write-unresolved' && e.operationFailure.reason === 'stale-baseline')
  assert.equal(d.stats.pages, 0)
  assert.equal(inspect(d.root, operation).issued, true)
  assert.equal(d.driver.endpoints.filter(path => path === '/authorize').length, 1)
})

test('secondary drift at independent observation hides the result until read-only recovery', async t => {
  const d = await setup(t)
  const { plan, digest } = await prepareExplore(d.root, options(d), d.runtime)
  const operation = plan.operation
  const frame = d.figma.root.children[1].children[0]
  const name = frame.name
  const runtime = { ...d.runtime, codeFromEditor: async role => {
    if (role === 'observer') frame.name = 'Unexpected'
    return d.driver.code
  } }
  await assert.rejects(apply(d.root, operation, d.input.recipe, () => ({ operation, approve: digest }), runtime),
    e => e.message === 'created-unverified' && e.operationFailure.reason === 'reference-changed')
  assert.equal(focus(d.root, { operation }).baseline, null)
  frame.name = name
  const result = await reconcileOperation(d.root, operation, d.runtime)
  assert.equal(result.status, 'verified')
  assert.equal(focus(d.root, { operation }).sources.receipt, plan.reference)
  assert.equal(d.stats.pages, 1)
  assert.equal(d.driver.endpoints.filter(path => path === '/authorize').length, 1)
})
