import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { observe } from '../bridge/observe.mjs'
import { fixture } from '../examples/last-light/fixture.mjs'
import { verify } from '../src/verify.mjs'

const run = runInNewContext('(' + observe.toString() + ')')
const read = async (figma, request) => JSON.parse(JSON.stringify(await run(figma, request)))
const sources = { kind: 'sources', targets: ['1:2', '1:4', '2:2'], native: true }
const render = { kind: 'render', target: '1:2', native: true }

test('native source and render evidence agree and resolve each distinct instance twice', async () => {
  const figma = fixture()
  const [poster, component] = figma.currentPage.children
  const [title, mark] = poster.children
  title.autoRename = true
  let calls = 0
  mark.getMainComponentAsync = async () => { calls++; return component }
  const before = JSON.stringify(figma)
  const { data } = verify(sources, await read(figma, sources))
  assert.equal(calls, 2)
  const [first, second] = data.sources
  assert.equal(first.layers[1].autoRename, true)
  assert.equal(first.layers[2].mainComponentId, component.id)
  assert.deepEqual(first.layers[2].overrides, mark.overrides)
  assert.deepEqual(first.layers[2], { ...second.layers[0], parentId: poster.id })
  const result = verify(render, await read(figma, render))
  assert.equal(calls, 4)
  assert.deepEqual(result.data.layers, first.layers)
  assert.ok(result.png.length)
  assert.equal(JSON.stringify(figma), before)
  for (const request of [sources, render]) {
    const legacy = { ...request }
    delete legacy.native
    const wire = await read(figma, legacy)
    const { data } = verify(legacy, wire)
    const layers = data.layers || data.sources[0].layers
    assert.equal('autoRename' in layers[1], false)
    assert.equal('mainComponentId' in layers[2], false)
    assert.equal(calls, 4)
    assert.throws(() => verify(request, wire), /component link/)
  }
})

test('native evidence distinguishes an unavailable link from missing or malformed metadata', async () => {
  const figma = fixture()
  const mark = figma.currentPage.children[0].children[1]
  mark.getMainComponentAsync = async () => null
  for (const request of [{ ...sources, targets: ['1:2', '2:2'] }, render]) {
    const data = await read(figma, request)
    verify(request, data)
    const layers = result => result.layers || result.sources[0].layers
    assert.equal(layers(data)[2].mainComponentId, null)
    const legacy = { ...request }
    delete legacy.native
    assert.throws(() => verify(legacy, data))
    for (const change of [
      ([, , mark]) => { delete mark.mainComponentId },
      ([, , mark]) => { mark.mainComponentId = 'I1:2;3:4' },
      ([, , mark]) => { mark.mainComponentId = '1:3' },
      ([, , mark]) => { delete mark.overrides },
      ([, , mark]) => { mark.overrides[0].overriddenFields = [false] },
      ([poster]) => { poster.mainComponentId = null },
      ([poster]) => { poster.autoRename = true },
      ([, title]) => { title.autoRename = false },
      ([, title]) => { title.overrides = [] }
    ]) {
      const bad = structuredClone(data)
      change(layers(bad))
      assert.throws(() => verify(request, bad))
    }
    if (request.kind === 'sources') {
      layers(data)[2].mainComponentId = '2:2'
      assert.throws(() => verify(request, data), /component target/)
    }
  }
  for (const link of [undefined, { id: 'wrong' }, { id: '1:9', removed: true }]) {
    mark.getMainComponentAsync = async () => link
    await assert.rejects(read(figma, sources), /component link/)
  }
})

test('native lookups recheck the full source set and operator view after each pass', async () => {
  for (const pass of [1, 2]) {
    for (const change of [
      figma => { figma.root.children[1].name += '!' },
      figma => { figma.root.children[1].children[0].children[0].characters += '!' },
      (figma, title) => { title.removed = true },
      (figma, title) => { title.autoRename = true },
      (figma, title, mark) => { mark.overrides[0].overriddenFields.push('name') },
      figma => { figma.viewport.zoom += 0.25 }
    ]) {
      const figma = fixture()
      const [poster, component] = figma.currentPage.children
      const [title, mark] = poster.children
      let calls = 0
      mark.getMainComponentAsync = async () => {
        if (++calls === pass) change(figma, title, mark)
        return component
      }
      await assert.rejects(read(figma, sources), /changed|moved/)
      assert.equal(calls, pass)
    }
  }
})

test('render brackets PNG export with independent component resolution', async () => {
  const figma = fixture()
  const [poster] = figma.currentPage.children
  const original = poster.exportAsync.bind(poster)
  poster.exportAsync = async () => {
    poster.children[1].getMainComponentAsync = async () => null
    return original()
  }
  await assert.rejects(read(figma, render), /component changed/)
})

test('only sources and render accept the explicit native flag', async () => {
  for (const request of [
    { ...render, native: false }, { ...sources, native: 'true' }, { kind: 'index', native: true },
    ...['text', 'layers', 'children'].map(kind => ({ kind, target: '1:2', native: true }))
  ]) {
    await assert.rejects(read(fixture(), request), /read scope/)
    assert.throws(() => verify(request, { kind: request.kind }), /native scope/)
  }
})
