// Cache executable code only. Each probe and dispatch gets a fresh process.
// Keep binaries out of the checkout and never invoke the shell to build them.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sourceFile = new URL('background.swift', import.meta.url)

// Compiler stderr and file paths stay local to the helper. The adapter can
// distinguish a missing SDK from a timed-out compiler without exposing them.
const diagnostic = (code, message = code) => Object.assign(new Error(message), { code })

async function toolchain(signal) {
  const locate = async (...args) => (await exec('/usr/bin/xcrun', args, { signal, timeout: 10000 })).stdout.trim()
  const [compiler, sdk] = await Promise.all([
    locate('--find', 'swiftc'),
    locate('--sdk', 'macosx', '--show-sdk-path')
  ])
  const identity = (path) => {
    const info = statSync(path)
    return [path, info.dev, info.ino, info.size, info.mtimeMs]
  }
  return { compiler, sdk, version: [identity(compiler), identity(sdk), process.arch, release()] }
}

function privateEntry(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (stat.uid !== process.getuid() || stat.mode & 0o077 || !(directory ? stat.isDirectory() : stat.isFile()))
    throw diagnostic('swift-cache-unsafe', 'Unsafe Swift helper cache entry')
  return stat
}

export async function compiledHelper({
  source = sourceFile,
  cache = join(tmpdir(), 'creative-figma-swift-' + process.getuid()),
  resolveToolchain = toolchain,
  compile = exec,
  signal
} = {}) {
  signal?.throwIfAborted()
  const bytes = readFileSync(source)
  let tools
  try { tools = await resolveToolchain(signal) }
  catch {
    signal?.throwIfAborted()
    throw diagnostic('swift-toolchain-unavailable')
  }
  signal?.throwIfAborted()
  const { compiler, sdk, version } = tools
  const key = digest(JSON.stringify(['v1', digest(bytes), compiler, sdk, version]))
  const index = join(cache, key + '.sha256')
  mkdirSync(cache, { recursive: true, mode: 0o700 })
  privateEntry(cache, true)
  const binary = (hash) => join(cache, key + '-' + hash)
  const valid = (hash) => {
    if (!/^[0-9a-f]{64}$/.test(hash)) return false
    const stat = privateEntry(binary(hash))
    return stat && stat.mode & 0o100 && digest(readFileSync(binary(hash))) === hash
  }
  let hash = privateEntry(index) && readFileSync(index, 'utf8')
  let buildMs = 0
  const hit = valid(hash)
  if (!hit) {
    const start = performance.now()
    const build = mkdtempSync(join(cache, 'build-'))
    try {
      const input = join(build, 'background.swift')
      const output = join(build, 'helper')
      writeFileSync(input, bytes, { flag: 'wx', mode: 0o600 })
      // A fresh SDK module cache can take over a minute on a busy Mac.
      // This deadline only covers compilation, before any editor access.
      try {
        await compile(compiler, [
          '-sdk', sdk, '-module-cache-path', join(cache, 'modules'), input, '-o', output
        ], { signal, timeout: 180000 })
      } catch (error) {
        signal?.throwIfAborted()
        throw diagnostic(error?.killed || error?.code === 'ETIMEDOUT' ? 'swift-build-timeout' : 'swift-build-failed')
      }
      signal?.throwIfAborted()
      chmodSync(output, 0o700)
      hash = digest(readFileSync(output))
      // Publish the complete executable before its digest. Concurrent builds
      // can only publish a complete pair for this source and toolchain.
      writeFileSync(join(build, 'checksum'), hash, { flag: 'wx', mode: 0o600 })
      renameSync(output, binary(hash))
      renameSync(join(build, 'checksum'), index)
      buildMs = Math.round(performance.now() - start)
    } finally {
      rmSync(build, { recursive: true, force: true })
    }
  }
  return {
    cache: hit ? 'hit' : 'built',
    key,
    buildMs,
    executable() {
      // Pin the exact bytes checked at health time through final dispatch.
      if (!privateEntry(cache, true) || !valid(hash) || !bytes.equals(readFileSync(source)))
        throw Error('Swift helper or source changed. Run a fresh background check.')
      return binary(hash)
    }
  }
}
