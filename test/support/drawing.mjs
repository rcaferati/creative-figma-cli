import { readFileSync, writeFileSync } from 'node:fs'
import { temporaryHome } from './home.mjs'
import { join } from 'node:path'
import { simulate } from './driver.mjs'
import { randomUUID } from 'node:crypto'
import { record, paths, initialize } from '../../src/local.mjs'
import { start } from '../../src/session.mjs'
import { run } from '../../src/main.mjs'
import { parse } from '../../src/commands.mjs'
import { preview, verifiedRead } from '../../src/plan.mjs'
import { apply, prepareExplore, review } from '../../src/explore.mjs'

// Use the same cross-page starting points for the revision, promotion and
// resident tests. Only the in-memory editor can receive these fixture grants.
export async function multiDraft({ root, input, runtime, figma }) {
  if (runtime.driver.document !== figma) throw Error('fixture-required')
  const second = figma.root.children[1].children[0]
  Object.assign(second, { width: 12, height: 8, exportAsync: figma.currentPage.children[0].exportAsync })
  const { title, page, recipe, options } = input
  const { plan, digest } = await prepareExplore(root, {
    'native-only': true, title, page, recipe, options: JSON.stringify(options), sources: '1:2,2:2'
  }, runtime)
  const operation = plan.operation
  return apply(root, operation, recipe, () => ({ operation, approve: digest }), runtime)
}

// Exercise an ordinary recipe outside the package. Its code is staged only
// for the writer. The plugin mock attaches new shapes to the operator's page
// first, as Desktop does, so the test catches a missing factory wrapper.
export async function drawTwin(figma, page, options) {
  const frames = []
  for (const name of ['One', 'Two']) {
    const frame = figma.createFrame()
    const text = figma.createText()
    if (frame.parent.id !== page.id || text.parent.id !== page.id) throw Error('wrong initial parent')
    frame.name = name
    text.characters = options.caption + name
    frame.appendChild(text)
    frames.push(frame)
  }
  if (options.reverse) page.appendChild(frames[0])
  return frames
}

export function editor(figma) {
  const exportPng = figma.currentPage.children[0].exportAsync
  const stats = { pages: 0, renders: 0, failRender: false }
  let next = 0
  function create(type, owner) {
    const node = { id: '3:' + ++next, type, name: type, children: [] }
    Object.defineProperty(node, 'parent', { writable: true, value: owner })
    owner.children.push(node)
    node.appendChild = child => {
      const from = child.parent.children
      from.splice(from.indexOf(child), 1)
      child.parent = node
      node.children.push(child)
    }
    return node
  }
  figma.createPage = () => {
    stats.pages++
    const data = new Map()
    return Object.assign(create('PAGE', figma.root), {
      selection: [], async loadAsync() {}, setPluginData: (k, v) => data.set(k, v), getPluginData: k => data.get(k)
    })
  }
  const shape = type => Object.assign(create(type, figma.currentPage), { x: 0, y: 0, width: 12, height: 8 })
  figma.createText = () => Object.assign(shape('TEXT'), { hasMissingFont: false, characters: '' })
  figma.createFrame = () => Object.assign(shape('FRAME'), {
    async exportAsync(options) {
      stats.renders++
      if (stats.failRender) throw Error('render unavailable')
      return exportPng.call(this, options)
    }
  })
  return stats
}

// The simulated editor has no Desktop file key. Model two distinct
// documents by pinning the same read records to different file hashes.
export function pinRead(root, id, documentHash) {
  const { record:original, data } = verifiedRead(root, id, ['index','layers','sources'])
  return record(paths(root), { ...original, id:randomUUID(), documentHash }, { data }).id
}

export async function setup(t, options = {}) {
  const { root, cleanup } = temporaryHome('cf-draw-')
  initialize(root)
  const scripts = []
  const driver = simulate(root, {
    beforeDispatch() {
      const source = readFileSync(join(root, 'bridge', 'code.js'), 'utf8')
      scripts.push({ writer: source.includes('drawTwin'), createsPage: source.includes('figma.createPage(') })
    },
    fetch: options.fetch
  })
  const figma = driver.document
  figma.fileKey = undefined
  const stats = editor(figma)
  if (options.blank) {
    figma.root.children.splice(1)
    figma.currentPage.children.length = 0
    figma.currentPage.selection.length = 0
    figma.currentPage.name = 'Page 1'
  }
  const runtime = { driver, number: 0, codeFromEditor: async () => driver.code }
  const cli = (...args) => run(parse(args), {
    root, driver, number: 0, launch: job => start(job, { root, driver, number: 0 })
  })
  t.after(async () => {
    try { await cli('end-reads') } catch {}
    await Promise.all(driver.plugins)
    cleanup()
  })
  const title = figma.root.name
  const target = ['--title', title]
  await cli('pair', ...target)
  const index = await cli('read', ...target, '--pair-code', driver.code)
  const source = options.blank ? { blank: true } :
    { reference: (await cli('read', figma.currentPage.children[0].id, ...target)).id }
  await cli('end-reads')
  const recipe = join(root, 'drawing.mjs')
  writeFileSync(recipe, 'export ' + drawTwin.toString())
  const input = { title, page: 'Draft 01', index: index.id, ...source, recipe,
    options: { caption: 'Hello ', reverse: !!options.reverse } }
  if (options.documentHash) {
    input.index = pinRead(root, input.index, options.documentHash)
    if (input.reference) input.reference = pinRead(root, input.reference, options.documentHash)
  }
  const { plan, digest } = preview(root, input)
  const operation = plan.operation
  const grant = { operation, approve: digest }
  const dir = join(root, 'operations', operation)
  return { root, driver, figma, runtime, scripts, stats, input, grant, dir,
    execute: () => apply(root, operation, recipe, () => grant, runtime),
    inspect: () => review(root, operation, runtime) }
}
