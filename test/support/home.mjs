import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { privateDir } from '../../src/private-platform.mjs'

// A temporary directory can inherit an unrelated Windows ACL. Give the
// production initializer an absent child so it can create a private home.
export function temporaryHome(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  try { return { root: privateDir(join(dir, 'home'), true), cleanup } }
  catch (error) { cleanup(); throw error }
}

// Only synthetic files. Add a second reader to the owner-only fixture
// (the local SYSTEM SID on Windows), then test that access is refused.
export function extraReader(path, enabled) {
  if (process.platform !== 'win32') return chmodSync(path, enabled ? 0o644 : 0o600)
  const args = enabled ? ['/grant', '*S-1-5-18:R'] : ['/remove:g', '*S-1-5-18']
  execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [path, ...args], {
    windowsHide: true, timeout: 10000
  })
}
