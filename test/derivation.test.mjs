import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { apply, prepareExplore, review } from '../src/explore.mjs'
import { resolveRecipe } from '../src/onboarding.mjs'
import { focus } from '../src/focus.mjs'
import { digest } from '../src/local.mjs'
import { inspect } from '../src/journal.mjs'
import { reconcileOperation } from '../src/recovery.mjs'
import { setup } from './support/drawing.mjs'

const read = (report, file) => JSON.parse(readFileSync(join(report.directory, file)))
const authorizationRequests = d => d.driver.endpoints.filter(path => path === '/authorize').length

// Supply only the missing native clone method for the fixture's text and
// frame nodes. Like the editor, start each copy beside the original. The
// writer must move it to the new draft without disturbing its old siblings.
function enableCloning(figma, source, calls) {
  function duplicate(node) {
    const copy = node.type === 'TEXT' ? figma.createText() : figma.createFrame()
    for (const key of ['name', 'x', 'y', 'width', 'height', 'characters']) {
      if (key in node) copy[key] = node[key]
    }
    for (const child of node.children) copy.appendChild(duplicate(child))
    return copy
  }
  source.clone = () => {
    calls.push(source.id)
    const copy = duplicate(source)
    source.parent.appendChild(copy)
    return copy
  }
}

async function compose(api) {
  const frame = api.createFrame()
  frame.name = 'New composition'
  frame.width = 36
  const title = api.cloneIn(frame, api.sourceIds[0])
  title.x = 4
  const source = await api.getNodeByIdAsync(api.sourceIds[1])
  if (source.clone !== undefined) throw Error('unprotected source')
  const panel = api.cloneIn(frame, source)
  panel.x = 20
  return [frame]
}

async function prepareRounds(t, options) {
  const d = await setup(t, options)
  const { root, figma, runtime, input: { title, recipe } } = d
  const first = await d.execute()
  const proposal = await prepareExplore(root, {
    title, recipe, page: 'Draft 02', 'from-node': '1:2',
    options: JSON.stringify({ caption: 'Second ' })
  }, runtime)
  const operation = proposal.plan.operation
  const second = await apply(root, operation, recipe, () => ({ operation, approve: proposal.digest }), runtime)
  const a = (await figma.getNodeByIdAsync(first.frames[0].id)).children[0]
  const b = await figma.getNodeByIdAsync(second.frames[1].id)
  const calls = []
  enableCloning(figma, a, calls)
  enableCloning(figma, b, calls)
  writeFileSync(recipe, 'export ' + compose.toString())
  const input = { title, recipe, page: 'Draft 03', derive: true, sources: [a.id, b.id].join(',') }
  const { plan, digest } = await prepareExplore(root, input, runtime)
  const grant = { operation: plan.operation, approve: digest }
  const execute = (permission = grant, host = runtime) =>
    apply(root, plan.operation, recipe, () => permission, host)
  return { ...d, first, second, a, b, calls, plan, execute }
}

test('a fresh round derives a nested text and a full frame from two earlier verified rounds', async t => {
  const d = await prepareRounds(t)
  const { root, figma, runtime, first, second, plan, a, b, calls } = d
  const count = figma.root.children.length
  const originals = () => JSON.stringify([figma.currentPage, figma.viewport, figma.root.children.slice(0, count)])
  const before = originals()
  assert.equal(plan.derive, true)
  assert.deepEqual(plan.sources.map(s => s.target), [a.id, b.id])
  await assert.rejects(d.execute(d.grant), /independent-approval-required/)
  assert.equal(authorizationRequests(d), 2)
  assert.deepEqual(calls, [])
  const third = await d.execute()
  assert.equal(third.referenceUnchanged, true)
  assert.equal(figma.root.children.length, count + 1)
  assert.equal(originals(), before)
  assert.deepEqual(calls, [a.id, b.id])
  const frame = await figma.getNodeByIdAsync(third.frames[0].id)
  const [title, panel] = frame.children
  assert.equal(title.characters, 'Hello One')
  assert.equal(panel.children[0].characters, 'Second Two')
  assert.equal(title.x, 4)
  assert.equal(panel.x, 20)
  assert.notEqual(title.id, a.id)
  assert.notEqual(panel.id, b.id)
  assert.notEqual(panel.children[0].id, b.children[0].id)
  const claims = [
    { source: a.id, copy: title.id, parent: frame.id, frame: frame.id },
    { source: b.id, copy: panel.id, parent: frame.id, frame: frame.id }
  ]
  const verified = read(third, 'verified.json')
  assert.deepEqual(verified.derivations, claims.map((claim, i) => ({ ...claim, layers: i + 1 })))
  const proof = read(third, 'derivation.json')
  assert.deepEqual(proof, [
    { ...claims[0], mapping: [{ source: a.id, copy: title.id }] },
    { ...claims[1], mapping: [
      { source: b.id, copy: panel.id }, { source: b.children[0].id, copy: panel.children[0].id }
    ] }
  ])
  const selected = focus(root, { operation: third.operation, node: panel.children[0].id })
  assert.deepEqual(selected.target.origin, { source: b.children[0].id, sourceRoot: b.id, copyRoot: panel.id })
  for (const original of [first, second, third]) {
    const checked = await review(root, original.operation, runtime)
    assert.equal(checked.status, 'verified')
    assert.equal(inspect(root, original.operation).status, 'verified')
    assert.deepEqual(read(checked, 'layers.json'), read(original, 'layers.json'))
    if (original === third) assert.deepEqual(read(checked, 'derivation.json'), proof)
  }
  assert.equal(originals(), before)
  assert.deepEqual(calls, [a.id, b.id])
  assert.equal(authorizationRequests(d), 3)
  // Recognition of later verified rounds must never admit arbitrary extra pages.
  figma.createPage().name = 'Unregistered'
  await assert.rejects(review(root, first.operation, runtime), /index-changed/)
})

test('even a rehashed but false descendant mapping invalidates the journal and earlier round extension', async t => {
  const d = await prepareRounds(t)
  const third = await d.execute()
  const mapping = read(third, 'derivation.json')
  mapping[1].mapping[1].source = d.a.id
  const bytes = JSON.stringify(mapping)
  writeFileSync(join(third.directory, 'derivation.json'), bytes)
  const report = read(third, 'verified.json')
  report.files['derivation.json'] = { sha256: digest(bytes), bytes: Buffer.byteLength(bytes) }
  writeFileSync(join(third.directory, 'verified.json'), JSON.stringify(report))
  assert.equal(inspect(d.root, third.operation).status, 'damaged')
  await assert.rejects(review(d.root, d.first.operation, d.runtime), /index-changed/)
  assert.equal(authorizationRequests(d), 3)
})

test('locking an ancestor prevents a native proposal, before any grant or placement', async t => {
  const d = await prepareRounds(t)
  d.a.parent.locked = true
  const { title, recipe } = d.input
  const input = { title, recipe, page: 'New proposal', derive: true, sources: [d.a.id, d.b.id].join(',') }
  await assert.rejects(prepareExplore(d.root, input, d.runtime), /locked-target/)
  await assert.rejects(d.execute(), /reference-changed/)
  assert.equal(inspect(d.root, d.plan.operation).issued, false)
  assert.deepEqual(d.calls, [])
})

test('the installed stack-sources recipe places editable sections in source order', async t => {
  const d = await prepareRounds(t)
  const create = d.figma.createFrame
  d.figma.createFrame = () => Object.assign(create(), {
    resize(width, height) { this.width = width; this.height = height }
  })
  const input = { title: d.input.title, recipe: 'stack-sources', page: 'Sections', derive: true,
    sources: [d.b.id, d.a.id].join(',') }
  const { plan, digest } = await prepareExplore(d.root, input, d.runtime)
  const result = await apply(d.root, plan.operation, resolveRecipe(input.recipe),
    () => ({ operation: plan.operation, approve: digest }), d.runtime)
  assert.deepEqual(result.derivations.map(record => record.source), [d.b.id, d.a.id])
  const frame = await d.figma.getNodeByIdAsync(result.frames[0].id)
  assert.deepEqual(frame.children.map(node => [node.x, node.y]), [[32, 32], [32, 64]])
  assert.deepEqual([frame.width, frame.height], [76, 104])
})

test('native copies require an explicit source set and matching evidence', async t => {
  const d = await setup(t)
  const { title, page, recipe, index, reference } = d.input
  const input = { title, page, recipe, derive: true }
  const before = d.driver.launches
  for (const mode of [{ blank: true }, { 'from-node': '1:2' }, { index, reference }]) {
    await assert.rejects(prepareExplore(d.root, { ...input, ...mode }, d.runtime), /invalid-reference-mode/)
  }
  assert.equal(d.driver.launches, before)
  const ordinary = await prepareExplore(d.root, { title, page, recipe, sources: '1:2,2:2' }, d.runtime)
  const receipts = { index: ordinary.plan.index, reference: ordinary.plan.reference }
  await assert.rejects(prepareExplore(d.root, { ...input, ...receipts }, d.runtime), /invalid-reference-mode/)
  assert.equal(authorizationRequests(d), 0)
})

test('drift inside the second source blocks a derived round before any clone or grant', async t => {
  const d = await prepareRounds(t)
  d.b.children[0].characters += '!'
  const before = JSON.stringify(d.figma.root)
  await assert.rejects(d.execute(), /reference-changed/)
  assert.equal(inspect(d.root, d.plan.operation).issued, false)
  assert.equal(JSON.stringify(d.figma.root), before)
  assert.deepEqual(d.calls, [])
})

test('an altered nested copy fails independent inspection and recovery never issues a new grant', async t => {
  const d = await prepareRounds(t)
  const { root, plan, runtime, figma, b } = d
  const interrupted = { ...runtime, codeFromEditor: async role => {
    if (role === 'observer') {
      const [, panel] = figma.root.children.at(-1).children[0].children
      panel.children[0].characters = 'Incorrect duplicate'
    }
    return d.driver.code
  } }
  await assert.rejects(d.execute(undefined, interrupted),
    e => e.message === 'created-unverified' && e.cause?.message === 'copy-layer-mismatch')
  assert.equal(inspect(root, plan.operation).status, 'created-unverified')
  assert.equal(b.children[0].characters, 'Second Two')
  const result = await reconcileOperation(root, plan.operation, runtime)
  assert.equal(result.status, 'created-unverified')
  assert.equal(authorizationRequests(d), 3)
  assert.deepEqual(d.calls, [d.a.id, b.id])
})

test('an interrupted confirmation recovers the native mappings without running the recipe again', async t => {
  let interrupt = false
  const d = await prepareRounds(t, { fetch(url, options, driver) {
    if (interrupt && url.endsWith('/complete')) {
      interrupt = false
      driver.takeover()
      throw Error('lost confirmation')
    }
  } })
  interrupt = true
  await assert.rejects(d.execute(), /write-unresolved/)
  const before = JSON.stringify(d.figma.root)
  const report = await reconcileOperation(d.root, d.plan.operation, d.runtime)
  assert.equal(report.status, 'verified')
  assert.equal(report.acknowledged, false)
  const proof = read(report, 'derivation.json')
  assert.deepEqual(proof.map(claim => claim.source), [d.a.id, d.b.id])
  assert.deepEqual(proof.map(claim => claim.mapping.length), [1, 2])
  const checked = await review(d.root, d.plan.operation, d.runtime)
  assert.deepEqual(read(checked, 'derivation.json'), proof)
  assert.equal(JSON.stringify(d.figma.root), before)
  assert.equal(authorizationRequests(d), 3)
  assert.deepEqual(d.calls, [d.a.id, d.b.id])
})
