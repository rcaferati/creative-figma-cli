import { registrationHints } from './desktop-home.mjs'
import { check, validate } from './commands.mjs'
import { reason } from './socket.mjs'

const registration = [
  'In Figma Desktop, choose Plugins → Development → Import plugin from manifest and select the manifest above once.',
  'For a hidden folder, use Go to Folder in the picker. Keep one Creative Figma Bridge registration and turn Hot reload plugin off.',
  'Return to the terminal and run creative-figma setup --manual to verify the connection.'
].join('\n')
const importRecovery = [
  'Cancel any remaining manifest picker. Check Plugins → Development for Creative Figma Bridge.',
  'Close the menu, return to the terminal and run creative-figma setup --manual to check without importing again.',
  'Only if the bridge is absent and that check reports bridge-registration-required, choose Import plugin from manifest and select the path above once. Use Go to Folder for a hidden folder.',
  'After a manual import, return to the terminal and rerun creative-figma setup --manual.'
].join('\n')
const importHints = {
  'import-not-ready': 'Setup could not verify the editor and local bridge before import. Select the Design tab in the main Figma window.',
  'import-focus-unavailable': 'Setup could not safely bring Figma Desktop to the front. Keep the selected Design window visible and unminimized.',
  'import-menu-unavailable': 'The import command was unavailable. Check that Figma Desktop uses English menus.',
  'import-picker-unavailable': 'The expected Figma manifest picker was unavailable.',
  'import-picker-ambiguous': 'Setup could not identify a unique manifest picker or control.',
  'import-picker-unsupported': 'Setup could not use this picker layout.',
  'import-folder-unavailable': 'The picker could not reach the bridge folder.',
  'import-path-unverified': 'Setup could not verify the exact manifest path in the picker.',
  'import-selection-unverified': 'Setup stopped before opening an unconfirmed file.',
  'import-cancelled': 'The import was cancelled.',
  'import-unconfirmed': 'Setup could not confirm the import. The bridge may already be registered.',
  'import-return-required': 'Setup could not safely return focus to the terminal. The bridge may already be registered.',
  'bridge-registration-required': 'Setup could not verify the bridge registration after import.',
  'background-bridge-unavailable': 'The editor or bridge registration changed before import.',
  'desktop-context-lost': 'Focus or the selected document changed during import.',
  'desktop-timeout': 'The desktop helper timed out during import.',
  'helper-interrupted': 'The desktop helper stopped during import.',
  'helper-disconnected': 'Setup lost contact with the desktop helper during import.'
}
const targetStep = 'Select a uniquely named Design tab in a visible Figma window, return to the terminal and rerun setup with --title "Exact title".'
const hints = {
  'conflicting-import-options': 'Use --manual to skip import or omit both --manual and --auto-import for automatic setup.',
  'duplicate-flag': 'Specify each setup flag only once. Run creative-figma --help for the available options.',
  'invalid-arguments': 'Run creative-figma setup with optional --manual, --json and either --title "Exact title" or --config PATH.',
  'unexpected-argument': 'Use --title "Exact title" for a Design tab or --config PATH for a saved target.',
  'conflicting-targets': 'Use either --config PATH or --title "Exact title" with an optional --file-key KEY.',
  'invalid-config': 'Check that --config points to a readable JSON file with a title and optional fileKey and aliases.',
  'invalid-aliases': 'Check that aliases in the config map names to Figma node IDs.',
  'exact-title-required': 'Supply --title "Exact title" when using --file-key, or omit both to detect the selected Design tab.',
  'invalid-file-key': 'Use only the alphanumeric file key from the intended Figma file URL.',
  'absolute-home-required': 'Set CREATIVE_FIGMA_HOME to an absolute path to a private directory.',
  'macos-required': 'The background launcher requires macOS.',
  'swift-helper-unavailable': 'Check that xcrun --find swiftc and xcrun --show-sdk-path work. A cold build can time out. Retry setup after checking the Swift command line tools.',
  'swift-toolchain-unavailable': 'Check the selected command line tools with xcrun --find swiftc and xcrun --sdk macosx --show-sdk-path.',
  'swift-cache-unsafe': 'Check ownership, links and permissions in the private Swift helper cache under the temporary directory.',
  'swift-build-timeout': 'The Swift compiler timed out before launch. Wait for CPU load to drop and run creative-figma health.',
  'swift-build-failed': 'The Swift compiler failed before launch. Check your compiler and macOS SDK versions, then run creative-figma health.',
  'accessibility-required': 'In System Settings → Privacy & Security → Accessibility, allow the app running this command. Return here and rerun setup.',
  'expected-one-figma': 'Open one instance of Figma Desktop with English menus and a Design file, then return to the terminal.',
  'figma-foreground': 'Wait until Figma is inactive for the initial setup check.',
  'figma-hidden': 'The Figma window is hidden. Setup needs an accessible editor window.',
  'window-minimized': 'The Figma window is minimized. Setup needs an accessible editor window.',
  'inactive-window-required': 'Close any open Figma dialog. Keep the Mac unlocked and Figma visible, unminimized and in the background. Return to the terminal before rerunning setup.',
  ...registrationHints,
  'bridge-registration-required': registration,
  'registration-conflict': 'A different or duplicate Creative Figma Bridge was detected. Check the development plugins and their manifest paths.',
  'registration-unknown': 'Check the English Plugins → Development menu in Figma Desktop. Setup could not confirm whether the bridge is installed.',
  'hot-reload-enabled': 'Turn off Hot reload plugin in Plugins → Development before running setup again.',
  'editor-not-ready': 'Wait for the selected Design file to finish loading and leave it visible in the background.',
  'invalid-setup-target': targetStep,
  'target-required': targetStep,
  'target-ambiguous-or-unselected': 'Check for duplicate titles in every window. ' + targetStep,
  'document-mismatch': 'Check the selected tab, exact title and supplied file key. Setup stopped because the target could not be confirmed.',
  'pairing-required': 'The supplied key could not be verified. Check the file and key. To use temporary instance pairing, run setup with only the exact title.',
  'menu-busy': 'Close any open Figma menu or dialog and let the current plugin finish before rerunning setup.',
  'desktop-busy': 'Wait for the active Figma command to finish before checking the bridge.',
  'reporting-unknown': 'Setup could not check Accessibility reporting. Verify Accessibility permissions and let the selected editor finish loading.',
  'reporting-unavailable': 'Setup could not enable Accessibility reporting. Check permissions and the selected Figma tab.',
  'reporting-restore-failed': 'Setup could not restore the original Accessibility reporting setting. Check Figma before continuing.',
  'tab-unavailable': targetStep,
  'menu-unavailable': 'Wait for the Design editor to finish loading. Check the English menus and the selected tab, then rerun setup.',
  'desktop-context-lost': 'Focus or the selected document changed. Check the Design tab, return to the terminal and run creative-figma setup --manual.',
  'plugin-context-mismatch': 'The editor did not confirm the target. Check the exact Design tab title and selected window.',
  'bridge-verification-failed': 'The bridge did not complete the read-only connection check. Check the manifest path, close any open Figma dialogs and run creative-figma health.',
  'bridge-timeout': 'Check that Figma imported the exact manifest above, that hot reload is off and that local port 47859 is available.',
  'bridge-busy': 'Let the current operation finish. If this is your own idle reader, run creative-figma end-reads first.',
  'bridge-not-idle': 'The bridge still contains a staged task. Check creative-figma status and creative-figma resident status. After a confirmed worker crash, see docs/recovery.md before resetting the bridge.',
  'different-manifest': 'Another manifest occupies this directory. Choose a separate CREATIVE_FIGMA_HOME.',
  'different-plugin': 'Another plugin occupies this directory. Choose a separate CREATIVE_FIGMA_HOME.',
  'unsafe-private-directory': 'Use a private directory owned by your account with mode 0700 for the bridge and home.',
  'unsafe-bridge-file': 'Check that the bridge files are private regular files owned by your account.',
  'local-permission-denied': 'Check access to the private installation directory and the local loopback listener.'
}

export function setupHint(code) {
  if (Object.hasOwn(importHints, code) && code.startsWith('import-')) return importHints[code] + '\n' + importRecovery
  return Object.hasOwn(hints, code) ? hints[code] : 'Check creative-figma --help and creative-figma health, then run setup again.'
}

function desktopIssue(desktop) {
  if (['figma-foreground', 'figma-hidden', 'window-minimized'].includes(desktop.reason)) return desktop.reason
  if (desktop.inactive === false || desktop.reason === 'inactive-window-required') return 'inactive-window-required'
  if (desktop.accessibility === false) return 'accessibility-required'
  if (desktop.menuBusy) return 'menu-busy'
  if (desktop.registrationState === 'hot-reload') return 'hot-reload-enabled'
  if (desktop.registrationState === 'conflict') return 'registration-conflict'
  if (desktop.registrationState === 'unknown') return 'registration-unknown'
}

// Registration is a menu observation. A successful claim with this process's
// ticket is the stronger check that the installed bridge actually responded.
export async function checkSetup(local, target, driver, probe, confirmLocal, autoImport = true) {
  const base = { ...local, ready: false, identityVerified: false }
  const pending = code => {
    if (base.registration === 'imported' || base.registration === 'existing') {
      if (!Object.hasOwn(hints, code)) code = 'bridge-verification-failed'
      let next = setupHint(code)
      if (!next.includes('setup --manual') && code !== 'pairing-required') {
        next += '\nFigma already lists the bridge. Do not import it again. Run creative-figma setup --manual with the same target options to recheck.'
      }
      return { ...base, reason: code, next }
    }
    if (base.registration !== 'attempted') return { ...base, reason: code, next: setupHint(code) }
    // An interrupted picker may already have submitted. Never retry or
    // expose helper diagnostics, even if they look like an error code.
    if (!Object.hasOwn(importHints, code) && !Object.hasOwn(hints, code)) code = 'import-unconfirmed'
    const detail = Object.hasOwn(importHints, code) ? importHints[code] : hints[code]
    return { ...base, reason: code, next: detail + '\n' + importRecovery }
  }
  try {
    // Only setup can discover an already selected title. It stays in memory
    // and can only be used for the registration check and a content-free probe.
    if (!target && driver.setupTitle) {
      target = { title: await driver.setupTitle() }
      validate({ action: 'probe', target })
    }
    let desktop = base.desktop = await driver.health(target)
    const before = desktopIssue(desktop)
    if (before) return pending(before)
    if (!target) return pending(desktop.reason || 'target-required')
    const state = desktop.registrationState
    // A missing registration can mask an editor whose tabs are still loading.
    if (state === 'missing' && desktop.reason === 'bridge-registration-required' &&
        desktop.selected === false) return pending('target-required')
    // Only this setup-only operation may bring Figma forward. The probe
    // still needs a fresh background check after the picker closes.
    if (autoImport === true && state === 'missing' && desktop.registered === false &&
        desktop.reason === 'bridge-registration-required' && desktop.selected === true &&
        desktop.inactive === true && desktop.accessibility === true && driver.importBridge) {
      confirmLocal()
      base.registration = 'attempted'
      const result = await driver.importBridge({ manifest: local.manifest, title: target.title })
      if (result?.imported !== true) return pending('import-unconfirmed')
      desktop = base.desktop = await driver.health(target)
      const after = desktopIssue(desktop)
      if (after) return pending(after === 'inactive-window-required' ? 'import-return-required' : after)
      if (!desktop.registered || desktop.registrationState !== 'ready') {
        return pending(desktop.reason && desktop.reason !== 'bridge-registration-required'
          ? desktop.reason : 'import-unconfirmed')
      }
      base.registration = 'imported'
    } else if (desktop.registered) base.registration = 'existing'
    else return pending(desktop.reason || 'bridge-registration-required')
    // A cold editor may need the launcher's scoped reporting mode.
    const cold = desktop.reportingRequired === true &&
      ['tab-unavailable', 'menu-unavailable'].includes(desktop.reason)
    if ((!desktop.ready && !cold) || desktop.inactive !== true || desktop.menuBusy) {
      return pending(desktop.reason || 'desktop-not-ready')
    }
    confirmLocal()
    const result = await probe(target)
    const verified = ['desktop-key', 'plugin-key'].includes(result?.binding)
    check(result?.contentRead === false && (verified || result.binding === 'unverified') &&
      verified === result.verified && (!verified || target.fileKey), 'invalid-probe')
    if (target.fileKey && !verified) return { ...pending('pairing-required'), probe: result, pairingRequired: true }
    return { ...base, ready: true, probe: result, identityVerified: verified,
      pairingRequired: !verified, next: verified
        ? 'Use the same title and file key for reads. Check the write policy with creative-figma auth status.'
        : 'For a proposal, run creative-figma explore directly. It prompts for the pairing code. ' +
          'For standalone reads, start with creative-figma pair --title "Exact title". Check the write policy with creative-figma auth status.' }
  } catch (error) {
    const code = reason(error)
    if (['bridge-busy', 'bridge-not-idle', 'different-plugin', 'different-manifest',
      'unsafe-bridge-file', 'unsafe-private-directory', 'local-permission-denied'].includes(code)) throw error
    if (base.registration || Object.hasOwn(hints, code)) return pending(code)
    throw error
  }
}

function display(report) {
  const lines = ['Creative Figma CLI · Setup', '',
    '✓ Creative Figma Bridge ' + ({ created: 'created', repaired: 'completed', existing: 'already installed locally' })[report.bridge],
    '  ' + JSON.stringify(report.manifest)]
  const d = report.desktop
  if (d?.cache) lines.push('✓ Background helper ' + (d.cache === 'hit' ? 'reused' : 'compiled'))
  if (d?.accessibility) lines.push('✓ Accessibility permission available')
  if (d?.inactive && report.registration !== 'attempted') lines.push('✓ Figma Desktop in the background')
  if (report.registration === 'imported') lines.push('✓ Imported Creative Figma Bridge into Figma Desktop')
  else if (report.registration === 'existing') lines.push('✓ Existing bridge menu detected')
  if (report.ready) {
    lines.push('✓ Read-only connection verified. No design content exported.',
      report.identityVerified ? '✓ File key verified' : 'File identity still requires pairing.',
      '', 'Setup complete.', report.next)
  } else {
    lines.push('Setup incomplete (' + report.reason + ').', '', report.next)
  }
  return lines.join('\n')
}

export async function guide(job, run, {
  interactive = process.stdin.isTTY && process.stdout.isTTY,
  write = line => console.log(line)
} = {}) {
  if (!job.json && interactive) write(job.autoImport === false
    ? 'Checking the local bridge without opening a file picker…'
    : 'Checking the local bridge. If it is missing, setup may bring Figma and its file picker to the front.')
  const report = await run(job)
  write(job.json ? JSON.stringify(report, null, 2) : display(report))
  return report
}
