import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { isAbsolute, join, win32 } from 'node:path'
import { homedir } from 'node:os'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { check } from './commands.mjs'

function windowsChrome(env) {
  // A 32-bit process can see the redirected Program Files directory.
  // ProgramW6432 still points at the native installation in that case.
  const drive = env.SystemDrive ?? env.SYSTEMDRIVE
  const root = /^[a-z]:$/i.test(drive) ? drive + '\\' : undefined
  const roots = [
    env.ProgramW6432 ?? env.PROGRAMW6432,
    env.ProgramFiles ?? env.PROGRAMFILES ?? (root && win32.join(root, 'Program Files')),
    env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'] ?? (root && win32.join(root, 'Program Files (x86)')),
    env.LOCALAPPDATA
  ]
  return [...new Set(roots.filter(Boolean))].map(path =>
    win32.join(path, 'Google', 'Chrome', 'Application', 'chrome.exe'))
}

const regularFile = path => statSync(path, { throwIfNoEntry: false })?.isFile()

export function executable(env = process.env, os = process.platform, isFile = regularFile) {
  check(['darwin', 'win32'].includes(os), 'unsupported-browser-platform')
  const candidates = env.CREATIVE_FIGMA_CHROME !== undefined ? [env.CREATIVE_FIGMA_CHROME] :
    os === 'win32' ? windowsChrome(env) :
      ['/Applications', join(homedir(), 'Applications')].map(dir =>
        join(dir, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'))
  // Reject drive-relative and current-drive paths before probing the file.
  const file = candidates.find(path => (os === 'win32' ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path)) && isFile(path))
  check(file, 'browser-missing')
  return file
}

// The dedicated profile must keep processing background work, including
// after long periods of inactivity. Never apply these to an everyday profile.
export function launchArguments(profile, platform = process.platform, background = false) {
  check(!background || platform === 'darwin', 'unsupported-browser-platform')
  return [
    ...(background ? ['--no-startup-window'] : []),
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-pipe',
    ...(background ? [] : [new URL('../docs/browser-setup.html', import.meta.url).href,
      'https://www.figma.com/files/recents-and-sharing'])
  ]
}

export function launchChrome(profile, background = false, allowDock = false) {
  // A windowless Chrome process can still register in the macOS Dock.
  check(!background || allowDock === true, 'browser-standby-required')
  const child = spawn(executable(), launchArguments(profile, process.platform, background), { shell: false, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  return protocol(child, background)
}

// A local checkpoint does not mean that Chrome has sent the last edit.
// Keep the owning process around briefly on a cooperative shutdown only.
// This is a scheduling opportunity, never a persistence receipt.
export function shutdownGrace(now = () => performance.now(), wait = delay) {
  let until = -Infinity
  return {
    noteWrite() { until = now() + 5000 },
    async drain() {
      const remaining = Math.ceil(until - now())
      if (remaining > 0) await wait(remaining)
    }
  }
}

// One pipe, one browser process. No listening debug port, discovery via the
// network, replay or automatic reattachment. The pipe never crosses CLI IPC.
export function protocol(child, background = false) {
  const events = new EventEmitter()
  const pending = new Map()
  const [, , , input, output] = child.stdio
  let serial = 0, buffer = '', terminal
  function lost() {
    if (terminal) return
    terminal = new Error('browser-disconnected')
    for (const request of pending.values()) request.reject(terminal)
    pending.clear()
    input?.destroy()
    output?.destroy()
    events.emit('lost')
  }
  for (const stream of [input, output, child]) {
    stream?.once('error', lost)
    stream?.once('close', lost)
  }
  const exited = Promise.withResolvers()
  child.once('exit', () => { exited.resolve(); lost() })
  child.once('error', () => { if (!child.pid) exited.resolve() })
  // A closed read side can precede process exit while the other pipe is
  // still open. Invalidate outstanding requests immediately on EOF.
  output?.once('end', lost)
  output?.setEncoding('utf8')
  output?.on('data', chunk => {
    buffer += chunk
    if (buffer.length > 96 * 1024 * 1024) return lost()
    for (let end; (end = buffer.indexOf('\0')) >= 0;) {
      let message
      try { message = JSON.parse(buffer.slice(0, end)) } catch { return lost() }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return lost()
      buffer = buffer.slice(end + 1)
      if (message.method) {
        events.emit('event', message)
        continue
      }
      const call = pending.get(message.id)
      if (!call) continue
      if (call.sessionId !== message.sessionId) return lost()
      pending.delete(message.id)
      if (message.error) {
        // Only the window lookup can prove the absence of a platform window.
        // A transport failure, unsupported command or missing target cannot.
        const absent = call.method === 'Browser.getWindowForTarget' && message.error.code === -32000 &&
          /no browser window|browser window not found|no browser for|cannot find browser|could not find browser|no window for/i.test(message.error.message)
        call.reject(new Error(absent ? 'browser-window-absent' : 'browser-command-refused'))
      }
      else call.resolve(message.result)
    }
  })
  async function send(method, params = {}, sessionId, timeout = 12000) {
    if (terminal) throw terminal
    if (background) {
      check(!method.startsWith('Input.') && !['Target.activateTarget', 'Page.bringToFront', 'Browser.setWindowBounds'].includes(method),
        'browser-background-unavailable')
      if (method === 'Target.createTarget') check(params.hidden === true && params.background === true &&
        params.url === 'about:blank' && !params.newWindow, 'browser-background-unavailable')
    }
    check(input?.writable && pending.size < 64, 'browser-disconnected')
    const id = ++serial
    const call = Promise.withResolvers()
    pending.set(id, { ...call, sessionId, method })
    const timer = setTimeout(() => call.reject(new Error('browser-timeout')), timeout)
    try {
      input.write(JSON.stringify({ id, method, params, sessionId }) + '\0')
      return await call.promise
    } finally { clearTimeout(timer); pending.delete(id) }
  }
  // One way only. A sign-in owner can start serving hidden targets without
  // restarting Chrome. No subsequent request can restore interactive access.
  return { events, send, restrictToBackground() { background = true }, async close() {
    try { await send('Browser.close', {}, undefined, 3000) } catch { /* verify the actual process below */ }
    let timer
    try {
      await Promise.race([exited.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('browser-shutdown-unconfirmed')), 8000)
      })])
    } finally { clearTimeout(timer) }
  } }
}
