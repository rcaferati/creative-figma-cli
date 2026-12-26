import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { check } from './commands.mjs'
import { privateDir, readPrivate, writePrivate } from './private-platform.mjs'

export const validKey = value => typeof value === 'string' && value.toLowerCase() !== 'new' && /^[a-zA-Z0-9]{1,128}$/.test(value)
const marker = 'browser.json'
const exists = path => !!lstatSync(path, { throwIfNoEntry: false })

export function browserHome(root, create = false) {
  if (!create && !exists(join(root, marker))) return
  const base = privateDir(root, create)
  const path = join(base, marker)
  if (!exists(path)) {
    check(create && !readdirSync(base).length, 'separate-browser-home-required')
    writePrivate(path, JSON.stringify({ backend: 'browser', workspace: randomUUID() }), true)
  }
  const { backend, workspace } = JSON.parse(readPrivate(path, 'invalid-browser-home', 512))
  check(backend === 'browser' && typeof workspace === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(workspace) &&
    !exists(join(base, 'bridge')), 'invalid-browser-home')
  const file = join(base, 'target.json')
  const fileKey = exists(file) ? readPrivate(file, 'invalid-browser-home', 128).toString() : undefined
  if (fileKey !== undefined) check(validKey(fileKey), 'invalid-browser-home')
  return { base, workspace, ...(fileKey && { binding: { backend, workspace, fileKey } }) }
}

// Only the exclusive owner may select a new target and only during setup.
// A changed target never changes earlier proposals, even with the same title.
export function bindBrowser(base, key) {
  check(validKey(key), 'invalid-file-key')
  const next = join(base, 'target-' + randomUUID())
  writePrivate(next, key, true)
  renameSync(next, join(base, 'target.json'))
  return browserHome(base).binding
}

export function checkBinding(binding, expected) {
  check(isDeepStrictEqual(binding, expected), 'backend-target-mismatch')
}

export function readiness(binding) {
  return binding ? { backend: 'browser', binding, browserVerified: true } : { desktopReleased: true }
}
