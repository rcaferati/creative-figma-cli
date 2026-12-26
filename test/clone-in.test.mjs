import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { derivationTools } from '../bridge/derive.mjs'
import { observe } from '../bridge/observe.mjs'
import { fixture } from '../examples/last-light/fixture.mjs'

// Exercise the same self-contained function that will run in the writer.
// These handles model attachment and identity only. Nothing paints or exports.
const tools = runInNewContext('(' + derivationTools.toString() + ')')
function appendChild(node) {
  if (node.parent) node.parent.children = node.parent.children.filter(child => child !== node)
  this.children.push(node)
  node.parent = this
}
async function setup(targets = ['1:3']) {
  const figma = fixture()
  const read = () => observe(figma, { kind: 'sources', native: true, targets })
  const before = { reference: await read(), index: await observe(figma, { kind: 'index' }) }
  let sequence = 0
  const fresh = () => '3:' + ++sequence
  const page = { type: 'PAGE', id: fresh(), parent: figma.root, children: [], appendChild }
  figma.root.children.push(page)
  const frame = { type: 'FRAME', id: fresh(), children: [], appendChild }
  page.appendChild(frame)
  const owned = new Set([frame])
  const refs = new Map()
  const originals = []
  const clones = []
  function duplicate(node) {
    const result = { ...node, id: fresh(), remove() {
      this.parent.children = this.parent.children.filter(child => child !== this)
      this.removed = true
    } }
    if (node.children) {
      result.children = []
      result.appendChild = appendChild
      for (const child of node.children) result.appendChild(duplicate(child))
    }
    return result
  }
  for (const id of targets) {
    const source = await figma.getNodeByIdAsync(id)
    source.clone = () => {
      const copy = duplicate(source)
      clones.push(copy)
      appendChild.call(source.parent, copy)
      return copy
    }
    originals.push(source)
    refs.set(id, Object.freeze({ id }))
  }
  const currentDraft = () => { if (page.removed) throw Error('wrong-draft') }
  return { ...tools(figma, page, before, currentDraft, owned, refs),
    frame, page, owned, refs, originals, clones, figma, before, read }
}

test('native placements keep ordered provenance, fresh descendants, original pages and selection', async () => {
  const s = await setup(['1:2', '2:3'])
  const selected = s.figma.currentPage.selection.slice()
  const poster = s.cloneIn(s.page, s.refs.get('1:2'))
  poster.x = 960
  const title = s.cloneIn(s.frame, '2:3')
  const repeat = s.cloneIn(s.frame, '2:3')
  repeat.y = 200
  assert.ok(s.owned.has(poster.children[1].children[0]))
  assert.equal(poster.children[1].type, 'INSTANCE')
  assert.equal(title.characters, 'First Frost')
  assert.notEqual(title.id, repeat.id)
  assert.deepEqual(JSON.parse(JSON.stringify(s.finish([s.frame, poster]))), [
    { source: '1:2', copy: poster.id, parent: s.page.id, frame: poster.id },
    { source: '2:3', copy: title.id, parent: s.frame.id, frame: s.frame.id },
    { source: '2:3', copy: repeat.id, parent: s.frame.id, frame: s.frame.id }
  ])
  assert.deepEqual(await s.read(), s.before.reference)
  assert.deepEqual(s.figma.currentPage.selection, selected)
})

test('only exact pins and retained read-only views can be cloned into owned draft containers', async () => {
  for (const bad of [
    s => s.cloneIn(s.frame, '1:4'),
    s => s.cloneIn(s.frame, { id: '1:3' }),
    s => s.cloneIn(s.frame, s.originals[0]),
    s => s.cloneIn(s.originals[0].parent, '1:3'),
    s => s.cloneIn(s.page, '1:3'),
    s => { s.frame.locked = true; s.cloneIn(s.frame, '1:3') },
    s => { s.page.removed = true; s.cloneIn(s.frame, '1:3') },
    s => { s.frame.parent = null; s.cloneIn(s.frame, '1:3') }
  ]) {
    const s = await setup()
    assert.throws(() => bad(s), /invalid-derivation|wrong-draft|locked-target/)
    assert.equal(s.clones.length, 0)
    assert.throws(() => s.cloneIn(s.frame, '1:3'), /invalid-derivation/)
  }
})

test('rename, reorder, replacement, content and lock drift block before the first clone', async () => {
  for (const change of [
    source => { source.parent.name += ' changed' },
    source => { source.parent.children.reverse() },
    source => { source.parent.children[0] = { ...source, id: '98:7', parent: source.parent } },
    source => { source.characters = 'Updated' },
    source => { source.parent.locked = true }
  ]) {
    const s = await setup()
    change(s.originals[0])
    assert.throws(() => s.cloneIn(s.frame, '1:3'), /stale-source|locked-target/)
    assert.equal(s.clones.length, 0)
  }
})

test('completion checks membership, parent chain, descendants and source stability again', async () => {
  for (const change of [
    (s, copy) => { copy.children[0].id = '99:1' },
    (s, copy) => { copy.children[0].characters += '!' },
    (s, copy) => { copy.children[0].x += 20 },
    (s, copy) => { copy.name = 'Renamed' },
    (s, copy) => { s.owned.delete(copy.children[0]) },
    (s, copy) => { copy.children[0].remove() },
    (s, copy) => { s.page.appendChild(copy) },
    (s, copy) => { copy.remove() },
    s => { s.owned.delete(s.frame) },
    s => { s.originals[0].children[0].characters += '?' },
    s => { s.frame.locked = true },
    s => { s.page.children = [] }
  ]) {
    const s = await setup(['2:2'])
    const copy = s.cloneIn(s.frame, '2:2')
    change(s, copy)
    assert.throws(() => s.finish([s.frame]), /placement-failed|stale-source|locked-target|wrong-draft/)
  }
  const s = await setup(['1:3', '2:3'])
  s.cloneIn(s.frame, '2:3')
  assert.throws(() => s.finish([s.frame]), /invalid-derivation/)
  s.cloneIn(s.frame, '1:3')
  assert.throws(() => s.finish([]), /invalid-derivation/)
})

test('placing into a copied subtree is forbidden and a caught refusal prevents completion', async () => {
  const s = await setup(['2:2'])
  const copy = s.cloneIn(s.frame, '2:2')
  assert.throws(() => s.cloneIn(copy, '2:2'), /wrong-draft/)
  assert.throws(() => s.finish([s.frame]), /invalid-derivation/)
  assert.equal(s.clones.length, 1)
})

test('synchronous failed placement removes only the positively identified unchanged clone', async () => {
  for (const after of [false, true]) {
    const s = await setup()
    s.frame.appendChild = function (copy) {
      if (after) appendChild.call(this, copy)
      throw Error('host refused')
    }
    assert.throws(() => s.cloneIn(s.frame, '1:3'), /placement-failed/)
    assert.equal(s.clones[0].removed, true)
    assert.equal(s.frame.children.length, 0)
    assert.deepEqual(await s.read(), s.before.reference)
    assert.throws(() => s.finish([s.frame]), /invalid-derivation/)
  }
})

test('a contaminated clone or an existing node returned as a clone is never deleted', async () => {
  const s = await setup()
  s.frame.appendChild = function (copy) {
    appendChild.call(this, copy)
    copy.characters = 'Other work'
    throw Error('unknown outcome')
  }
  assert.throws(() => s.cloneIn(s.frame, '1:3'), /placement-uncertain/)
  assert.equal(s.frame.children[0].characters, 'Other work')
  const other = await setup()
  const source = other.originals[0]
  let removed = false
  source.clone = () => source
  source.remove = () => { removed = true }
  assert.throws(() => other.cloneIn(other.frame, '1:3'), /placement-uncertain/)
  assert.equal(removed, false)
  assert.equal(other.frame.children.length, 0)
  assert.deepEqual(await other.read(), other.before.reference)
})

test('a 129th placement is refused before creating a node', async () => {
  const s = await setup()
  for (let i = 0; i < 128; i++) s.cloneIn(s.frame, '1:3')
  assert.equal(s.finish([s.frame]).length, 128)
  assert.throws(() => s.cloneIn(s.frame, '1:3'), /invalid-derivation/)
  assert.equal(s.clones.length, 128)
})
