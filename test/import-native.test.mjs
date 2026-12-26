import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { initialize } from '../src/local.mjs'

test('native import uses the verified picker once, with safe failure and alias cleanup', {
  skip: process.platform !== 'darwin'
}, t => {
  const root = realpathSync(mkdtempSync(join('/private/tmp', 'cf-i-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'Test Home')
  const { manifest } = initialize(join(home, '.creative-figma'), { preserve: true })
  const swift = readFileSync(new URL('../desktop/background.swift', import.meta.url), 'utf8')
  // Run the actual menu, picker, alias and file checks against string IDs.
  // The compiler never sees the app, real home lookup or AX action APIs.
  const picker = swift.slice(swift.indexOf('func importBridge()'), swift.indexOf('if command == "Health"'))
    .replace(/func pickerHome\(\) -> URL\? \{[\s\S]*?\n\}/, 'func pickerHome() -> URL? { home }')
    .replaceAll('AXUIElementSetAttributeValue(', 'fixtureSelect(')
    .replaceAll('AXUIElementPerformAction(', 'fixtureAction(')
  assert.ok(picker.startsWith('func importBridge()'))
  assert.doesNotMatch(picker, /AXUIElement(?:PerformAction|SetAttributeValue)|NSWorkspace|AXIsProcessTrusted|(?:^|\n)\s*import\s|getpwuid|NSHomeDirectory|homeDirectoryForCurrentUser/)
  const code = readFileSync(new URL('support/import-picker.swift', import.meta.url), 'utf8')
    .replace('// BRIDGE DEFINITION', () => swift.slice(swift.indexOf('struct Target'), swift.indexOf('let reporting =')))
    .replace('// TEMPORARY MANIFEST', () => 'let file = URL(fileURLWithPath: ' + JSON.stringify(manifest) + ')')
    .replace('// NATIVE IMPORT', () => picker)
  execFileSync('/usr/bin/swift', ['-module-cache-path', join(root, 'modules'), '-'], {
    input: code, timeout: 180_000
  })
  assert.deepEqual(readdirSync(home), ['.creative-figma'])
})

test('the focus exception allows only setup, and stops permanently on takeover', {
  skip: process.platform !== 'darwin'
}, t => {
  const root = realpathSync(mkdtempSync(join('/private/tmp', 'cf-focus-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = readFileSync(new URL('../desktop/background.swift', import.meta.url), 'utf8')
  const policy = source.slice(source.indexOf('struct SetupFocus {'), source.indexOf('var focus = SetupFocus'))
  assert.doesNotMatch(policy, /NSWorkspace|AXUI|activate\(/)
  const input = `
    import Foundation
    ${policy}
    var editing = SetupFocus(caller: 1, editor: 2, importing: false)
    precondition(editing.permits(1, editorActive: false) && !editing.enter())
    editing.observe(2)
    precondition(editing.lost && !editing.permits(2, editorActive: true))
    editing.observe(1)
    precondition(!editing.permits(1, editorActive: false))
    var setup = SetupFocus(caller: 1, editor: 2, importing: true)
    precondition(!setup.permits(2, editorActive: true))
    precondition(setup.enter() && !setup.enter())
    precondition(!setup.permits(1, editorActive: false))
    setup.observe(2)
    precondition(setup.permits(2, editorActive: true) && !setup.permits(2, editorActive: false))
    var unexpected = setup
    unexpected.observe(1)
    precondition(unexpected.lost && !unexpected.leave())
    precondition(setup.leave() && !setup.permits(2, editorActive: true))
    setup.observe(1)
    precondition(setup.permits(1, editorActive: false) && !setup.permits(2, editorActive: true))
    for step in 0...3 {
      var lost = SetupFocus(caller: 1, editor: 2, importing: true)
      if step > 0 { precondition(lost.enter()) }
      if step > 1 { lost.observe(2) }
      if step > 2 { precondition(lost.leave()) }
      lost.observe(3)
      lost.observe(1)
      precondition(lost.lost && !lost.leave() && !lost.enter())
      precondition(!lost.permits(1, editorActive: false) && !lost.permits(2, editorActive: true))
    }
  `
  execFileSync('/usr/bin/swift', ['-module-cache-path', join(root, 'modules'), '-'], { input, timeout: 180_000 })
})
