import { readTimeout } from './task-budget.mjs'
import { fork } from 'node:child_process'
import { parseArgs } from 'node:util'
import { check, validate } from './commands.mjs'
import { home } from './local.mjs'
import { browserHome, validKey } from './browser-home.mjs'
import { privateAddress } from './private-platform.mjs'
import { reuse } from './socket.mjs'
import { browserBuild } from './browser-build.mjs'
import { fontFields } from './font-diagnostics.mjs'
import { executable } from './browser-pipe.mjs'

const address = base => privateAddress(base, 'browser.sock')
function startOwner(base, background, allowDock) {
  executable()
  const child = fork(new URL('./browser-worker.mjs', import.meta.url), [], {
    // Keep the owner from opening a console or pinning the caller's
    // working directory on Windows. Only Chrome itself has a setup UI.
    cwd: base, windowsHide: true, detached: true, execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('browser-timeout')), process.platform === 'win32' ? 55000 : 25000)
    let done = false
    function finish(error) {
      if (done) return
      done = true
      clearTimeout(timer)
      if (child.connected) child.disconnect()
      child.unref()
      if (error) reject(error)
      else resolve()
    }
    child.once('message', result => finish(result.ready ? null : new Error(result.error)))
    child.once('error', finish)
    child.once('disconnect', () => finish(new Error('worker-disconnected')))
    child.send({ base, background, allowDock })
  })
}

export async function browserRequest(root, request, timeout = readTimeout) {
  const { base, workspace, binding } = browserHome(root) ?? {}
  check(base, 'browser-setup-required')
  const result = await reuse(address(base), { ...request, workspace, binding, build: browserBuild() }, { timeout, bytes: 2097152 })
  check(result, 'browser-owner-stopped')
  if (result.failure) {
    const error = Object.assign(new Error(result.failure), fontFields(result))
    if (result.operationFailure) error.operationFailure = result.operationFailure
    throw error
  }
  return result
}

export async function browserSetup(args, root = home()) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    browser: { type: 'boolean' }, open: { type: 'boolean' }, background: { type: 'boolean' }, 'allow-dock': { type: 'boolean' },
    json: { type: 'boolean' }, title: { type: 'string' }, 'file-key': { type: 'string' }
  } })
  check(values.browser === true && Object.keys(values).length === tokens.length, 'unexpected-options')
  const fileKey = values['file-key']
  if (values.title !== undefined) validate({ action: 'pair', target: { title: values.title } })
  check(fileKey === undefined || validKey(fileKey), 'invalid-file-key')
  check(!values.open || fileKey, 'invalid-file-key')
  const previous = browserHome(root)
  const background = values.background === true
  const allowDock = values['allow-dock'] === true
  check(!allowDock || background, 'unexpected-options')
  if (background) {
    check(process.platform === 'darwin', 'unsupported-browser-platform')
    check(previous && fileKey, 'browser-background-setup-required')
  }
  const status = previous && await reuse(address(previous.base), { action: 'status', workspace: previous.workspace, build: browserBuild() })
  // No browser probe, owner fork or profile creation on a quiet miss.
  // An existing owner's failure is never permission to start another one.
  if (!status) {
    check(!background || allowDock, 'browser-standby-required')
    executable()
    const { base } = browserHome(root, true)
    await startOwner(base, background, allowDock)
  }
  return browserRequest(root, { action: 'setup', fileKey, open: values.open, title: values.title, background }, 50000)
}

export async function browserStatus(root, target) {
  try { return await browserRequest(root, { action: 'status', target }, 25000) }
  catch (error) {
    if (error.message !== 'browser-owner-stopped') throw error
    return { backend: 'browser', connected: false, bound: false, ready: false, error: error.message }
  }
}

export const browserHints = {
  'browser-standby-required': 'No dedicated Chrome owner is running. Nothing launched or queued. Keep the preview and the original workspace. Do not retry visibly, switch backends or request a view change. See docs/browser.md for one-time operator setup.',
  'browser-background-unavailable': 'Chrome could not confirm a hidden, unfocused editor with no window. Stop and check the dedicated profile. Do not switch to a visible window.',
  'browser-background-setup-required': 'Use an existing dedicated signed-in profile and an explicit file key for background setup.',
  'browser-mode-mismatch': 'This owner has a different editor mode. Preserve its current session and review the dedicated profile setup separately.',
  'browser-owner-outdated': 'An older owner is running. Inspect uncertain operations before continuing. Close only your own idle test profile with browser stop. A quiet connection needs a compatible running owner. Do not automatically relaunch Chrome.',
  'browser-setup-required': 'Use setup --browser in a separate private home. No browser has been started.',
  'explicit-browser-setup-required': 'This home is dedicated to Chrome. Run setup --browser or choose your Desktop home.',
  'browser-ambiguous-context': 'Multiple native editor contexts responded. Reload the dedicated editor and rebind with setup --browser --file-key KEY.',
  'browser-editor-unavailable': 'Open an editable Figma Design tab in the dedicated profile and run setup --browser --file-key KEY.',
  'browser-timeout': 'Chrome did not answer in time. Check browser status and inspect the operation before any further work.',
  'browser-command-refused': 'The bound Chrome editor refused the command. Check browser status and inspect the operation before continuing.',
  'unsupported-browser-platform': 'Use Google Chrome on macOS or a native Windows test machine.',
  'browser-sign-in-unconfirmed': 'Health could not confirm a signed-in editor. Sign in to this profile and rebind. Leave writes disabled if the editor cannot prove this.',
  'browser-shutdown-unconfirmed': 'The dedicated Chrome process did not confirm exit. Check browser status and close that profile manually after saving.',
  'browser-sign-in-required': 'Sign in personally in the dedicated Chrome profile. Open the disposable Design file, then run setup --browser --file-key KEY.',
  'browser-target-required': 'Open the intended Design file in the dedicated profile. Run setup --browser --file-key KEY using the key from its URL.',
  'browser-file-missing': 'Open the exact Design file in the dedicated profile and rerun setup --browser --file-key KEY.',
  'browser-duplicate-tab': 'Keep just one tab for this file in the dedicated profile. Rerun setup --browser --file-key KEY.',
  'browser-owner-stopped': 'No dedicated Chrome owner is running. Preserve this workspace and any operation ID. For quiet work, do not automatically start or stop Chrome.',
  'browser-missing': 'Install Google Chrome or set CREATIVE_FIGMA_CHROME to its absolute executable path. Run setup --browser.',
  'separate-browser-home-required': 'Choose an empty private CREATIVE_FIGMA_HOME for Chrome. Leave the Desktop home intact.',
  'backend-target-mismatch': 'Select the original backend, private home and file key. Check status before proceeding.',
  'browser-editor-active': 'Leave the dedicated editor in the background. Check status and repeat preflight only for an unissued proposal.',
  'browser-context-changed': 'Rebind with setup --browser --file-key KEY. Check status and reconcile any issued operation read-only.',
  'browser-disconnected': 'Run setup --browser --file-key KEY, then status. Reconcile any uncertain operation before new work.',
  'browser-api-unavailable': 'Wait for the editable Design file to load and check access. Rerun setup --browser --file-key KEY. Stop if the native API remains unavailable.',
  'browser-capability-missing': 'This editor lacks required native capabilities. Use health to inspect availability before preparing a write.',
  'browser-markers-unavailable': 'Private Figma checkpoints are unavailable. Stop browser writes and preserve any existing evidence.',
  'invalid-font-timeout': 'Set CREATIVE_FIGMA_FONT_TIMEOUT_MS to an integer from 0 through 30000 before browser setup.',
  'browser-font-unavailable': 'Check the affected families and styles in Figma. Mixed text can list several candidate faces. Retry only the read. Inspect and reconcile any issued operation without resubmitting it.',
  'browser-busy': 'Finish the current operation, end-reads or stop the author resident first. Check status before retrying.'
}
