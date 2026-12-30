import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { checkColdTitle, checkRegistration, registrationHints } from '../src/desktop-home.mjs'
import { posix } from 'node:path'
import { createInterface } from 'node:readline'
import { compiledHelper } from './swift-helper.mjs'

const system = {
  platform: process.platform, compiledHelper, spawn, stageSettleMs: 1800,
  // A context challenge reads the selected tab twice. Budget for slow
  // Accessibility round trips. Never treat a late or absent check as success.
  checkTimeout: 15_000
}

export function registration(root, required = false) {
  if (system.platform === 'darwin') return checkRegistration(root, { required })
}

function failure(code) {
  return Object.assign(new Error('Background Figma check failed (' + code + ')'), { code })
}

function validSetupTitle(title) {
  return typeof title === 'string' && title.length > 0 && title.length <= 256 &&
    title === title.trim() && !/\p{Cc}/u.test(title)
}

// Compiler startup can outlast a cold readiness probe. Cancel the actual
// subprocess and let the caller leave while the toolchain unwinds.
async function prepareHelper(runtime, signal) {
  if (!signal) return runtime.compiledHelper()
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(failure('aborted'))
  signal.addEventListener('abort', abort, { once:true })
  try {
    return await Promise.race([runtime.compiledHelper({ signal }), cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

// The native process exits through its reporting cleanup on EOF. Its stdin
// stays open for the full read session, even when the plugin is already up.
async function start({ title, fileKey, backgroundKey, manifest, onReady, signal }, command, runtime) {
  if (runtime.platform !== 'darwin') throw failure('macos-required')
  const restart = command === 'RestartHealth'
  const routing = command === 'RouteHealth'
  const probe = command === 'Health' || restart || routing
  const importing = command === 'Import'
  const lookup = command === 'SetupTitle'
  const oneShot = probe || importing || lookup
  const background = backgroundKey !== undefined
  if ((restart || routing) && !background) throw failure('invalid-target')
  if (background && ((!probe && command !== 'Pair') || fileKey !== undefined || !validSetupTitle(title) ||
      typeof backgroundKey !== 'string' || !/^[A-Za-z0-9]{1,128}$/.test(backgroundKey))) {
    throw failure('invalid-target')
  }
  if (oneShot && title === undefined && fileKey === undefined) title = ''
  else if (typeof title !== 'string' || !title.trim() || /[\r\n\0]/.test(title) ||
      (fileKey != null && (typeof fileKey !== 'string' || !/^[A-Za-z0-9]+$/.test(fileKey)))) {
    throw failure('invalid-target')
  }
  if (signal?.aborted) throw failure('aborted')
  const verifyBridge = () => {
    if (runtime !== system || (oneShot && !restart && !routing)) return
    checkRegistration(manifest && posix.dirname(posix.dirname(manifest)))
  }
  verifyBridge()
  let helper, executable
  try {
    helper = await prepareHelper(runtime, signal)
    signal?.throwIfAborted()
    executable = helper.executable()
  } catch (error) {
    if (signal?.aborted) throw failure('aborted')
    if (['swift-toolchain-unavailable', 'swift-cache-unsafe', 'swift-build-timeout', 'swift-build-failed']
      .includes(error?.code)) throw failure(error.code)
    throw failure('swift-helper-unavailable')
  }
  if (signal?.aborted) throw failure('aborted')
  if (runtime === system && background && (routing || command === 'Pair')) {
    try { checkColdTitle(title, backgroundKey) }
    catch (error) {
      if (error.message === 'document-mismatch') throw failure('document-mismatch')
      throw error
    }
  }
  const child = runtime.spawn(executable, [command], {
    detached: true, stdio: ['pipe', 'pipe', 'ignore'], shell: false
  })
  // Resolve launch at SENT only. Until then every error belongs to the
  // launcher. After SENT, the caller must await closed to accept the result.
  const started = Promise.withResolvers()
  let phase = oneShot ? 'checking' : 'waiting'
  let result, error, completion, pending, checkTimer
  let checks = 0, pinRequested = false, route, restoration
  const timeout = importing ? runtime.importTimeout ?? 110_000 : restart || routing ? 45_000 : oneShot ? 20_000 : background ? 150_000 : 110_000
  const timer = setTimeout(() => stop('desktop-timeout'), timeout)
  function settleCheck(err, value) {
    if (!pending) return
    clearTimeout(checkTimer)
    if (err) pending.reject(err)
    else pending.resolve(value)
    pending = undefined
  }
  // One claim and two checks for each of four reads. The optional private
  // pairing challenge uses its own single byte and never advances that count.
  async function challenge(pin) {
    if (error) throw error
    if (phase !== 'sent') throw failure('desktop-closed')
    if (pending) throw failure('desktop-check-busy')
    if (pin ? pinRequested || checks !== 1 : checks >= 9) throw failure('desktop-check-limit')
    if (pin) pinRequested = true
    const check = pending = { ...Promise.withResolvers(), pin }
    const budget = pin ? runtime.pinTimeout ?? 40_000 :
      background ? runtime.backgroundCheckTimeout ?? 30_000 : runtime.checkTimeout ?? 5_000
    checkTimer = setTimeout(() => stop('desktop-check-timeout'), budget)
    child.stdin.write(pin ? 'P' : String(++checks))
    const value = await check.promise
    if (error) throw error
    return value
  }
  const checkContext = () => challenge(false)
  const readPairingCode = () => challenge(true)
  const close = () => {
    if (phase !== 'sent' || error) return
    if (pending) return stop('desktop-check-cancelled')
    phase = 'closing'
    child.stdin.end()
  }
  function stop(code) {
    if (error) return
    error = failure(code)
    settleCheck(error)
    child.stdin.end()
  }
  const abort = () => stop('aborted')
  signal?.addEventListener('abort', abort, { once: true })
  child.on('error', () => stop('helper-unavailable'))
  child.stdin.on('error', () => stop('helper-disconnected'))
  function receive(line) {
    if (background && !probe && /^RESTORE (checking|requested|confirmed)$/.test(line)) {
      restoration = line.slice(8)
      return
    }
    if (error) return
    if (/^ERROR [a-z-]+$/.test(line)) return stop(line.slice(6))
    if (phase === 'checking' && importing && line === 'IMPORTED') {
      result = { imported: true }
      phase = 'checked'
      return
    }
    if (phase === 'checking' && lookup && line.startsWith('SETUP_TARGET ')) {
      try {
        result = JSON.parse(line.slice('SETUP_TARGET '.length))
        if (!validSetupTitle(result)) throw Error()
      } catch {
        return stop('invalid-setup-target')
      }
      phase = 'checked'
      return
    }
    if (phase === 'checking' && probe && line.startsWith('HEALTH ')) {
      try {
        result = JSON.parse(line.slice(7))
        if (typeof result.ready !== 'boolean') throw Error()
        if (routing && result.ready && (!['tab','open','selected'].includes(result.route) ||
          result.registered !== true || result.inactive !== true || result.launchVerified !== false ||
          result.reason !== undefined)) throw Error()
        if (restart && result.ready && (result.inactive !== true || result.selected !== true ||
          result.registered !== true || result.menuAvailable !== true || result.menuBusy !== false ||
          result.documentKey !== 'matching' || result.offSpace !== false || result.reportingRequired !== false ||
          result.backgroundPairing !== true || result.launchVerified !== false || result.reason !== undefined)) throw Error()
      } catch {
        return stop('invalid-health')
      }
      phase = 'checked'
      return
    }
    if (phase === 'waiting' && background && !route && /^ROUTED (tab|open)$/.test(line)) {
      route = line.slice(7)
      return
    }
    if (phase === 'waiting' && /^READY (matching|unavailable|unverified)$/.test(line)) {
      phase = 'arming'
      const documentKey = line.slice(6)
      if (documentKey !== 'unavailable' && (documentKey === 'matching') !== Boolean(fileKey)) {
        return stop('invalid-identity')
      }
      Promise.resolve().then(async () => {
        if (error) return
        verifyBridge()
        const checkStage = await onReady({ documentKey })
        // Let Desktop process the staged development file before dispatch.
        // A file-change notification after launch can unload the new reader.
        if (runtime.stageSettleMs) await delay(runtime.stageSettleMs)
        if (error) return
        if (helper.executable() !== executable) return stop('helper-changed')
        if (background && typeof checkStage === 'function') checkStage()
        verifyBridge()
        phase = 'armed'
        child.stdin.write('ARMED\n')
      }).catch(error => stop(Object.hasOwn(registrationHints, error?.message) ? error.message : 'arming-failed'))
      return
    }
    if (phase === 'armed' && line === 'SENT') {
      clearTimeout(timer)
      phase = 'sent'
      completion = Promise.withResolvers()
      // A takeover can occur while the caller is awaiting its plugin receipt.
      completion.promise.catch(() => {})
      started.resolve({ closed: completion.promise, close, checkContext, ...(route && {route}),
        ...(background ? { readPairingCode } : {}) })
      return
    }
    if (phase === 'sent' && pending) {
      if (pending.pin && /^PIN [0-9]{8}$/.test(line)) return settleCheck(undefined, line.slice(4))
      if (!pending.pin && line === 'CHECKED ' + checks) return settleCheck()
    }
    if (phase === 'closing' && line === 'CLOSED') {
      phase = 'closed'
      return
    }
    stop('unexpected-helper-message')
  }
  if (background && !probe) {
    // Readline accepts an unterminated final line at EOF. The private code
    // must be a complete, newline-delimited frame on the helper's pipe.
    let buffer = ''
    let invalid = false
    function rejectFrame() {
      invalid = true
      buffer = ''
      stop('unexpected-helper-message')
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('error', () => stop('helper-disconnected'))
    child.stdout.on('data', chunk => {
      // EOF requests cleanup on a local timeout or cancellation. Drain
      // complete restoration frames even after failure. receive() ignores
      // all other messages once the launcher has stopped.
      if (invalid) return
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) !== -1) {
        if (end > 1024) return rejectFrame()
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        receive(line)
      }
      if (buffer.length > 1024) rejectFrame()
    })
    child.stdout.once('end', () => {
      if (buffer.length || phase !== 'closed') stop('helper-interrupted')
    })
  } else {
    const output = createInterface({ input: child.stdout })
    output.on('error', () => stop('helper-disconnected'))
    output.on('line', receive)
  }
  child.once('close', (code) => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    if (code !== 0 || (phase !== 'checked' && phase !== 'closed')) error ??= failure('helper-interrupted')
    if ((route || restoration) && restoration !== 'confirmed') error = failure('route-restore-unconfirmed')
    if (error && (route || restoration)) error.navigation = {route,restoration:restoration ?? 'unknown'}
    settleCheck(error)
    if (error) (completion ?? started).reject(error)
    else if (probe) started.resolve({ ...result, cache: helper.cache })
    else if (oneShot) started.resolve(result)
    else completion.resolve()
  })
  // Keep the local manifest path off argv and out of all session requests.
  child.stdin.write(JSON.stringify(importing ? { title, manifest } : { title, fileKey, backgroundKey }) + '\n')
  return started.promise
}

export async function health(options = {}, runtime = system) {
  try {
    return await start(options, 'Health', runtime)
  } catch (error) {
    return { ready: false, reason: error.code ?? 'probe-failed' }
  }
}

// A managed resident may opt into a bounded reporting check before giving
// up its plugin. Like health, this command has no arming or dispatch path.
export async function routeHealth(options, runtime = system) {
  try {
    return await start(options, 'RouteHealth', runtime)
  } catch (error) {
    return {ready:false, reason:error.code ?? (Object.hasOwn(registrationHints,error.message) ? error.message : 'probe-failed')}
  }
}

export async function restartHealth(options = {}, runtime = system) {
  try {
    return await start(options, 'RestartHealth', runtime)
  } catch (error) {
    return { ready: false, reason: error.code ?? 'probe-failed' }
  }
}

// A separate setup-only operation. The plugin launcher cannot request it.
export async function importBridge({ manifest, title, signal } = {}, runtime = system) {
  if (typeof manifest !== 'string' || /\p{Cc}/u.test(manifest) || !posix.isAbsolute(manifest) ||
      !manifest.endsWith('/bridge/manifest.json') || posix.normalize(manifest) !== manifest) {
    throw failure('invalid-manifest')
  }
  if (title !== undefined && title !== '' && !validSetupTitle(title)) throw failure('invalid-target')
  if (runtime === system && registration(posix.dirname(posix.dirname(manifest))) === 'matched') {
    throw failure('bridge-registration-unverified')
  }
  return start({ manifest, title: title || undefined, signal }, 'Import', runtime)
}

// Setup can use the title privately for a content-free probe. Session
// commands and reads still require their own explicit document target.
export async function setupTitle({ signal } = {}, runtime = system) {
  return start({ signal }, 'SetupTitle', runtime)
}

export async function launch(options = {}, runtime = system) {
  const { command = 'Read only', onReady } = options
  if (!['Read only', 'Pair'].includes(command) || typeof onReady !== 'function') {
    throw failure('invalid-command')
  }
  return start(options, command, runtime)
}
