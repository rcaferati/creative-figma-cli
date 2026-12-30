import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isAbsolute, join } from 'node:path'
import { readers } from '../bridge/readers.mjs'
import { runBridge } from '../bridge/runtime.mjs'
import { idleRequests } from '../bridge/idle.mjs'
import { statusPanel } from '../bridge/panel.mjs'
import { check } from './commands.mjs'
import { privateAddress, privateDir, readPrivate, windowsPath, writePrivate } from './private-platform.mjs'

import { browserHome, checkBinding } from './browser-home.mjs'

export { privateDir }
const documentRoute = new AsyncLocalStorage()
export const currentRoute = () => documentRoute.getStore()
export const withRoute = (route, run) => documentRoute.run(route, run)
const delivery = new AsyncLocalStorage()
export function deliverBrowser(binding, stage, ready) {
  return delivery.run({ binding, stage }, ready)
}

export const port = 47859
export const origin = 'http://localhost:' + port
export const manifest = JSON.stringify({
  name: 'Creative Figma Bridge', id: 'creative-figma-bridge-local', api: '1.0.0',
  main: 'code.js', editorType: ['figma'], documentAccess: 'dynamic-page',
  menu: [{ name: 'Read only', command: 'read' }, { name: 'Pair', command: 'pair' }],
  networkAccess: { allowedDomains: ['none'], devAllowedDomains: [origin] }
}, null, 2) + '\n'
export const marker = '// Creative Figma Bridge · managed local build\n'
export const idle = marker + 'figma.closePlugin()\n'

export const digest = data => createHash('sha256').update(data).digest('hex')
export const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
export const stamp = () => new Date().toISOString()

export function read(path) {
  return JSON.parse(readPrivate(path))
}
export function home() {
  const path = process.env.CREATIVE_FIGMA_HOME ?? join(homedir(), '.creative-figma')
  check(isAbsolute(path), 'absolute-home-required')
  return process.platform === 'win32' ? windowsPath(path) : path
}

export function paths(root, create = false) {
  const base = privateDir(root, create)
  const browser = browserHome(base)
  if (browser) {
    check(!create, 'separate-desktop-home-required')
    return { ...browser, socket: privateAddress(base) }
  }
  const bridge = privateDir(join(base, 'bridge'), create)
  const route = currentRoute()
  const socket = route?.base === base ? join(route.directory, 'd-' + digest(route.generation + route.hash).slice(0,40)) : privateAddress(base)
  return { base, socket, code: join(bridge, 'code.js'), manifest: join(bridge, 'manifest.json') }
}

function atomic(path, contents) {
  const tmp = path + '.' + randomUUID()
  writePrivate(tmp, contents)
  try { renameSync(tmp, path) } finally { rmSync(tmp, { force: true }) }
}

// Keep the short, content-free history even after the resident exits.
// Only owners that actually defer shutdown create an evidence file.
export function idleRecorder(base, owner) {
  check(uuid(owner), 'invalid-resident')
  const holds = []
  return ({ at, held, detail, checkAt }) => {
    holds.push({ at, held, detail, checkAt })
    const dir = privateDir(join(base, 'idle'), true)
    atomic(join(dir, owner + '.json'), JSON.stringify({ resident:owner, holds }, null, 2) + '\n')
  }
}

function readManaged(path) {
  return readPrivate(path, 'unsafe-bridge-file').toString('utf8')
}

export function initialize(root, { preserve = false } = {}) {
  const p = paths(root, true)
  // Guided setup can fill in a missing file, never reset a staged plugin.
  // Inspect both paths first, including dangling links. Exclusive creation
  // keeps a file that appeared after inspection out of the overwrite path.
  if (preserve) {
    const hasManifest = lstatSync(p.manifest, { throwIfNoEntry: false })
    const hasCode = lstatSync(p.code, { throwIfNoEntry: false })
    if (hasManifest) check(readManaged(p.manifest) === manifest, 'different-manifest')
    if (hasCode) {
      const current = readManaged(p.code)
      check(current.startsWith(marker), 'different-plugin')
      check(current === idle, 'bridge-not-idle')
    }
    if (!hasCode) writePrivate(p.code, idle)
    if (!hasManifest) writePrivate(p.manifest, manifest)
    return { initialized: true, manifest: ready(root).manifest,
      bridge: hasManifest && hasCode ? 'existing' : hasManifest || hasCode ? 'repaired' : 'created' }
  }
  if (existsSync(p.manifest)) check(readManaged(p.manifest) === manifest, 'different-manifest')
  if (existsSync(p.code)) check(readManaged(p.code).startsWith(marker), 'different-plugin')
  atomic(p.code, idle)
  atomic(p.manifest, manifest)
  return { initialized: true, manifest: p.manifest, registration: 'manual' }
}

// Only an operation running inside the owner of the exact staged author
// build can open its local baselines. An unrelated CLI still sees busy.
const authorOwner = new AsyncLocalStorage()
export function stageAuthor(p, entry) {
  const reset = stageEntry(p, entry)
  if (p.binding) return { reset, run: fn => fn() }
  const pin = { path: p.code, bytes: marker + entry }
  return { reset, assertCurrent:reset.assertCurrent, run: fn => authorOwner.run(pin, fn) }
}

// Local proposals consume immutable read receipts only. A live operation
// still requires the exact idle file or the current owner's pinned build.
export function receiptPaths(root) {
  if (browserHome(root)) {
    const p = paths(root)
    check(p.binding, 'browser-target-required')
    return p
  }
  check(existsSync(join(root, 'bridge', 'manifest.json')), 'init-required')
  const p = paths(root)
  check(readManaged(p.manifest) === manifest, 'different-manifest')
  return p
}

export function ready(root) {
  const p = receiptPaths(root)
  if (p.binding) return p
  const pin = authorOwner.getStore()
  const route = currentRoute()
  const code = readManaged(p.code)
  if (route?.base === p.base) check(digest(code) === route.build, 'bridge-changed')
  else check(code === (pin?.path === p.code ? pin.bytes : idle), 'bridge-not-idle')
  return p
}

export function stage(p, job) {
  return stageEntry(p, '(' + runBridge.toString() + ')(figma,' +
    JSON.stringify(job).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') +
    ',' + readers(p.binding).observe + ',' + idleRequests.toString() +
    (p.binding ? ',undefined,transport' : job.persistent ? ',' + statusPanel : '') + ')\n')
}

export function stageEntry(p, entry) {
  if (p.binding) {
    const current = delivery.getStore()
    checkBinding(current?.binding, p.binding)
    return current.stage(entry)
  }
  const source = marker + entry
  check(readManaged(p.code) === idle, 'bridge-not-idle')
  atomic(p.code, source)
  let active = true
  function reset() {
    if (!active) return
    check(readManaged(p.code) === source, 'bridge-changed')
    atomic(p.code, idle)
    active = false
  }
  reset.assertCurrent = () => {
    check(active && readManaged(p.code) === source && readManaged(p.manifest) === manifest, 'bridge-changed')
  }
  return reset
}

export function record(p, evidence, { data, png }) {
  check(typeof evidence.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(evidence.id),
    'invalid-receipt')
  const base = privateDir(join(p.base, 'reads'), true)
  const path = join(base, evidence.id)
  mkdirSync(path, { mode: 0o700 })
  try {
    const files = {}
    function save(name, bytes) {
      const file = join(path, name)
      writePrivate(file, bytes)
      const hash = digest(bytes)
      check(digest(readPrivate(file)) === hash, 'evidence-readback-failed')
      files[name] = { sha256: hash, bytes: Buffer.byteLength(bytes) }
    }
    save('data.json', JSON.stringify(data) + '\n')
    if (png) save('render.png', png)
    const receipt = { ...evidence, files }
    writePrivate(join(path, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n')
    return { ...receipt, directory: path, count: (data.children ?? data.texts ?? data.layers ?? data.sources).length }
  } catch (error) {
    rmSync(path, { recursive: true, force: true })
    throw error
  }
}
