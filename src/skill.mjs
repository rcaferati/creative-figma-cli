import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync } from 'node:fs'
import { join, parse, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check } from './commands.mjs'
import { privateDir, sameFile, windowsPath, writePrivate } from './private-platform.mjs'

const name = 'creative-figma'
const bundled = fileURLToPath(new URL('../skills/', import.meta.url))
const stat = path => lstatSync(path, { throwIfNoEntry: false })

// Walk each component before descending. Checking only the final directory
// would silently accept a symlink to another agent's skill root.
function requireDirectory(path) {
  let current = parse(path).root
  for (const part of path.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part)
    const entry = stat(current)
    check(!entry?.isSymbolicLink(), 'unsafe-skill-path')
    check(entry?.isDirectory(), 'invalid-skill-directory')
  }
}

function descriptor(root) {
  const directory = join(root, name)
  return { name, directory, path: join(directory, 'SKILL.md') }
}

function contents(path, size) {
  const file = stat(path)
  check(!file?.isSymbolicLink(), 'unsafe-skill-path')
  check(file?.isFile() && (size === undefined || size === file.size), 'skill-conflict')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(fd)
    check(opened.isFile() && sameFile(path, file, fd, opened), 'unsafe-skill-path')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

export function skillCommand(args) {
  check(!args.length || (args.length === 3 && args[0] === 'install' && args[1] === '--dir'), 'unexpected-options')
  const source = descriptor(bundled)
  requireDirectory(source.directory)
  const bytes = contents(source.path)
  if (!args.length) return { ...source, status: 'packaged' }

  const root = args[2]
  check(typeof root === 'string' && root.trim() && !root.startsWith('-') &&
    !/[\x00-\x1f\x7f]/.test(root) && !root.split(/[\\/]/).includes('..'), 'invalid-skill-directory')
  const path = resolve(root)
  if (process.platform === 'win32') windowsPath(path)
  requireDirectory(path)
  const target = descriptor(path)
  if (stat(target.directory)) {
    requireDirectory(target.directory)
    check(contents(target.path, bytes.length).equals(bytes), 'skill-conflict')
    return { ...target, status: 'unchanged' }
  }

  // Claim an entirely new skill. Never merge with an unrelated directory,
  // replace a user's edits or update an agent's global settings.
  if (process.platform === 'win32') {
    // The user-selected skill root need not itself be private. Stage an
    // empty owner-only directory. Windows refuses to replace a directory.
    const tmp = privateDir(join(path, '.creative-figma-' + randomUUID()), true)
    try { renameSync(tmp, target.directory) } catch (error) { rmdirSync(tmp); throw error }
  } else mkdirSync(target.directory, { mode: 0o700 })
  requireDirectory(target.directory)
  writePrivate(target.path, bytes)
  check(contents(target.path, bytes.length).equals(bytes), 'skill-readback-failed')
  return { ...target, status: 'installed' }
}
