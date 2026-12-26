import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { focus, focusFrames, paginate } from '../src/focus.mjs'
import { setup } from './support/drawing.mjs'

const tree = [{ id: '1:1', layers: [
  { id: '1:1', parentId: null, type: 'FRAME', name: 'Index' },
  { id: '1:2', parentId: '1:1', type: 'FRAME', name: 'Header' },
  { id: 'I1:2;2:3', parentId: '1:2', type: 'TEXT', name: 'Title', opacity: 0.75,
    characters: 'Café\u00a0— 8:30', fontName: { family: 'Inter', style: 'Medium' } },
  { id: '1:3', parentId: '1:1', type: 'TEXT', name: 'Title', characters: 'Duplicate' }
] }]

test('the final portion of a combined page and child index stays reachable', () => {
  const list = Array.from({ length: 20000 }, (_, i) => i)
  const last = paginate(list, { offset: '19998' })
  assert.deepEqual(last.items, [19998, 19999])
  assert.equal(last.pagination.nextOffset, null)
})

test('read-only focus walks just the selected branch and keeps text out of summaries', () => {
  const first = focusFrames(tree, { frame: '1:1', limit: '1' })
  assert.deepEqual(first.descendants.map(n => n.name), ['Header'])
  assert.deepEqual(first.pagination, { offset: 0, limit: 1, total: 2, nextOffset: 1 })
  const page = focusFrames(tree, { frame: '1:1', depth: '2', offset: '1' })
  assert.deepEqual(page.descendants.map(n => n.id), ['I1:2;2:3', '1:3'])
  assert.doesNotMatch(JSON.stringify(page), /Café|Duplicate|Medium/)
  assert.equal(page.pagination.nextOffset, null)
  const header = focusFrames(tree, { name: 'Header', depth: '0' })
  assert.equal(header.target.childCount, 1)
  assert.deepEqual(header.descendants, [])
  const { target } = focusFrames(tree, { node: 'I1:2;2:3' })
  assert.equal(target.frame, '1:1')
  assert.deepEqual(target.path, ['1:1', '1:2', 'I1:2;2:3'])
  assert.equal(target.characters, 'Café\u00a0— 8:30')
  assert.equal(target.opacity, 0.75)
  assert.equal(target.fontName.style, 'Medium')
  assert(!Object.hasOwn(target, 'editable'))
})

test('duplicate names need a choice even on a one-item page, and invalid scopes fail closed', () => {
  const result = focusFrames(tree, { name: 'Title', limit: '1' })
  assert.equal(result.ambiguous, true)
  assert.equal(result.target, null)
  assert.equal(result.matches.length, 1)
  assert.equal(result.pagination.total, 2)
  assert.doesNotMatch(JSON.stringify(result), /Café|Duplicate/)
  for (const bad of [{ limit: '101' }, { limit: '0' }, { limit: '3e1' }, { depth: '5' },
    { offset: '-1' }, { offset: '10001' }, { offset: '0.1' }]) {
    assert.throws(() => focusFrames(tree, bad), /invalid-focus-range/)
  }
  assert.throws(() => focusFrames(tree, { frame: '1:2' }), /focus-frame-not-found/)
  assert.throws(() => focusFrames(tree, { name: 'title' }), /focus-target-not-found/)
  assert.throws(() => focusFrames(tree, { node: '1:0' }), /focus-target-not-found/)
  assert.throws(() => focusFrames(tree, { name: 'Title', node: '1:3' }), /conflicting-focus/)
  assert.throws(() => focusFrames(tree, { changed: true }), /revision-required/)
  assert.throws(() => focusFrames([...tree, ...tree], {}), /ambiguous-focus-scope/)
})

test('focus uses the verified operation only, explains locked nodes and hides damaged evidence', async t => {
  const { root, figma, driver, execute, grant } = await setup(t)
  const create = figma.createText
  figma.createText = () => Object.assign(create(), { name: 'Title', opacity: 1, locked: true })
  const operation = grant.operation
  assert.equal(focus(root, { operation }).baseline, null)
  const review = await execute()
  const launches = driver.launches
  const summary = focus(root, { operation })
  assert.equal(summary.baseline, basename(review.directory))
  assert.deepEqual(summary.frames.map(f => f.name), ['One', 'Two'])
  assert.doesNotMatch(JSON.stringify(summary), /Hello/)
  const frame = summary.frames[0].id
  const both = focus(root, { operation, name: 'Title' })
  assert.equal(both.ambiguous, true)
  const selected = focus(root, { operation, name: 'Title', frame })
  assert.equal(selected.target.characters, 'Hello One')
  assert.equal(selected.target.opacity, 1)
  assert.deepEqual(selected.target.editable, [])
  assert.deepEqual(selected.target.blocked, { characters: 'locked-target', opacity: 'locked-target' })
  assert.doesNotMatch(JSON.stringify(selected), /Hello Two/)
  const command = (...args) => spawnSync(process.execPath, [
    join(import.meta.dirname, '../bin/creative-figma'), 'focus', '--operation', operation, ...args
  ], { env: { ...process.env, CREATIVE_FIGMA_HOME: root }, encoding: 'utf8' })
  const cli = command('--name', 'Title', '--frame', frame)
  assert.equal(cli.status, 0)
  assert.deepEqual(JSON.parse(cli.stdout), selected)
  for (const args of [['--changed'], ['--receipt', operation], ['--session', operation],
    ['--name', 'Title', '--name', 'Title'], ['--limit', '9999']]) {
    const refusal = command(...args)
    assert.equal(refusal.status, 1)
    assert.equal(refusal.stdout, '')
    assert.doesNotMatch(refusal.stderr, /Hello|Title/)
  }
  assert.throws(() => focus(root, { operation, frame, node: both.matches[1].id }), /focus-target-not-found/)
  assert.throws(() => focus(root, { operation, changed: true }), /revision-required/)
  appendFileSync(join(review.directory, 'layers.json'), ' ')
  const damaged = focus(root, { operation, node: selected.target.id })
  assert.equal(damaged.status, 'damaged')
  assert.equal(damaged.baseline, null)
  assert.doesNotMatch(JSON.stringify(damaged), /Hello|Title/)
  assert.equal(driver.launches, launches)
})
