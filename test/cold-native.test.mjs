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
  assert.match(code, /arm\(\).*nativePairItem\(\).*CFEqual\(current, item\)/)
  assert.match(code, /registered\(\), validTarget\(\), canPress\(current\), !incompleteAX, pipeStatus\(\) == 0\s+else \{ return "pair-start-interrupted" \}/)
  assert.match(code, /guard performPress\(current\) else \{ return "dispatch-interrupted" \}/)
  assert.equal(code.match(/performPress/g).length, 1)
  assert.doesNotMatch(source, /AXUIElementSetAttributeValue\([^\n]*(?:AXValue|AXSelected"|AXFocused|AXMain")/)
})

test('off-Space keyed Pair distinguishes pre-press refusals from uncertain delivery', {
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
    func run(_ state: TabState) -> String? { fatalError("unexpected popup") }
    func nativePairItem() -> String? { armed && scenario == "replaced" ? "other" : "Pair" }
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
    for mode in ["cancel", "notification", "target", "unregistered", "disabled", "eof", "incomplete", "replaced"] {
      check(mode, "pair-start-interrupted", [])
    }
    check("uncertain", "dispatch-interrupted", ["Pair"])
    check("expired", "desktop-context-lost", ["Pair"], true)
    check("normal", nil, ["Pair"], true)
  `)
})

test('keyed health requires a pressable Main menu only on the current Space', {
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
    off = true
    check(nil)
    items = ["popup"]
    check(nil)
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
    check(nil, ["pair"])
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
    check("editor-not-ready", ["enable", "restore"])
    afterEnable = "document-mismatch"
    check("editor-not-ready", ["enable", "restore"])
    afterEnable = nil
    enableFails = true
    check("editor-not-ready", ["enable", "restore"])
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
      precondition(restartReadiness() == reason)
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
    restart("editor-key-unavailable")
    beforeEnable = "tab-unavailable"
    afterEnable = "document-mismatch"
    restart("editor-not-ready", ["enable", "restore"])
    beforeEnable = nil
    afterEnable = nil
    actionable = false
    restart("editor-not-ready", ["enable", "restore"])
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
