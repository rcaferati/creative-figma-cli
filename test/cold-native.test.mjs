import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const source = readFileSync(new URL('../desktop/background.swift', import.meta.url), 'utf8')
let modules
after(() => { if (modules) rmSync(modules, { recursive: true, force: true }) })
function fixture(input) {
  modules ??= mkdtempSync(join(tmpdir(), 'cf-native-'))
  // Feed Swift a closed file. The synchronous stdin pipe can stall with
  // larger native fixtures on macOS under concurrent Node 22 tests.
  const file = join(modules, 'fixture.swift')
  writeFileSync(file, input, { mode: 0o600 })
  execFileSync('/usr/bin/swift', ['-module-cache-path', modules, file], { timeout: 120_000 })
}

function part(a, b, adapt = code => code) {
  const code = adapt(source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a) + 1)))
  assert.ok(code.startsWith(a) && code.length > a.length)
  assert.doesNotMatch(code, /AXUIElement(?:PerformAction|SetAttributeValue)|NSWorkspace|AXIsProcessTrusted|import |CGWindowList/)
  return code
}

test('only the keyed Pair item can be dispatched without the editor popup', () => {
  const gate = source.slice(source.indexOf('func coldDispatch()'), source.indexOf('func sendColdPair()'))
  assert.match(gate, /command == "Pair", request.backgroundKey != nil/)
  assert.equal(gate.match(/AXUIElementSetAttributeValue\(root, reporting as CFString,/g)?.length, 2)
  assert.doesNotMatch(gate, /performPress|AXUIElementPerformAction/)
  const code = part('func sendColdPair()', 'func watchSession()')
  assert.match(part('func clearForPairing(', 'func coldHealth()'), /notifications\(pin.editor\)\?\.isEmpty == true/)
  assert.match(code, /clearForPairing\(settle: true\).*\{ return reason \}/)
  assert.equal(code.match(/clearForPairing\(\)/g).length, 1)
  assert.match(code, /arm\(\).*nativeSurface\(pin.editor\),\s+let current = nativePairItem\(\), CFEqual\(current, item\)/)
  assert.match(code, /registered\(\), validTarget\(\), canPress\(current\), !incompleteAX, pipeStatus\(\) == 0\s+else \{ return "pair-start-interrupted" \}/)
  assert.match(code, /guard performPress\(current\) else \{ return "dispatch-interrupted" \}/)
  assert.equal(code.match(/performPress/g).length, 1)
  assert.doesNotMatch(source, /AXUIElementSetAttributeValue\([^\n]*(?:AXValue|AXSelected"|AXFocused|AXMain")/)
})

test('native keyed Pair checks the covered editor again after arming and never dispatches twice', {
  skip: process.platform !== 'darwin'
}, () => {
  fixture(`
    import Foundation
    typealias AXUIElement = String
    enum TabState { case selected }
    ${part('struct ColdPin', 'func offSpaceState()')}
    coldPin = ColdPin(offSpace: true, tab: "tab", editor: "editor")
    var scenario = "", armed = false, incompleteAX = false
    var actions: [String] = [], messages: [String] = []
    func run(_ state: TabState) -> String? {actions.append("editor"); return nil}
    func nativePairItem() -> String? { armed && scenario == "replaced" ? "other" : "Pair" }
    func stableNativeSurface() -> Bool { scenario != "covered" }
    func nativeSurface(_ e:String) -> Bool { precondition(armed && e == "matching"); return scenario != "exposed" }
    func coveredEditor() -> Bool { scenario != "exposed" }
    func clearForPairing(settle: Bool = false) -> String? {
      precondition(settle != armed)
      return armed && scenario == "notification" ? "editor-not-ready" : nil
    }
    func arm() -> Bool {
      precondition(!armed)
      armed = true
      return scenario != "cancel"
    }
    func CFEqual(_ a: String, _ b: String) -> Bool { a == b }
    func registered() -> Bool { scenario != "unregistered" }
    func validTarget() -> Bool { scenario != "target" }
    func canPress(_ item: String) -> Bool { scenario != "disabled" }
    func pipeStatus() -> Int { scenario == "eof" ? 1 : 0 }
    func performPress(_ item: String) -> Bool {
      precondition(armed)
      actions.append(item)
      return scenario != "uncertain"
    }
    func emit(_ line: String) { messages.append(line) }
    func watchSession() -> String? { scenario == "expired" ? "desktop-context-lost" : nil }
    ${part('func sendColdPair()', 'func watchSession()')}
    func check(_ mode: String, _ reason: String?, _ presses: [String], _ sent: Bool = false) {
      scenario = mode; actions = []; messages = []; armed = false
      incompleteAX = mode == "incomplete"
      precondition(sendColdPair() == reason, mode)
      precondition(actions == presses && messages == (sent ? ["SENT"] : []), mode)
    }
    check("otherSpace", "editor-off-space", [])
    precondition(!armed)
    coldPin = ColdPin(offSpace:false, tab:"tab", editor:"matching")
    for mode in ["cancel", "notification", "target", "unregistered", "disabled", "eof", "incomplete", "replaced"] {
      check(mode, "pair-start-interrupted", [])
    }
    check("uncertain", "dispatch-interrupted", ["Pair"])
    check("expired", "desktop-context-lost", ["Pair"], true)
    check("normal", nil, ["Pair"], true)
    check("covered", nil, ["editor"])
    check("exposed", "pair-start-interrupted", [])
    check("replaced", "pair-start-interrupted", [])
    check("notification", "pair-start-interrupted", [])
    check("uncertain", "dispatch-interrupted", ["Pair"])
    check("expired", "desktop-context-lost", ["Pair"], true)
    check("normal", nil, ["Pair"], true)
  `)
})

test('keyed health recognizes a covered native route only without an editor menu', {
  skip: process.platform !== 'darwin'
}, () => {
  const swift = `
    import Foundation
    typealias AXUIElement = String
    typealias CFArray = Any
    enum Result { case success }
    let root = "app", window = "window", reporting = "reporting"
    var flag: Bool? = false
    var incompleteAX = false, expanded = false, enabled = true, off = false
    var registration = "ready", available = true
    var actions = ["AXShowMenu", "AXScrollToVisible"]
    var items = ["popup"]
    var fallback = false
    func nativeSurface(_ e:String) -> Bool { fallback && items.isEmpty && e == "matching" }
    func controls(_ node: String) -> [String] { items }
    func children(_ node: String) -> [String] { [] }
    func role(_ node: String) -> String { "AXPopUpButton" }
    func attribute(_ node: String, _ key: String) -> Any? {
      if node == root && key == reporting { return flag }
      if key == "AXExpanded" { return expanded }
      if key == "AXEnabled" { return enabled }
      return nil
    }
    func AXUIElementCopyActionNames(_ node: String, _ names: inout CFArray?) -> Result {
      precondition(!off && node == "popup")
      names = actions
      return .success
    }
    func background() -> Bool { true }
    func pickerSheets() -> [String] { [] }
    func validTarget() -> Bool { true }
    func registered() -> Bool { registration == "ready" }
    func waitFor(_ timeout: Double, _ observe: () -> Readiness) -> Bool {
      precondition(timeout == 2)
      return observe() == .ready
    }
    func offSpaceState() -> Bool? { off }
    func registrationState() -> String { registration }
    func nativePairItem() -> String? { available ? "pair" : nil }
    func notifications(_ editor: String) -> Set<String>? { [] }
    func coldContext() -> String? {
      coldPin = ColdPin(offSpace: off, tab: "selected", editor: "matching")
      return nil
    }
    var result: [String: Any] = [:]
    func emit(_ line: String) {
      precondition(line.hasPrefix("HEALTH "))
      result = try! JSONSerialization.jsonObject(with: Data(line.dropFirst(7).utf8)) as! [String: Any]
    }
    func fail(_ reason: String) -> Never { fatalError(reason) }
    ${part('func busy(', 'signal(SIGPIPE')}
    ${part('enum Readiness', 'func waitFor(')}
    ${part('func popupReadiness()', 'func prepare(')}
    ${part('struct ColdPin', 'func offSpaceState()')}
    ${part('func idleEditor(', 'func coldDispatch()')}
    func check(_ reason: String?, reportingRequired: Bool = false) {
      coldHealth()
      precondition(result["ready"] as? Bool == (reason == nil))
      precondition(result["reason"] as? String == reason)
      precondition(result["launchVerified"] as? Bool == false)
      precondition(result["reportingRequired"] as? Bool == reportingRequired)
    }
    check("editor-not-ready", reportingRequired: true)
    flag = true
    check("editor-not-ready")
    flag = nil
    check("editor-not-ready")
    flag = false
    incompleteAX = true
    check("editor-not-ready")
    incompleteAX = false
    registration = "missing"
    check("bridge-registration-required")
    registration = "ready"
    available = false
    check("menu-unavailable")
    available = true
    actions.append("AXPress")
    check(nil)
    enabled = false
    check("editor-not-ready", reportingRequired: true)
    expanded = true
    check("menu-busy")
    expanded = false
    items = []
    check("editor-not-ready", reportingRequired: true)
    fallback = true
    check(nil)
    items = ["popup"]
    check("editor-not-ready", reportingRequired: true)
    items = []
    off = true
    check("editor-off-space")
    items = ["popup"]
    check("editor-off-space")
    available = false
    check("menu-unavailable")
    registration = "missing"
    check("bridge-registration-required")
  `
  fixture(swift)
})

test('keyed dispatch and idle restart checks scope reporting and only dispatch can send Pair', {
  skip: process.platform !== 'darwin'
}, () => {
  // Replace the two reporting writes before compiling. The synthetic editor
  // records attempts, including failed restoration, without importing AX.
  const dispatch = part('func coldDispatch()', 'func sendColdPair()', code =>
    code.replaceAll('AXUIElementSetAttributeValue(root, reporting as CFString, ', 'setReporting('))
  const swift = `
    import Foundation
    ${part('struct Target', 'let reporting =')}
    ${part('enum Readiness', 'func waitFor(')}
    typealias AXUIElement = String
    ${part('struct ColdPin', 'func offSpaceState()')}
    var command = "Pair"
    let root = "app", reporting = "reporting"
    let request = Target(title: "Poster", fileKey: nil, backgroundKey: "Expected123")
    let target = request, window = "window"
    var pinned: String?, windowError: String?, beforeEnable: String?
    var actionable = true, observed = 0, uncertainSpace = false, matchingTitle = true
    var native = false
    func stableNativeSurface() -> Bool { native && flag }
    enum TabState { case missing, selected, conflict }
    func windowIssue() -> String? { windowError }
    func title(_ item: String) -> String { matchingTitle ? target.title : "Other" }
    func identity() -> String { "unavailable" }
    func controls(_ item: String) -> [String] { [] }
    func idleEditor(_ items: [String]) -> Bool { !busy }
    func registrationState() -> String { installed ? "ready" : "missing" }
    func validTarget() -> Bool { coldContext() == nil }
    func tabState() -> TabState { .selected }
    let kCFBooleanTrue = true, kCFBooleanFalse = false
    enum Result { case success, failure }
    var flag = false, incompleteAX = false, installed = true, busy = false, off = false
    var popup = Readiness.pending
    var events: [String] = []
    var failure: String?, afterEnable: String?
    var enableFails = false, restoreFails = false, stuck = false
    func coldContext() -> String? {
      coldPin = ColdPin(offSpace: off, tab: "selected", editor: "matching")
      return flag ? afterEnable : beforeEnable
    }
    func popupReadiness() -> Readiness {
      if command == "RestartHealth", flag, actionable { observed += 1; return .ready }
      return popup
    }
    func registered() -> Bool { installed }
    func nativePairItem() -> String? { installed ? "pair" : nil }
    func clearForPairing(settle: Bool = false) -> String? {
      precondition(settle || command == "RestartHealth")
      return busy ? "menu-busy" : nil
    }
    func offSpaceState() -> Bool? { uncertainSpace ? nil : off }
    func background() -> Bool { true }
    func pipeStatus() -> Int { 0 }
    func attribute(_ node: String, _ key: String) -> Any? {
      precondition(node == root && key == reporting)
      return flag
    }
    func setReporting(_ value: Bool) -> Result {
      events.append(value ? "enable" : "restore")
      if value ? enableFails : restoreFails { return .failure }
      if value || !stuck { flag = value }
      return .success
    }
    func waitFor(_ timeout: Double, _ poll: () -> Readiness) -> Bool {
      precondition(command == "RestartHealth" || (flag && timeout == 12))
      for _ in 0..<4 {
        switch poll() {
        case .ready: return true
        case .refused: return false
        case .pending: continue
        }
      }
      return false
    }
    func sendColdPair() -> String? {
      events.append("pair")
      return failure
    }
    ${dispatch}
    ${part('func prepare(', 'func arm()')}
    ${part('func restartReadiness()', '// This is the sole activation boundary')}
    func check(_ reason: String?, _ expected: [String]) {
      events = []
      precondition(coldDispatch() == reason)
      precondition(events == expected)
      precondition(flag == (restoreFails || stuck))
    }
    installed = false
    check("editor-not-ready", [])
    installed = true
    busy = true
    check("menu-busy", [])
    busy = false
    popup = .ready
    check(nil, ["pair"])
    popup = .pending
    off = true
    check("editor-off-space", [])
    beforeEnable = "tab-unavailable"
    check("editor-off-space", [])
    beforeEnable = nil
    off = false
    check(nil, ["enable", "pair", "restore"])
    failure = "dispatch-interrupted"
    check("dispatch-interrupted", ["enable", "pair", "restore"])
    failure = "pair-start-interrupted"
    check("pair-start-interrupted", ["enable", "pair", "restore"])
    restoreFails = true
    check("reporting-restore-failed", ["enable", "pair", "restore"])
    flag = false
    restoreFails = false
    failure = nil
    afterEnable = "editor-key-unavailable"
    check("editor-key-unavailable", ["enable", "restore"])
    afterEnable = "document-mismatch"
    check("document-mismatch", ["enable", "restore"])
    afterEnable = nil
    enableFails = true
    check("reporting-unavailable", ["enable", "restore"])
    enableFails = false
    restoreFails = true
    check("reporting-restore-failed", ["enable", "pair", "restore"])
    flag = false
    restoreFails = false
    stuck = true
    check("reporting-restore-failed", ["enable", "pair", "restore"])

    flag = false
    stuck = false
    command = "RestartHealth"
    func restart(_ reason: String?, _ expected: [String] = []) {
      events = []
      observed = 0
      let original = flag
      let observedReason = restartReadiness()
      precondition(observedReason == reason, "expected \\(String(describing: reason)), got \\(String(describing: observedReason))")
      precondition(events == expected)
      precondition(stuck || flag == original)
    }
    windowError = "foreground"
    restart("foreground")
    windowError = nil
    off = true
    restart("other-desktop")
    off = false
    uncertainSpace = true
    restart("desktop-unconfirmed")
    uncertainSpace = false
    matchingTitle = false
    restart("target-ambiguous-or-unselected")
    matchingTitle = true
    incompleteAX = true
    restart("accessibility-incomplete")
    incompleteAX = false
    busy = true
    restart("menu-busy")
    busy = false
    pinned = "Wrong"
    restart("document-mismatch")
    pinned = nil
    beforeEnable = "editor-key-unavailable"
    afterEnable = "editor-key-unavailable"
    restart("editor-key-unavailable", ["enable", "restore"])
    beforeEnable = "tab-unavailable"
    afterEnable = "document-mismatch"
    restart("document-mismatch", ["enable", "restore"])
    beforeEnable = nil
    afterEnable = nil
    actionable = false
    restart("editor-not-ready", ["enable", "restore"])
    native = true
    restart(nil, ["enable", "restore"])
    native = false
    actionable = true
    restart(nil, ["enable", "restore"])
    precondition(observed == 2)
    flag = true
    restart(nil)
    flag = false
    stuck = true
    restart("reporting-restore-failed", ["enable", "restore"])
  `
  fixture(swift)
})

test('cold pairing pins a selected tab, editor and Space, rejects embedded URLs and ambiguous codes', {
  skip: process.platform !== 'darwin'
}, () => {
  const swift = `
    import Foundation
    ${part('struct Target', 'let reporting =')}
    ${part('func documentKey', 'var incompleteAX')}
    ${part('func unique', 'func submenu')}
    typealias AXUIElement = String
    let target = Target(title:"Poster",fileKey:nil,backgroundKey:"Expected123")
    let request = target
    let window = "main", originalMain = window
    var pinned: String?
    var inactive = true, off: Bool? = true
    var incompleteAX = false
    func uptime() -> Double { ProcessInfo.processInfo.systemUptime }
    var all = ["a"], selected = ["a"]
    var tree = ["main":["shell","editor"], "shell":["nested"], "editor":["notice","nested"]]
    var urls = ["editor":"https://www.figma.com/design/Expected123/Title", "nested":"https://figma.com/file/Wrong"]
    var text = ["nested":"Creative Figma Bridge · 12345678"]
    func attribute(_ n:String,_ key:String) -> Any? {
      if key == "AXURL" { return urls[n] }
      if key == "AXSelected" { return selected.contains(n) }
      return text[n]
    }
    func role(_ n:String) -> String {
      ["editor","shell","nested","replacement"].contains(n) ? "AXWebArea" : "AXGroup"
    }
    func children(_ n:String) -> [String] { tree[n] ?? [] }
    func title(_ n:String) -> String { "Poster" }
    func matches(_ n:String,_ expected:String) -> Bool { title(n) == expected }
    func background() -> Bool { inactive }
    func windowIssue() -> String? { inactive ? nil : "figma-foreground" }
    func tabs(_ n:String) -> [String] { all }
    func tabGroup(_ n:String) -> String? { "group" }
    func identity() -> String { "unavailable" }
    func offSpaceState() -> Bool? { off }
    func CFEqual(_ x:String,_ y:String) -> Bool { x == y }
    ${part('struct ColdPin', 'func offSpaceState()')}
    ${part('func editorRoots(', 'func nativePairItem()')}
    ${part('func notifications(', 'func pairingNotification()')}
    inactive = false
    precondition(coldContext() == "figma-foreground")
    inactive = true
    all = []
    precondition(coldContext() == "tab-unavailable")
    all = ["a","b"]
    precondition(coldContext() != nil)
    all = ["a"]
    selected = []
    precondition(coldContext() != nil)
    selected = ["a"]
    off = nil
    precondition(coldContext() != nil)
    off = true
    tree["main"] = ["shell"]
    urls["nested"] = urls["editor"]
    precondition(coldContext() == "editor-key-unavailable")
    tree["main"] = ["shell","editor"]
    urls["shell"] = urls["editor"]
    precondition(coldContext() == "document-mismatch")
    urls["shell"] = nil
    pinned = "Other"
    precondition(coldContext() == "document-mismatch")
    pinned = nil
    precondition(coldContext() == nil)
    off = false
    precondition(coldContext() == "desktop-context-lost")
    off = true
    all = ["b"]
    selected = ["b"]
    precondition(coldContext() == "desktop-context-lost")
    all = ["a"]
    selected = ["a"]
    urls["replacement"] = urls["editor"]
    tree["main"] = ["replacement"]
    precondition(coldContext() == "desktop-context-lost")
    tree["main"] = ["editor"]
    urls["editor"] = "https://figma.com/file/Other"
    precondition(coldContext() == "document-mismatch")
    precondition(notifications("editor")?.isEmpty == true)
    text["notice"] = bridge + " · 01234567"
    precondition(notifications("editor") == ["01234567"])
    text["notice"] = bridge + " · 012345678"
    precondition(notifications("editor") == nil)
    text["notice"] = bridge + " · 11111111"
    tree["editor"] = ["notice","duplicate"]
    text["duplicate"] = bridge + " · 22222222"
    precondition(notifications("editor")?.count == 2)
    incompleteAX = true
    precondition(notifications("editor") == nil)
  `
  fixture(swift)
})

// Use string handles for AX elements. Run the same popup traversal and cleanup
// that both visible-window launch paths use, with no Desktop or UI access.
test('editor readiness waits passively and only the interrupted owner can close its menu', {
  skip: process.platform !== 'darwin'
}, () => {
  const swift = `
    import Foundation
    typealias AXUIElement = String
    ${part('struct Target', 'let reporting =')}
    ${part('enum Readiness', 'func waitFor(')}
    ${part('func unique(', 'func submenu(')}
    ${part('func busy(', 'func canPress(')}
    ${part('struct ColdPin', 'func offSpaceState()')}
    enum TabState { case selected, missing, conflict }
    let window = "window", main = "Main menu", command = "Pair"
    var request = Target(title: "Poster", fileKey: nil, backgroundKey: "Expected123")
    coldPin = ColdPin(offSpace: false, tab: "tab", editor: "editor")
    let path = [main, "Plugins", "Development", bridge, command]
    var scenario = "", watches = 0, polls = 0, arms = 0
    var actions: [String] = [], messages: [String] = [], items: [String] = []
    var incompleteAX = false, inactive = true, valid = true, installed = true
    var open: Bool? = false, sheets: [String] = []
    func CFEqual(_ a: String, _ b: String) -> Bool { a == b }
    func role(_ item: String) -> String { [main, "new"].contains(item) ? "AXPopUpButton" : "AXMenuItem" }
    func matches(_ item: String, _ expected: String) -> Bool {
      (["new": main, "other": "Plugins"][item] ?? item) == expected
    }
    func attribute(_ item: String, _ key: String) -> Any? {
      precondition(key == "AXExpanded")
      return open
    }
    func controls(_ node: String) -> [String] { items }
    func pickerSheets() -> [String] { sheets }
    func background() -> Bool { inactive }
    func validTarget() -> Bool { inactive && valid }
    func tabState() -> TabState { .selected }
    func identity() -> String { "unavailable" }
    func registered() -> Bool { installed }
    func registrationState() -> String { installed ? "ready" : "missing" }
    func canPress(_ item: String) -> Bool {
      if scenario == "closes-during-check" && item == main && open == true { open = false }
      return !(scenario == "disabled" && item == main && open == true)
    }
    func notifications(_ editor: String) -> Set<String>? {
      if actions.isEmpty && scenario == "early-notice" { return ["12345678"] }
      if actions.count == 4 {
        if scenario == "late-notice" { return ["12345678"] }
        if scenario == "late-target" { valid = false }
        if scenario == "late-unregistered" { installed = false }
        if scenario == "late-replaced" { items[0] = "new" }
        if scenario == "late-closed" { open = false }
      }
      return []
    }
    func pipeStatus() -> Int { scenario == "eof" && actions.count == 4 ? 1 : 0 }
    func emit(_ line: String) { messages.append(line) }
    func watchSession() -> String? { watches += 1; return nil }
    func waitFor(_ timeout: Double, _ observe: () -> Readiness) -> Bool {
      for index in 1...4 {
        if timeout == 2 {
          polls += 1
          if scenario == "settles" && index == 3 { open = false; items = [main] }
        }
        if !inactive || pipeStatus() != 0 { return false }
        switch observe() {
        case .ready: return true
        case .refused: return false
        case .pending: continue
        }
      }
      return false
    }
    func arm(_ current: () -> Bool) -> Bool {
      arms += 1
      precondition(arms == 1)
      if request.backgroundKey != nil {
        precondition(!open! && actions.isEmpty && current())
        switch scenario {
        case "cancel": return false
        case "inactive": inactive = false
        case "target": valid = false
        case "unregistered": installed = false
        case "sheet": sheets = ["picker"]
        case "incomplete": incompleteAX = true
        case "user-takeover": open = true; items.append("user-menu")
        default: break
        }
        return true
      }
      precondition(actions == path.dropLast().map { $0 })
      precondition(current())
      switch scenario {
      case "cancel": return false
      case "reopened":
        open = false
        precondition(!current())
        open = true
        return false
      case "inactive": inactive = false
      case "target": valid = false
      case "unregistered": installed = false
      case "sheet": sheets = ["picker"]
      case "incomplete": incompleteAX = true
      case "closed": open = false
      case "unknown": open = nil
      case "replaced": items[0] = "new"
      case "other-menu": items[1] = "other"
      case "duplicate": items.append("new")
      case "disabled", "closes-during-check", "close-failed": return false
      default: break
      }
      return true
    }
    func performPress(_ item: String) -> Bool {
      if request.backgroundKey != nil { precondition(arms == 1) }
      actions.append(item)
      if item == main && open == true {
        precondition(validTarget() && registered() && sheets.isEmpty && !incompleteAX)
        open = false
        return scenario != "close-failed"
      }
      precondition(item == path[actions.count - 1])
      if item == main { open = true }
      if actions.count < path.count { items.append(path[actions.count]) }
      return !(scenario == "open-failed" && item == main ||
        scenario == "submenu-failed" && item == "Development" ||
        scenario == "command-failed" && item == command)
    }
    ${part('func popupReadiness()', 'func arm()')}
    ${part('func idleEditor(', 'func clearForPairing(')}
    ${part('struct EditorMenu', 'func performPress(')}
    ${part('func run(', 'struct ColdPin')}
    func check(_ mode: String, _ expected: [String], keyed: Bool = false) {
      request.backgroundKey = keyed ? "Expected123" : nil
      scenario = mode
      watches = 0; polls = 0; arms = 0; messages = []; actions = []; sheets = []
      incompleteAX = false; inactive = true; valid = true; installed = true
      open = false; items = [main]
      if ["user", "settles"].contains(mode) { open = true; items.append("user-menu") }
      if mode == "dialog" { sheets = ["dialog"] }
      let ready = initialControls(settle: true).map(idleEditor) == true
      precondition(actions.isEmpty && polls == (mode == "user" ? 4 : mode == "settles" ? 3 : 0))
      let result = ready ? run(.selected) : "menu-busy"
      let sent = ["normal", "settles"].contains(mode)
      precondition(actions == expected, mode)
      let failure = keyed && !actions.contains(command) ? "pair-start-interrupted" : "dispatch-interrupted"
      precondition(result == (!ready ? "menu-busy" : sent ? nil : failure), mode)
      if keyed { precondition(arms == (ready ? 1 : 0), mode) }
      precondition(messages == (sent ? ["SENT"] : []) && watches == (sent ? 1 : 0))
    }
    let walked = Array(path.dropLast())
    check("user", [])
    check("dialog", [])
    check("settles", path)
    check("normal", path)
    check("open-failed", [main])
    check("submenu-failed", Array(path.prefix(3)) + [main])
    check("command-failed", path)
    for mode in ["cancel", "close-failed", "eof"] { check(mode, walked + [main]) }
    for mode in ["inactive", "target", "unregistered", "sheet", "incomplete", "closed", "reopened", "unknown",
      "replaced", "other-menu", "duplicate", "disabled", "closes-during-check"] { check(mode, walked) }
    check("normal", path, keyed: true)
    check("settles", path, keyed: true)
    for mode in ["user", "dialog", "cancel", "inactive", "target", "unregistered", "sheet", "incomplete",
                 "user-takeover", "early-notice"] { check(mode, [], keyed: true) }
    check("open-failed", [main], keyed: true)
    check("submenu-failed", Array(path.prefix(3)) + [main], keyed: true)
    check("command-failed", path, keyed: true)
    for mode in ["eof", "late-notice"] { check(mode, walked + [main], keyed: true) }
    for mode in ["late-target", "late-unregistered", "late-replaced", "late-closed"] {
      check(mode, walked, keyed: true)
    }
  `
  fixture(swift)
})

test('coverage binds a single editor window and requires opaque coverage on every screen', {
  skip:process.platform !== 'darwin'
}, () => {
  fixture(`
    import Foundation
    import CoreGraphics
    ${part('func windowCovered(', 'struct RouteOrigin')}
    let screens = [CGRect(x:0,y:0,width:700,height:900), CGRect(x:700,y:0,width:500,height:900)]
    func row(_ owner:Int32, _ x:Double, _ width:Double, _ alpha:Double = 1)->[String:Any] {
      let frame = CGRect(x:x,y:0,width:width,height:800)
      return [kCGWindowOwnerPID as String:owner,kCGWindowBounds as String:frame.dictionaryRepresentation,
         kCGWindowLayer as String:0,kCGWindowAlpha as String:alpha]
    }
    let left = row(1,0,700), right = row(1,700,500)
    let main = row(2,320,800), accessory = row(2,400,100)
    func covered(_ rows:[[String:Any]])->Bool { windowCovered(rows,screens,editor:2,caller:1) }
    precondition(covered([left,right,main]))
    precondition(!covered([left,main,right]))
    precondition(!covered([left,row(1,700,500,0.9),main]))
    precondition(!covered([left,accessory,main]))
    precondition(!covered([left,right,main,accessory]))
    precondition(!covered([left,right]))
  `)
})

test('covered switching, keyed editor identity, failed dispatch and restoration use one guarded route', {
  skip:process.platform !== 'darwin'
}, () => {
  const open = source.slice(source.indexOf('func openFile('),source.indexOf('func confirmTab('))
  assert.match(open,/config.activates = false/)
  assert.match(open,/config.createsNewApplicationInstance = false/)
  assert.match(open,/config.promptsUserIfNeeded = false/)
  assert.match(open,/opened\?\.processIdentifier == app.processIdentifier/)
  const route = part('func routeToEditor(', 'if command == "Health"', text =>
    text.slice(0,text.indexOf('  // A cleanup failure takes precedence'))+'  _ = prior\n  return perform()\n}')
  fixture(`
    import Foundation
    struct Target { let title:String; var backgroundKey:String? }
    typealias AXUIElement = Int
    ${part('struct RouteOrigin', 'func currentEditorKey')}
    let target = Target(title:"Destination",backgroundKey:"B")
    var request = target, originalTitle = "Origin", selected = "Origin", scenario = ""
    var events = [String](), routeKind = "", incompleteAX = false
    var covered = true, clock = 0.0
    let root = 3, window = 4, reporting = "reporting"
    func attribute(_ r:Int,_ key:String) -> Any? {
      key == "AXSelected" ? (r == 1 ? selected == "Origin" : selected == target.title) : true
    }
    func uptime() -> Double { clock += 0.6; return clock }
    func tabs(_ e:Int) -> [Int] {
      if scenario == "duplicate" { return [1,2,3] }
      return scenario == "missing" && events.isEmpty ? [1] : [1,2]
    }
    func matches(_ e:Int,_ name:String) -> Bool { name == (e == 1 ? "Origin" : target.title) }
    func tabGroup(_ e:Int) -> Int? { 0 }
    func canPress(_ e:Int) -> Bool { true }
    func nativePairItem() -> Int? { 5 }
    ${part('func unique(', 'func submenu(')}
    func CFEqual(_ a:Int,_ b:Int) -> Bool { a == b }
    func title(_ w:Int) -> String { selected }
    func windowIssue() -> String? { scenario == "active" ? "figma-foreground" : nil }
    func registered() -> Bool { true }
    func checkCoverage() -> Bool { covered && scenario != "visible" }
    ${part('var routeCoverageLost', 'func checkCoverage(')}
    func offSpaceState() -> Bool? { false }
    func idleEditor(_ items:Int) -> Bool { true }
    func controls(_ w:Int) -> Int { 1 }
    func restartReadiness() -> String? { nil }
    func coldDispatch() -> String? {
      events.append("pair")
      if scenario == "takeover" { selected = "Elsewhere" }
      if scenario == "uncovered" {
        covered = false
        precondition(!coveredEditor())
        covered = true
      }
      return scenario == "dispatch" ? "dispatch-interrupted" : nil
    }
    enum Readiness { case refused, pending, ready }
    func waitFor(_ n:Int,_ body:()->Readiness) -> Bool { body() == .ready }
    ${part('func sameDestination(', '// For an absent document')}
    func pipeStatus() -> Int { 0 }
    func performPress(_ item:Int) -> Bool {
      events.append(item == 1 ? "restore" : "tab")
      selected = item == 1 ? "Origin" : target.title
      return true
    }
    func openFile(_ key:String) -> Bool { events.append("open-"+key); selected = target.title; return true }
    ${part('func selectedEditorTab(', '// After a tab change')}
    func routedEditor(_ key:String) -> String? {
      precondition(key == currentEditorKey())
      events.append("verify-" + key)
      return scenario == "loading" ? "route-editor-unavailable" : nil
    }
    func emit(_ text:String) {}
    func currentEditorKey() -> String? {
      if selected == "Origin" { return "A" }
      return scenario == "wrong-key" ? "C" : "B"
    }
    ${route}
    func expect(_ mode:String, _ expected:[String], _ error:String? = nil, probe:Bool = false) {
      scenario = mode; originalTitle = "Origin"; selected = originalTitle; events = []
      routeKind = "selected"; routeCoverageLost = false
      precondition(routeToEditor(probe) == error && events == expected, mode)
      precondition(mode == "takeover" || mode == "uncovered" || selected == "Origin")
    }
    expect("active", [], "figma-foreground")
    expect("visible", [], "route-view-busy")
    expect("duplicate", [], "route-unavailable")
    expect("missing", [], probe:true)
    expect("missing", ["open-B","verify-B","pair","restore"])
    expect("loading", ["tab","verify-B","restore"], "route-editor-unavailable")
    expect("wrong-key", ["tab","restore"], "route-target-unconfirmed")
    expect("existing", ["tab","verify-B","pair","restore"])
    expect("dispatch", ["tab","verify-B","pair","restore"], "dispatch-interrupted")
    expect("takeover", ["tab","verify-B","pair"], "route-restore-unconfirmed")
    expect("uncovered", ["tab","verify-B","pair"], "route-restore-unconfirmed")
  `)
})

test('a routed editor must settle before pinning even when the tab title and URL already match', {
  skip:process.platform !== 'darwin'
}, () => {
  fixture(`
    typealias AXUIElement = Int
    enum Readiness { case ready, refused, pending }
    struct Pin { let editor:Int; let offSpace:Bool }
    let window = 0
    var incompleteAX = false, current = 0, pins = 0
    var coldPin:Pin?
    var roots = [Int]()
    func editorRoots(_ w:Int) -> [Int] { [current] }
    func editorKey(_ e:Int) -> String? { e == 0 ? "wrong" : "B" }
    func coveredEditor() -> Bool { true }
    func CFEqual(_ a:Int, _ b:Int) -> Bool { a == b }
    func coldContext() -> String? {
      pins += 1; coldPin = Pin(editor:current,offSpace:false); return nil
    }
    func popupReadiness() -> Readiness { current == 1 ? .pending : .ready }
    var alternative = false
    func nativeSurface(_ e:Int) -> Bool { alternative && e == 1 }
    func waitFor(_ n:Int,_ test:()->Readiness) -> Bool {
      for root in roots {
        current = root
        if test() == .ready { return true }
      }
      return false
    }
    ${part('func routedEditor(', 'func routeToEditor(')}
    roots = [0,0]; precondition(routedEditor("B") == "route-target-unconfirmed")
    roots = [1,1]; precondition(routedEditor("B") == "route-editor-unavailable")
    roots = [2,3,4]; precondition(routedEditor("B") != nil && pins == 0)
    roots = [1,2,3,3]; precondition(routedEditor("B") == nil && current == 3 && pins == 1)
    alternative = true
    roots = [1,1]; precondition(routedEditor("B") == nil && current == 1 && pins == 2)
  `)
})

test('restoration uses two fresh samples, never overwrites a takeover and never presses twice', {
  skip:process.platform !== 'darwin'
}, () => {
  const restore = part('func restoreTab(', '// After a tab change')
  fixture(`
    import Foundation
    typealias AXUIElement = Int
    struct Target { let title:String; let backgroundKey:String? }
    struct RouteOrigin { let tab:Int; let key:String; let destination:Int?; let name:String }
    let target = Target(title:"Destination",backgroundKey:"B"), request = target
    let origin = RouteOrigin(tab:1,key:"A",destination:2,name:"Origin")
    let window = 4
    var name = target.title, key = "B", incompleteAX = true
    var presses = 0, samples = 0, clock = 0.0, scenario = ""
    func uptime() -> Double { clock += 0.6; return clock }
    func title(_ e:Int) -> String { name }
    func currentEditorKey() -> String { key }
    func CFEqual(_ a:Int, _ b:Int) -> Bool { a == b }
    func coveredEditor() -> Bool { scenario != "uncovered" || samples == 0 }
    func canPress(_ e:Int) -> Bool { true }
    func tabs(_ e:Int) -> [Int] { scenario == "duplicate" ? [1,1,2] : [1,2] }
    func tabGroup(_ e:Int) -> Int? { 0 }
    func attribute(_ e:Int, _ key:String) -> Any? { false }
    func matches(_ e:Int,_ s:String) -> Bool { e == 1 }
    func unique(_ items:[Int], _ include:(Int)->Bool) -> Int? {
      let candidates = items.filter(include)
      return candidates.count == 1 ? candidates[0] : nil
    }
    func selectedEditorTab(_ t:String, _ k:String, _ e:Int?) -> Int? {
      samples += 1
      if scenario == "takeover" { name = "Elsewhere"; return nil }
      if scenario == "stale" && samples == 1 { incompleteAX = true; return nil }
      if scenario == "rename" && samples == 2 { key = "C" }
      return key == k && name == t ? e : nil
    }
    func performPress(_ e:Int) -> Bool {
      precondition(samples >= 2 && !incompleteAX && e == 1)
      presses += 1
      if scenario != "unanswered" { name = "Origin"; key = "A" }
      return false // Transport failure can still mean the press arrived.
    }
    func emit(_ line:String) {}
    ${restore}
    for mode in ["stale","takeover","uncovered","duplicate","rename","unanswered","already"] {
      scenario = mode; presses = 0; clock = 0; samples = 0; incompleteAX = true
      name = mode == "already" ? "Origin" : target.title
      key = mode == "already" ? "A" : "B"
      let ok = restoreTab(origin)
      precondition(ok == (mode == "stale" || mode == "already"))
      precondition(presses == (mode == "stale" || mode == "unanswered" ? 1 : 0))
      precondition(incompleteAX)
    }
  `)
})
