import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { describeLayout, layoutEligibility } from '../src/layout-plan.mjs'

function layer(id, parent, type, x, y, width, height) {
  const origin = parent?.absoluteBoundingBox ?? { x: 0, y: 0 }
  return { id, parentId: parent?.id ?? null, name: type + ' ' + id, type,
    x, y, width, height, layoutSizingHorizontal: 'FIXED',
    ...(type === 'FRAME' && { layoutMode: 'NONE' }),
    visible: true, rotation: 0, locked: false, isMask: false, opacity: 1,
    absoluteBoundingBox: { x: origin.x + x, y: origin.y + y, width, height },
    relativeTransform: [[1, 0, x], [0, 1, y]] }
}

function draft() {
  const root = layer('1:1', null, 'FRAME', -300, 100, 200, 140)
  const panel = layer('1:2', root, 'FRAME', 5, 10, 160, 100)
  const title = layer('1:3', panel, 'TEXT', 6, 8, 118, 24)
  const button = layer('1:4', panel, 'RECTANGLE', 20, 50, 130, 30)
  const layers = [root, panel, title, button]
  const base = { data: { frames: [{ id: root.id, layers }] } }
  const index = new Map(layers.map(n => [n.id, n]))
  const edit = (target, property, value) => ({ frame: root.id, node: target.id, property, value })
  return { base, root, panel, title, button, edit, eligibility: n => layoutEligibility(root.id, index, n) }
}

test('a three-pixel adjustment binds the full target branch, independently of siblings', () => {
  const { base, title, panel, root, button, edit } = draft()
  const raw = edit(title, 'y', title.y + 3)
  const [change] = describeLayout(base, [raw])
  assert.deepEqual(change, { ...raw, type: 'TEXT', name: title.name, before: 8,
    path: [title.id, panel.id, root.id],
    dependencies: createHash('sha256').update(JSON.stringify([title, panel, root])).digest('hex') })
  assert.equal(title.y, 8)
  button.name = 'Independent'
  assert.deepEqual(describeLayout(base, [raw]), [change])
  panel.name = 'Changed owner'
  assert.notEqual(describeLayout(base, [raw])[0].dependencies, change.dependencies)
})

test('a two-frame shell can assign 19 widths and 10 offsets in one ordered proposal', () => {
  const frames = [], edits = []
  for (const [id, count] of [[1, 10], [2, 9]]) {
    const root = layer(id + ':1', null, 'FRAME', 800 * id, 0, 720, 500)
    const layers = [root]
    frames.push({ id: root.id, layers })
    for (let i = 0; i < count; i++) {
      const strip = layer(id + ':' + (i + 2), root, 'FRAME', 24, i * 45, 672, 40)
      layers.push(strip)
      const ref = { frame: root.id, node: strip.id }
      edits.push({ ...ref, property: 'width', value: 660 })
      if (i < 5) edits.push({ ...ref, property: 'x', value: 30 })
    }
  }
  const base = { data: { frames } }
  const snapshot = structuredClone(base)
  const plan = describeLayout(base, edits)
  assert.equal(plan.length, 29)
  assert.equal(new Set(plan.map(e => e.node)).size, 19)
  assert.deepEqual(plan.map(({ frame, node, property, value }) => ({ frame, node, property, value })), edits)
  assert.deepEqual(base, snapshot)
})

test('final bounds combine x, y and width in either order and preserve local coordinates', () => {
  const { base, button, edit } = draft()
  const moves = [edit(button, 'x', 60), edit(button, 'y', 70), edit(button, 'width', 100)]
  assert.deepEqual(describeLayout(base, moves).reverse(), describeLayout(base, moves.toReversed()))
  assert.throws(() => describeLayout(base, moves.slice(0, 2)), /target-exceeds-frame/)
  assert.throws(() => describeLayout(base, [...moves.slice(0, 2), edit(button, 'width', 101)]), /target-exceeds-frame/)
  assert.throws(() => describeLayout(base, [edit(button, 'y', 71)]), /target-exceeds-frame/)
})

test('movement of an intact nested frame permits no concurrent changes in its subtree', () => {
  const { base, panel, title, root, edit, eligibility } = draft()
  assert.deepEqual(eligibility(panel).editable, ['x', 'y', 'name'])
  assert.equal(eligibility(panel).blocked.width, 'unsafe-width')
  assert.deepEqual(eligibility(root).editable, [])
  const group = edit(panel, 'y', 13)
  assert.equal(describeLayout(base, [group])[0].before, 10)
  const child = edit(title, 'x', 7)
  for (const pair of [[group, child], [child, group]]) {
    assert.throws(() => describeLayout(base, pair), /overlapping-targets/)
  }
  assert.throws(() => describeLayout(base, [edit(panel, 'width', 165)]), /unsafe-width/)
})

test('legacy characters and opacity retain the single-property planner and overlap checks', () => {
  const { base, panel, title, edit, root } = draft()
  const single = (source, input) => {
    assert.equal(source, base)
    if (input.value === '') throw Error('invalid-edit-value')
    return { ...input, path: [title.id, panel.id, root.id], dependencies: 'from-legacy' }
  }
  const text = edit(title, 'characters', 'New title')
  const opacity = edit(title, 'opacity', 0.5)
  const mixed = describeLayout(base, [text, edit(title, 'x', 12), opacity], single)
  assert.deepEqual([mixed[0], mixed[2]], [single(base, text), single(base, opacity)])
  assert.throws(() => describeLayout(base, [edit(panel, 'x', 10), text], single), /overlapping-targets/)
  assert.throws(() => describeLayout(base, [{ ...text, value: '' }], single), /invalid-edit-value/)
})

test('malformed, duplicate, stale and extra assignments are rejected before dispatch', () => {
  const { base, button, edit } = draft()
  const input = edit(button, 'x', 15)
  for (const bad of [null, {}, [], Array(65).fill(input), [null], [undefined], [{ ...input, before: 20 }],
    [{ ...input, frame: 123 }], [{ ...input, property: 'locked' }], [{ ...input, node: '9:9' }],
    [{ ...input, frame: '1:2' }], [input, { ...input, value: 16 }]]) {
    assert.throws(() => describeLayout(base, bad), /invalid-edit|unsupported-edit|wrong-frame|duplicate-edit/)
  }
  for (const value of [null, '3', -1, Infinity, NaN, 1e7, 20, 20 + 1e-9]) {
    assert.throws(() => describeLayout(base, [{ ...input, value }]), /invalid-edit-value|unchanged-value/)
  }
  assert.throws(() => describeLayout(base, [edit(button, 'width', 0)]), /invalid-edit-value/)
  for (const raw of [input, edit(button, 'width', 0.01), edit(button, 'y', 10.1)]) {
    const [proposal] = describeLayout(base, [raw])
    assert.equal(proposal.value, Math.fround(raw.value))
    assert.deepEqual(describeLayout(base, [{ ...raw, value: proposal.value }]), [proposal])
  }
})

test('focus and planning reject identical unsafe targets, bindings and owning branches', () => {
  for (const [key, patch, property] of [
    ['root', { locked: true }, 'x'], ['panel', { layoutMode: 'VERTICAL' }, 'x'],
    ['panel', { visible: false }, 'y'], ['button', { opacity: 0 }, 'y'],
    ['button', { rotation: 5 }, 'x'], ['panel', { relativeTransform: [[1, 0.2, 0], [0, 1, 0]] }, 'y'],
    ['button', { isMask: true }, 'x'], ['title', { fontName: 'MIXED' }, 'y'],
    ['title', { fontSize: 'MIXED' }, 'x'], ['title', { type: 'INSTANCE' }, 'x'],
    ['button', { boundVariables: { width: { id: 'variable' } } }, 'width'],
    ['button', { layoutSizingHorizontal: 'FILL' }, 'width'], ['button', { height: 0 }, 'x'],
    ['button', { boundVariables: { x: {} } }, 'x'], ['button', { parentId: '1:4' }, 'x'],
    ['button', { parentId: '99:99' }, 'x']
  ]) {
    const d = draft()
    Object.assign(d[key], patch)
    const target = key === 'title' ? d.title : d.button
    const { editable, blocked } = d.eligibility(target)
    assert(!editable.includes(property))
    assert(blocked[property])
    assert.throws(() => describeLayout(d.base, [d.edit(target, property, 16)]), { message: blocked[property] })
  }
})
