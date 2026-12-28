import { join } from 'node:path'
import { check, validate } from './commands.mjs'
import { bindBrowser, browserHome, checkBinding, validKey } from './browser-home.mjs'
import { browserBuild } from './browser-build.mjs'
import { launchChrome, shutdownGrace } from './browser-pipe.mjs'
import { fontTimeout } from './font-diagnostics.mjs'
import { openEditor, summary, targets } from './browser-target.mjs'
import { privateAddress, privateDir } from './private-platform.mjs'
import { openSocket, reason } from './socket.mjs'

process.once('message', async ({ base, background = false, allowDock = false }) => {
  let shutdown, pipe, editor, version, exclusive, closing, tasks
  const info = browserHome(base)
  const build = browserBuild()
  const grace = shutdownGrace()
  function close() {
    if (closing) return
    closing = true
    shutdown?.()
    tasks?.cancel()
  }
  async function dispatch(message) {
    check(message?.workspace === info.workspace && !closing && version, 'browser-owner-stopped')
    const { action } = message
    if (action !== 'stop' && action !== 'decline') {
      check(message.build === build && browserBuild() === build, 'browser-owner-outdated')
    }
    if (action === 'status' || action === 'setup') {
      const state = { backend: 'browser', platform: process.platform, chrome: version, background, fontTimeoutMs: fontTimeout(),
        ...(summary(await targets(pipe))), bound: false, ready: false, contentRead: false, documentWrites: 0, writeAuthority: false }
      try {
        if (action === 'setup') {
          check(!closing && !tasks?.busy() && !exclusive, 'browser-busy')
          if (!background && message.background === true) {
            // The dedicated setup owner can stay alive at Recents after
            // sign-in. Only an unbound owner can make this one-way change.
            // Never disturb another editor or adopt a user-facing Design tab.
            check(process.platform === 'darwin' && !editor && !tasks &&
              !state.designTabs && state.signedIn !== false && message.open === true &&
              validKey(message.fileKey), 'browser-mode-mismatch')
            pipe.restrictToBackground()
            background = state.background = true
          }
          check(background === (message.background === true), 'browser-mode-mismatch')
          exclusive = true
          try {
            // Even a failed explicit switch retires the old attachment.
            const prior = editor
            editor = undefined
            tasks = undefined
            await prior?.close()
            const key = message.fileKey ?? browserHome(base).binding?.fileKey
            check(key, state.signedIn === false ? 'browser-sign-in-required' : 'browser-target-required')
            const next = await openEditor(pipe, key, message.title, message.open, background)
            try { bindBrowser(base, key) } catch (error) { await next.close(); throw error }
            editor = next
          } finally { exclusive = false }
        }
        check(editor, state.signedIn === false ? 'browser-sign-in-required' : 'browser-target-required')
        if (message.target) {
          validate({ action: 'health', target: message.target })
          check(!message.target.fileKey || message.target.fileKey === editor.key, 'document-mismatch')
        }
        const caps = await editor.verify(message.target?.title)
        check(browserHome(base).binding?.fileKey === editor.key, 'backend-target-mismatch')
        return { ...state, ...summary(await targets(pipe)), background, bound: true, ready: true, signedIn: caps.signedIn, editorVerified: true,
          instance: editor.instance, capabilities: caps,
          checkpointStorage: 'private-browser-journal',
          writeCapable: caps.focused === false && caps.signedIn === true && caps.pageLoading && !caps.missing.length }
      } catch (error) { return { ...state, error: reason(error) } }
    }
    if (action === 'stop') {
      check(!exclusive && !tasks?.busy(), 'browser-busy')
      exclusive = true
      try { await grace.drain(); await pipe.close() } finally { exclusive = false }
      close()
      return { backend: 'browser', stopped: true }
    }
    check(!exclusive && editor && browserHome(base).binding?.fileKey === editor.key, 'browser-target-required')
    checkBinding(message.binding, browserHome(base).binding)
    if (!tasks) {
      exclusive = true
      try {
        const { ownerTasks } = await import('./browser-tasks.mjs')
        tasks = ownerTasks(base, editor, grace.noteWrite)
      } finally { exclusive = false }
    }
    return tasks.handle(message)
  }
  try {
    fontTimeout()
    shutdown = await openSocket(privateAddress(base, 'browser.sock'), dispatch, 131072)
    pipe = launchChrome(privateDir(join(base, 'chrome-profile'), true), background, allowDock)
    pipe.events.once('lost', close)
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => {
      close()
      grace.drain().then(() => pipe.close()).catch(() => {})
    })
    const { product } = await pipe.send('Browser.getVersion', {}, undefined,
      process.platform === 'win32' ? 25000 : 12000)
    if (background) check(!(await targets(pipe)).some(t => t.type === 'page'), 'browser-background-unavailable')
    check(/^Chrome\/[0-9.]+$/.test(product), 'unsupported-browser-platform')
    version = product
    process.send({ ready: true })
  } catch (error) {
    close()
    await pipe?.close().catch(() => {})
    if (process.connected) process.send({ error: reason(error) })
  }
})
