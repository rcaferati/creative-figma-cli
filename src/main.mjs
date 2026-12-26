import { fork } from 'node:child_process'
import { readPrivate } from './private-platform.mjs'
import { join } from 'node:path'
import { platform } from 'node:os'
import * as desktop from '../desktop/mac.mjs'
import { check, validate, sessionControl } from './commands.mjs'
import { home, initialize, ready, paths, digest } from './local.mjs'
import { listen } from './receiver.mjs'
import { reuse, reason } from './socket.mjs'
import { browserHome } from './browser-home.mjs'
import { maxFontWait } from './font-diagnostics.mjs'
import { browserRequest, browserStatus } from './browser-client.mjs'
import { checkSetup } from './setup.mjs'
import { pairingBusy } from './pair-readiness.mjs'

function worker(job) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./worker.mjs', import.meta.url), [], {
      execArgv: [], windowsHide: true, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    const timeout = setTimeout(() => {
      child.disconnect()
      reject(new Error('worker-timeout'))
    }, 230000)
    child.once('message', reply => {
      clearTimeout(timeout)
      child.unref()
      if (reply.error) reject(new Error(reply.error))
      else resolve(reply.result)
    })
    child.once('error', error => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('disconnect', () => {
      clearTimeout(timeout)
      reject(new Error('worker-disconnected'))
    })
    child.send(job)
  })
}

export async function run(job, {
  root = home(), driver = desktop, launch = worker, number
} = {}) {
  validate(job)
  const browser = browserHome(root)
  if (browser) {
    check(!job.backgroundKey && !job.code, 'unexpected-options')
    check(!['init', 'setup'].includes(job.action), 'explicit-browser-setup-required')
    if (job.action === 'health') return browserStatus(root, job.target)
    check(browser.binding, 'browser-target-required')
    if (job.target?.fileKey) check(job.target.fileKey === browser.binding.fileKey, 'document-mismatch')
  }
  if (job.action === 'init' || job.action === 'setup') {
    const lock = await listen((_req, res) => res.writeHead(403).end(), number)
    let held = true
    try {
      const local = initialize(root, { preserve: job.action === 'setup' })
      if (job.action === 'init') return local
      // Exclude staged tasks throughout import. Hand off to the ordinary
      // probe only after the menu and the local files have been rechecked.
      return await checkSetup(local, job.target, driver, async target => {
        await lock.close()
        held = false
        return run({ action: 'probe', target }, { root, driver, launch, number })
      }, () => check(ready(root).manifest === local.manifest, 'different-manifest'), job.autoImport)
    } finally { if (held) await lock.close() }
  }
  if (job.action === 'health') {
    const key = job.backgroundKey ?? job.target?.fileKey
    if (key) {
      const { residentHealth } = await import('./document.mjs')
      const result = await residentHealth(root, job.target.title, key)
      if (result) return { platform:platform(), ...result }
      let localPaths
      try { localPaths = paths(root) } catch (error) { if (error.code !== 'ENOENT') throw error }
      const active = localPaths && await reuse(localPaths.socket, job)
      if (active) return { platform:platform(), ...active }
    }
    let local, manifest
    try {
      manifest = ready(root).manifest
      local = 'initialized'
    } catch (error) { local = reason(error) }
    const result = await driver.health(job.backgroundKey ? { ...job.target, backgroundKey: job.backgroundKey } : job.target)
    return { platform: platform(), local, manifest, desktop: result,
      ...(key && manifest && !result.ready && pairingBusy(result.reason) && {
        userActionRequired:false,
        next:'Leave the editor alone. The intended keyed command handles a temporary busy editor automatically. Do not ask the user to switch apps, change pages or close a menu.'
      }),
      ready: !!job.target && result.ready === true && !!manifest, identityVerified: false }
  }
  if (job.action === 'probe' && !browser && job.target.fileKey) {
    const { withDocument } = await import('./document.mjs')
    const warm = await withDocument(root, { title:job.target.title, backgroundKey:job.target.fileKey,
      optional:true }, {}, async () => ({ binding:'paired-instance', verified:true,
      contentRead:false, documentWrites:0, desktopReleased:true }))
    if (warm) return warm
  }
  if (sessionControl(job.action) || ['read', 'end-reads'].includes(job.action)) {
    let socket
    try { socket = paths(root).socket } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    // Only an absent listener permits trying the other socket. A refusal,
    // timeout or interrupted request must never trigger fallback or launch.
    if (sessionControl(job.action)) {
      const limits = { timeout: 45000 }
      const response = socket && (await reuse(socket, job, limits) ?? await reuse(socket + '.a', job, limits))
      check(response, 'session-unavailable')
      return response
    }
    const limits = browser && !job.code && ['layers', 'sources', 'render'].includes(job.request?.kind)
      ? { timeout: 42000 + maxFontWait } : undefined
    const response = socket && await reuse(socket, job, limits)
    if (response) return response
    check(job.session === undefined, 'reader-session-unavailable')
    if (job.action === 'end-reads') return { ended: false }
    if (job.target.fileKey && !job.code) {
      const { browserDocument, observeDocument } = await import('./document.mjs')
      if (!browser || await browserDocument(root)) {
        const result = await observeDocument(root, { title:job.target.title, optional:true },
          { backgroundKey:job.target.fileKey }, { action:'observe', target:job.target, request:job.request })
        if (result) return result
      }
    }
    check(job.target.fileKey && !job.code, 'pairing-required')
  }
  ready(root)
  return browser ? browserRequest(root, { action: 'reader', job }) : launch(job)
}

// No document payload on a control socket. Return small text and indexes
// inline only after checking the receipt against the local bytes.
export function present(result) {
  const info = result.files?.['data.json']
  if (!info || info.bytes > 32768 || !['index', 'children', 'text'].includes(result.request.kind)) return result
  const bytes = readPrivate(join(result.directory, 'data.json'))
  check(digest(bytes) === info.sha256, 'readback-mismatch')
  return { ...result, data: JSON.parse(bytes) }
}
