import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { waitForFonts } from '../bridge/font-readiness.mjs'
import { readers } from '../bridge/readers.mjs'
import { fontFields, fontTimeout } from '../src/font-diagnostics.mjs'
import { fixture } from '../examples/last-light/fixture.mjs'

function clock(timeoutMs, onSleep = () => {}) {
  let time = 0
  const delays = []
  const sleep = async ms => {
    time += ms
    delays.push(ms)
    onSleep(delays.length)
  }
  const wait = (read, guard) => waitForFonts(read, { now: () => time, sleep, guard, timeoutMs })
  return { wait, delays }
}

const pending = { id: '3:1', type: 'TEXT', hasMissingFont: true,
  fontName: { family: 'Newsreader', style: 'Italic' }, characters: 'Private text' }

test('a healthy text layer is read once and persistent flags respect the exact remaining budget', async () => {
  const { wait, delays } = clock(30000)
  let reads = 0
  await wait(() => { reads++; return [{ ...pending, hasMissingFont: false }] })
  assert.equal(reads, 1)
  assert.deepEqual(delays, [])
  await assert.rejects(wait(() => [pending]), e => {
    assert.equal(e.message, 'browser-font-unavailable')
    assert.deepEqual(e.missingFonts, { layers: 1, faces: [pending.fontName], truncated: false, waitedMs: 30000 })
    return true
  })
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 5000, 5000, 5000, 5000, 2250])
  const shorter = clock(310)
  await assert.rejects(shorter.wait(() => [pending]), /font-unavailable/)
  assert.deepEqual(shorter.delays, [250, 60])
})

test('mixed text reports only bounded, deduplicated candidate faces and affected layers', async () => {
  const segments = ['Regular', 'Italic', 'Regular', 'Bad\nName'].map(style =>
    ({ fontName: { family: 'Newsreader', style }, characters: 'Secret' }))
  const mixed = { ...pending, fontName: 'MIXED', segments }
  const { wait, delays } = clock(0)
  await assert.rejects(wait(() => [mixed, mixed]), error => {
    const diag = fontFields(error)
    assert.deepEqual(diag.missingFonts, { layers: 1, waitedMs: 0, truncated: true,
      faces: [{ family: 'Newsreader', style: 'Regular' }, pending.fontName] })
    assert(!JSON.stringify(diag).includes('Secret'))
    return true
  })
  assert.deepEqual(delays, [])
  await assert.rejects(wait(() => Array.from({ length: 14 }, (_, i) =>
    ({ ...pending, id: '3:' + i, fontName: { family: 'Family ' + i, style: 'Regular' } }))), e =>
    e.missingFonts.layers === 14 && e.missingFonts.truncated && e.missingFonts.faces.length === 12)
})

test('font settings and diagnostics reject malformed data across the browser boundary', () => {
  for (const value of ['0', '1', '30000']) assert.equal(fontTimeout(value), Number(value))
  for (const value of ['', '-2', '30001', 'Infinity', '3s', '0.5']) {
    assert.throws(() => fontTimeout(value), /invalid-font-timeout/)
  }
  const diagnostic = { layers: 1, waitedMs: 0, faces: [pending.fontName], truncated: false }
  for (const bad of [{ layers: 0 }, { waitedMs: -1 }, { faces: [{ family: '\u202e', style: 'x' }] },
    { faces: [null] }, { faces: Array(13).fill(pending.fontName) }]) {
    assert.deepEqual(fontFields({ missingFonts: { ...diagnostic, ...bad } }), {})
  }
  assert.deepEqual(fontFields({ missingFonts: { ...diagnostic, characters: 'x' } }), { missingFonts: diagnostic })
})

test('a new missing layer, changed face or edited content interrupts the wait', async () => {
  const other = { ...pending, id: '3:2', hasMissingFont: false }
  for (const change of [{ hasMissingFont: true }, { fontName: 'MIXED' }, { characters: 'edited' }, { id: '3:3' }]) {
    const { wait } = clock(30000)
    let reads = 0
    await assert.rejects(wait(() => [pending, ++reads === 1 ? other : { ...other, ...change }]), /stale-baseline/)
    assert.equal(reads, 2)
  }
})

test('browser readers wait before export and preserve native scopes, links and view guards', async () => {
  for (const request of [{ kind: 'layers', target: '1:2' }, { kind: 'render', target: '1:2' },
    { kind: 'render', target: '1:2', native: true }, { kind: 'sources', targets: ['1:2', '1:4'], native: true }]) {
    const figma = fixture()
    const frame = figma.currentPage.children[0], title = frame.children[0]
    title.hasMissingFont = true
    let exports = 0
    const original = frame.exportAsync
    frame.exportAsync = async function () {
      assert.equal(title.hasMissingFont, false)
      exports++
      return original.call(this)
    }
    const { wait, delays } = clock(5000, i => { if (i === 2) title.hasMissingFont = false })
    const read = runInNewContext(readers(true).observe, { transport: { fonts: wait } })
    const data = await read(figma, request)
    const layers = data.layers ?? data.sources[0].layers
    assert.equal(layers[1].hasMissingFont, false)
    if (request.native) assert.equal(layers[2].mainComponentId, figma.currentPage.children[1].id)
    assert.deepEqual(delays, [250, 500])
    assert.equal(exports, request.kind === 'render' ? 1 : 0)
  }
})

test('unrelated reads never stall and a changed view or source cannot become the new baseline', async () => {
  for (const drift of ['view', 'label']) {
    const figma = fixture()
    const title = figma.currentPage.children[0].children[0]
    title.hasMissingFont = true
    const { wait, delays } = clock(5000, () => {
      title.hasMissingFont = false
      if (drift === 'view') figma.viewport.zoom++
      else title.characters += '!'
    })
    const read = runInNewContext(readers(true).observe, { transport: { fonts: wait } })
    await read(figma, { kind: 'index' })
    await read(figma, { kind: 'text', target: '1:2' })
    await read(figma, { kind: 'layers', target: '2:2' })
    assert.deepEqual(delays, [])
    await assert.rejects(read(figma, { kind: 'sources', targets: ['1:2', '2:2'] }),
      drift === 'view' ? /view changed/ : /stale-baseline/)
    assert.deepEqual(delays, [250])
  }
})
