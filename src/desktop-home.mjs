import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { check } from './commands.mjs'
import { home, idle, manifest, marker } from './local.mjs'
import { privateDir, privateStartsWith, readPrivate } from './private-platform.mjs'

const identity = JSON.parse(manifest)
const exists = path => !!lstatSync(path, { throwIfNoEntry:false })
const invalid = 'bridge-registration-unverified'
export const registrationHints = {
  'bridge-registration-required': 'No matching Desktop registration was found. Check creative-figma health and the original installation before setup. Never replay a write.',
  'bridge-home-mismatch': 'Figma Desktop registered a different bridge folder. Check the original CREATIVE_FIGMA_HOME and the imported manifest. Preserve the original journal and authorization policy. Do not retry a write or reimport automatically.',
  'bridge-registration-ambiguous': 'Figma Desktop lists conflicting Creative Figma bridges. Check which original manifest belongs to this installation. Do not guess a folder, reimport or retry a write.',
  [invalid]: 'The registered Desktop bridge could not be verified. Check the original installation and its private files. Leave the editor alone. Do not reimport automatically or repeat a write.'
}

// Figma owns this file. It may be readable by others, but never trust a
// writable, linked or oversized file. Keep settings local to the lookup.
function desktopSettings(user) {
  const file = join(user, 'Library', 'Application Support', 'Figma', 'settings.json')
  try {
    const entry = lstatSync(file, { throwIfNoEntry:false })
    if (!entry) return {}
    check(entry.isFile(), invalid)
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      check(info.isFile() && info.dev === entry.dev && info.ino === entry.ino && info.nlink === 1 &&
        info.uid === process.getuid() && !(info.mode & 0o022) && info.size <= 8 * 1024 * 1024, invalid)
      const settings = JSON.parse(readFileSync(fd, 'utf8'))
      check(settings && typeof settings === 'object' && !Array.isArray(settings), invalid)
      const list = settings.localFileExtensions
      check(list === undefined || Array.isArray(list), invalid)
      return settings
    } finally { closeSync(fd) }
  } catch { throw Error(invalid) }
}

const tabKey = tab => typeof tab?.path === 'string'
  ? /^\/(?:file|design)\/([a-zA-Z0-9]+)(?:[/?#]|$)/.exec(tab.path)?.[1] : undefined
function openTabs(user) {
  const { windows } = desktopSettings(user)
  return Array.isArray(windows) ? windows.flatMap(w => Array.isArray(w?.tabs) ? w.tabs : []) : []
}

// Veto a known collision before a cold title-based switch. Cached tabs
// cannot prove identity or invalidate an already paired document owner.
export function checkColdTitle(title, key, user = homedir()) {
  const keys = openTabs(user).filter(tab => tab?.title === title).map(tabKey).filter(Boolean)
  check(!keys.length || keys.includes(key), 'document-mismatch')
}

// A project note can predate a rename. Resolve a locator for a NEW keyed
// request only. Never derive authority, a key or a saved plan from settings.
// The native helper still has to prove the live editor key before Pair.
export function desktopTitle(title, key, user = homedir()) {
  if (!key || !/^[A-Za-z0-9]{1,128}$/.test(key) || typeof title !== 'string' || !title) return title
  // A settings rewrite during a warm session must not break reuse. A cold
  // launch separately checks registration and refuses unsafe settings.
  let tabs
  try { tabs = openTabs(user) } catch { return title }
  const matches = tabs.filter(t => tabKey(t) === key)
  if (matches.length !== 1) return title
  const actual = matches[0].title
  if (actual === title || typeof actual !== 'string' || !actual || actual.length > 256 ||
      actual.trim() !== actual || /\p{Cc}/u.test(actual)) return title
  check(!tabs.some(t => t !== matches[0] && (t?.title === title || t?.title === actual)), 'document-mismatch')
  return actual
}

function registeredRoot(user) {
  const matches = (desktopSettings(user).localFileExtensions ?? []).filter(item =>
    item?.lastKnownName === identity.name || item?.lastKnownPluginId === identity.id)
  if (!matches.length) return
  check(matches.length === 1, 'bridge-registration-ambiguous')
  const { lastKnownName, lastKnownPluginId, manifestPath:file } = matches[0]
  check(lastKnownName === identity.name && lastKnownPluginId === identity.id &&
    typeof file === 'string' && isAbsolute(file) && !/\p{Cc}/u.test(file) &&
    normalize(file) === file && file.endsWith('/bridge/manifest.json'), invalid)
  return dirname(dirname(file))
}

function managed(root, idleOnly = false) {
  try {
    const bridge = join(root, 'bridge')
    check(privateDir(root) === root && privateDir(bridge) === bridge && !exists(join(root, 'browser.json')), invalid)
    check(readPrivate(join(bridge, 'manifest.json'), invalid, 4096).toString() === manifest, invalid)
    const code = join(bridge, 'code.js')
    // A running resident owns its staged entry. Discovery grants no right
    // to replace it. Only the ordinary idle or owner checks can do that.
    check(idleOnly ? readPrivate(code, invalid, Buffer.byteLength(idle)).toString() === idle :
      privateStartsWith(code, marker, invalid), invalid)
  } catch { throw Error(invalid) }
}

// Never abandon a history, policy, browser binding, active task or even an
// unknown file in the default home. Only an unused installation can defer.
function unused(root) {
  if (!exists(root)) return true
  if (privateDir(root) !== root) return false
  const entries = readdirSync(root)
  if (!entries.length) return true
  if (entries.length !== 1 || entries[0] !== 'bridge') return false
  try { managed(root, true) } catch { return false }
  return readdirSync(join(root, 'bridge')).length === 2
}

export function discoverDesktopHome(user) {
  const fallback = join(user, '.creative-figma')
  if (!unused(fallback)) return fallback
  const root = registeredRoot(user)
  if (!root || root === fallback) return fallback
  managed(root)
  return root
}

// Resolve once for the entire command, including detached readers and
// residents. No profile edits, project configuration or persistent pointer.
export function configureDesktopHome(args) {
  if (process.platform !== 'darwin' || process.env.CREATIVE_FIGMA_HOME !== undefined ||
    !args.length || ['guide','skill','preview','check-print','--version','-v','--help','-h','help','browser'].includes(args[0]) ||
    (args[0] === 'setup' && args.includes('--browser'))) return
  process.env.CREATIVE_FIGMA_HOME = discoverDesktopHome(homedir())
}

// Check again at the native boundary, including explicit installations.
// A menu label alone cannot tell us which staged code Figma will load.
export function checkRegistration(root = home(), { user = homedir(), required = true } = {}) {
  const registered = registeredRoot(user)
  if (!registered) {
    check(!required, 'bridge-registration-required')
    return 'missing'
  }
  const actual = exists(root) ? privateDir(root) : root
  check(registered === actual, 'bridge-home-mismatch')
  managed(registered)
  return 'matched'
}
