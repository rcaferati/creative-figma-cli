import { revalidateRoute } from './pool.mjs'
import { progress } from './availability.mjs'
import { yieldReader } from './routing.mjs'
import { fork } from 'node:child_process'
import { readPrivate } from './private-platform.mjs'
import { join } from 'node:path'
import { platform } from 'node:os'
import * as desktop from '../desktop/mac.mjs'
import { check, validate, sessionControl } from './commands.mjs'
import { currentRoute, home, initialize, ready, paths, digest } from './local.mjs'
import { listen } from './receiver.mjs'
import { reuse, reason } from './socket.mjs'
import { browserHome } from './browser-home.mjs'
import { taskTimeout } from './task-budget.mjs'
import { browserRequest, browserStatus } from './browser-client.mjs'
import { registrationHints } from './desktop-home.mjs'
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
    child.on('message', reply => {
      if (progress(reply)) return
      clearTimeout(timeout)
      child.unref()
      if (reply.error) reject(Object.assign(new Error(reply.error),{navigation:reply.navigation}))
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
    child.send(currentRoute() ? { route:currentRoute(), job } : job)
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
    if (job.action === 'setup') driver.registration?.(root)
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
    let registration
    try { registration = driver.registration?.(root) }
    catch (error) {
      const code = reason(error)
      return { platform:platform(), local, manifest, ready:false, identityVerified:false,
        desktop:{ ready:false, reason:code }, next:registrationHints[code] }
    }
    const result = await driver.health(key && driver.routeHealth ? { title:job.target.title, backgroundKey:key } :
      job.backgroundKey ? { ...job.target, backgroundKey:job.backgroundKey } : job.target)
    if (registration === 'missing' && result.registered) {
      return { platform:platform(), local, manifest, ready:false, identityVerified:false,
        desktop:{ ready:false, reason:'bridge-registration-unverified' }, next:registrationHints['bridge-registration-unverified'] }
    }
    return { platform: platform(), local, manifest, desktop: result, ...(registration && { registration }),
      ...(key && manifest && !result.ready && driver.routeHealth &&
        ['inactive-target-required','tab-unavailable'].includes(result.reason) && {
          userActionRequired:false,
          next:'Use the intended keyed command directly. The launcher checks whether a covered background route is safe. Never ask to switch tabs, cancel another project or change connectors.'
        }),
      ...(key && manifest && !result.ready && pairingBusy(result.reason) && {
        userActionRequired:false,
        next:'Leave the editor alone. The intended keyed command handles a temporary busy editor automatically. Do not ask the user to switch apps, change pages or close a menu.'
      }),
      ...(key && manifest && result.reason === 'editor-off-space' && {
        userActionRequired:false, queued:false,
        next:'The keyed command waits for a reachable editor before pairing. A tab on another desktop can still report its key without running a new plugin. Leave windows and desktops alone. Do not force a handshake.'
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
    const limits = ['layers', 'sources', 'render'].includes(job.request?.kind)
      ? { timeout: taskTimeout } : undefined
    let response
    try { response = socket && await reuse(socket, job, limits) }
    catch (error) {
      if (browser || job.action !== 'read' || !job.target.fileKey || job.code || job.session) throw error
      if (reason(error) === 'reader-target-mismatch') {
        if (currentRoute() || !await yieldReader(root,job.target.title,job.target.fileKey,{driver})) throw error
      } else {
        // The old reader had already been paired. Discard partial bytes,
        // never resume a Pair command or a caller-pinned session.
        if (!currentRoute() || !(['reader-disconnected','bridge-disconnected','session-reconnecting'].includes(reason(error)) ||
            ['ECONNRESET','EPIPE'].includes(error.code))) throw error
        const owner = await revalidateRoute(root,job.target.fileKey)
        if (owner) {
          check(owner.role === 'reader','resident-mismatch')
          response = await reuse(socket,job,limits)
          check(response && response.session === owner.session && response.documentHash === digest(job.target.fileKey),'reader-disconnected')
        }
        // Only an absent registration permits the normal keyed cold path.
      }
    }
    if (response) return response
    check(job.session === undefined, 'reader-session-unavailable')
    if (job.action === 'end-reads') return { ended: false }
    if (job.target.fileKey && !job.code) {
      const { browserDocument, observeDocument } = await import('./document.mjs')
      if (!browser || await browserDocument(root)) {
        const result = await observeDocument(root, { title:job.target.title, optional:true },
          { driver, backgroundKey:job.target.fileKey, routeRead:true }, { action:'observe', target:job.target, request:job.request })
        if (result) return result
      }
    }
    check(job.target.fileKey && !job.code, 'pairing-required')
  }
  if (!browser) driver.registration?.(root, true)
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
