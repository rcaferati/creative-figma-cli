// One process per check or dispatch. Only SetupTitle returns a tab title
// over the private controller pipe, never in a public diagnostic.
import AppKit
import ApplicationServices

struct Target: Decodable {
  let title: String
  let fileKey: String?
  var manifest: String? = nil
  var backgroundKey: String? = nil
}

let bridge = "Creative Figma Bridge"
let commands = ["Read only", "Pair"]
let reporting = "AXManualAccessibility"
func emit(_ line: String) {
  print(line)
  fflush(stdout)
}
func fail(_ reason: String) -> Never {
  emit("ERROR " + reason)
  exit(1)
}
func documentKey(_ document: String) -> String? {
  guard let url = URLComponents(string: document), url.scheme == "https",
    ["figma.com", "www.figma.com"].contains(url.percentEncodedHost?.lowercased() ?? ""),
    url.user == nil, url.password == nil, url.port == nil else { return nil }
  let path = url.percentEncodedPath.components(separatedBy: "/")
  guard (3...4).contains(path.count), ["design", "file"].contains(path[1]),
    path[2].range(of: "^[A-Za-z0-9]+$", options: .regularExpression) != nil else { return nil }
  return path[2]
}

// A missing optional attribute is normal. A lost AX connection invalidates
// a background launch, even if a later lookup happens to succeed.
var incompleteAX = false
func attribute(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var object: CFTypeRef?
  let status = AXUIElementCopyAttributeValue(e, name as CFString, &object)
  guard status == .success else {
    if status != .attributeUnsupported && status != .noValue { incompleteAX = true }
    return nil
  }
  return object
}
func child(_ e: AXUIElement, _ name: String) -> AXUIElement? {
  guard let v = attribute(e, name), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}
func children(_ e: AXUIElement) -> [AXUIElement] {
  attribute(e, "AXChildren") as? [AXUIElement] ?? []
}
func title(_ e: AXUIElement) -> String { attribute(e, "AXTitle") as? String ?? "" }
func role(_ e: AXUIElement) -> String { attribute(e, "AXRole") as? String ?? "" }
func matches(_ item: AXUIElement, _ name: String) -> Bool {
  ["AXTitle", "AXDescription", "AXValue"].contains { attribute(item, $0) as? String == name }
}
func unique(_ items: [AXUIElement], _ include: (AXUIElement) -> Bool) -> AXUIElement? {
  let found = items.filter(include)
  return found.count == 1 ? found[0] : nil
}
func submenu(_ item: AXUIElement, _ label: String) -> AXUIElement? {
  guard let child = unique(children(item), { title($0) == label }) else { return nil }
  return unique(children(child)) { role($0) == "AXMenu" }
}
func tabs(_ top: AXUIElement, _ depth: Int = 0, _ inside: Bool = false) -> [AXUIElement] {
  if depth > 20 { return [] }
  let kind = role(top)
  if kind == "AXSheet" { return [] }
  if kind == "AXRadioButton" && inside { return [top] }
  if kind == "AXWebArea" && depth > 10 { return [] }
  return children(top).flatMap { tabs($0, depth + 1, inside || kind == "AXTabGroup") }
}
func tabGroup(_ tab: AXUIElement) -> AXUIElement? {
  var parent = child(tab, "AXParent")
  for _ in 0..<10 {
    guard let item = parent else { return nil }
    if role(item) == "AXTabGroup" { return item }
    parent = child(item, "AXParent")
  }
  return nil
}
func controls(_ node: AXUIElement, _ depth: Int = 0) -> [AXUIElement] {
  if depth > 23 { return [] }
  let kind = role(node)
  if kind == "AXTabGroup" || kind == "AXSheet" { return [] }
  if kind == "AXMenuItem" || (kind == "AXPopUpButton" && matches(node, "Main menu")) {
    return [node]
  }
  return children(node).flatMap { controls($0, depth + 1) }
}
func busy(_ items: [AXUIElement]) -> Bool {
  items.contains { role($0) == "AXMenuItem" || attribute($0, "AXExpanded") as? Bool == true }
}
func canPress(_ item: AXUIElement) -> Bool {
  var actions: CFArray?
  return attribute(item, "AXEnabled") as? Bool == true &&
    AXUIElementCopyActionNames(item, &actions) == .success &&
    (actions as? [String])?.contains("AXPress") == true
}

signal(SIGPIPE, SIG_IGN)
guard CommandLine.arguments.count == 2, let command = CommandLine.arguments.last,
  ["Health", "RestartHealth", "RouteHealth", "Import", "SetupTitle"].contains(command) || commands.contains(command),
  let line = readLine(), let request = try? JSONDecoder().decode(Target.self, from: Data(line.utf8)),
  (request.manifest != nil) == (command == "Import"),
  !["RouteHealth","RestartHealth"].contains(command) || request.backgroundKey != nil,
  request.backgroundKey.map({ key in
    ["Health", "RestartHealth", "RouteHealth", "Pair"].contains(command) && request.fileKey == nil && !request.title.isEmpty &&
      key.range(of: "\\A[A-Za-z0-9]{1,128}\\z", options: .regularExpression) != nil
  }) ?? true,
  !request.title.isEmpty || (!commands.contains(command) && request.fileKey == nil)
  else { fail("invalid-request") }
guard AXIsProcessTrusted() else { fail("accessibility-required") }
let ws = NSWorkspace.shared
let apps = ws.runningApplications.filter { $0.bundleIdentifier == "com.figma.Desktop" }
guard apps.count == 1, let app = apps.first else { fail("expected-one-figma") }
let root = AXUIElementCreateApplication(app.processIdentifier)
AXUIElementSetMessagingTimeout(root, 2)
guard let caller = ws.frontmostApplication else { fail("inactive-window-required") }
guard let originalMain = child(root, "AXMainWindow") else {
  if app.isHidden { fail("figma-hidden") }
  if app.isActive || caller.processIdentifier == app.processIdentifier { fail("figma-foreground") }
  if let windows = attribute(root, "AXWindows") as? [AXUIElement], !windows.isEmpty,
    windows.allSatisfy({ attribute($0, "AXMinimized") as? Bool == true }) { fail("window-minimized") }
  fail("inactive-window-required")
}
let initial = caller.processIdentifier
// A selected tab can belong to a second, already visible editor window.
// Pin it separately. Neither the main nor focused window may be moved.
var originalTitle = title(originalMain)
let target = request.title.isEmpty && ["Import", "SetupTitle"].contains(command)
  ? Target(title: originalTitle, fileKey: nil, manifest: request.manifest) : request
let visible = attribute(root, "AXWindows") as? [AXUIElement] ?? []
let window = selectedWindow(visible, originalMain, target.title)

// All commands start with the editor inactive. Only setup's Import command
// can request one transfer to Figma and one return to the original app.
// Once a third application takes over, never take focus back from it.
struct SetupFocus {
  enum Phase { case background, entering, active, returning }
  let caller: pid_t
  let editor: pid_t
  let importing: Bool
  private(set) var phase: Phase = .background
  private(set) var lost = false

  mutating func enter() -> Bool {
    guard importing, !lost, phase == .background, caller != editor else { return false }
    phase = .entering
    return true
  }
  mutating func observe(_ pid: pid_t?) {
    guard !lost else { return }
    switch phase {
    case .background: if pid != caller { lost = true }
    case .entering:
      if pid == editor { phase = .active }
      else if pid != caller { lost = true }
    case .active: if pid != editor { lost = true }
    case .returning:
      if pid == caller { phase = .background }
      else if pid != editor { lost = true }
    }
  }
  mutating func leave() -> Bool {
    guard !lost, phase == .active else { return false }
    phase = .returning
    return true
  }
  func permits(_ pid: pid_t?, editorActive: Bool) -> Bool {
    guard !lost, caller != editor else { return false }
    if phase == .active { return importing && pid == editor && editorActive }
    return phase == .background && pid == caller && !editorActive
  }
}

var focus = SetupFocus(caller: initial, editor: app.processIdentifier, importing: command == "Import")
let watcher = ws.notificationCenter.addObserver(
  forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
) { event in
  let activated = event.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
  focus.observe(activated?.processIdentifier)
}

func windowIssue() -> String? {
  CFRunLoopRunInMode(.defaultMode, 0, false)
  let current = ws.frontmostApplication?.processIdentifier
  if app.isHidden { return "figma-hidden" }
  if focus.phase == .background && (app.isActive || current == app.processIdentifier) {
    return "figma-foreground"
  }
  guard focus.permits(current, editorActive: app.isActive), !app.isTerminated else {
    return "desktop-context-lost"
  }
  let minimized = attribute(window, "AXMinimized") as? Bool
  if minimized == true { return "window-minimized" }
  guard minimized == false,
    let main = child(root, "AXMainWindow"), let focused = child(root, "AXFocusedWindow"),
    CFEqual(main, originalMain), title(main) == originalTitle else { return "inactive-window-required" }
  if CFEqual(focused, originalMain) { return nil }
  let attached = pickerSheets()
  guard attached.count == 1 && CFEqual(focused, attached[0]) else { return "inactive-window-required" }
  return focus.phase == .active && command == "Import" && CFEqual(window, originalMain) ? nil : "menu-busy"
}
func background() -> Bool { windowIssue() == nil }
func registrationState() -> String {
  // Ordinary dispatch uses the editor. Only keyed pairing uses the native Pair item.
  guard let bar = child(root, "AXMenuBar"), let plugins = submenu(bar, "Plugins"),
    let dev = submenu(plugins, "Development"),
    let reload = unique(children(dev), { title($0) == "Hot reload plugin" }) else { return "unknown" }
  if !(attribute(reload, "AXMenuItemMarkChar") as? String ?? "").isEmpty { return "hot-reload" }
  if !children(dev).contains(where: { title($0) == bridge }) { return "missing" }
  guard let actions = submenu(dev, bridge), children(actions).map(title) == commands else { return "conflict" }
  return "ready"
}
func registered() -> Bool { registrationState() == "ready" }
enum TabState { case missing, selected, conflict }
var pinnedTab: AXUIElement?
func selectedWindow(_ windows: [AXUIElement], _ main: AXUIElement, _ expected: String) -> AXUIElement {
  guard !expected.isEmpty, title(main) != expected,
    let candidate = unique(windows, { title($0) == expected }) else { return main }
  return candidate
}
func tabState() -> TabState {
  guard title(window) == target.title, let windows = attribute(root, "AXWindows") as? [AXUIElement],
    windows.contains(where: { CFEqual($0, window) }) else { return .conflict }
  // macOS can omit the main window from AXWindows on another Space.
  // Include it in duplicate detection even when it is not a candidate.
  let allWindows = windows.contains(where: { CFEqual($0, originalMain) }) ? windows : windows + [originalMain]
  for other in allWindows where !CFEqual(other, window) {
    if title(other) == target.title || tabs(other).contains(where: { matches($0, target.title) }) {
      return .conflict
    }
  }
  let all = tabs(window)
  if all.isEmpty { return .missing }
  guard let tab = unique(all, { matches($0, target.title) }), let group = tabGroup(tab),
    let selected = unique(tabs(group), { attribute($0, "AXSelected") as? Bool == true }),
    CFEqual(selected, tab) else { return .conflict }
  if let prior = pinnedTab, !CFEqual(prior, tab) { return .conflict }
  pinnedTab = tab
  return .selected
}

// A title is never file identity. Only use the window's AXDocument, never
// arbitrary URLs in the page content. Once observed, keep this key pinned.
var pinned: String?
func identity() -> String {
  let value = attribute(window, "AXDocument")
  let actual = documentKey((value as? URL)?.absoluteString ?? value as? String ?? "")
  if let prior = pinned, actual != prior { return "mismatch" }
  guard let key = actual else { return "unavailable" }
  pinned = key
  guard let expected = target.fileKey else { return "unverified" }
  return expected == key ? "matching" : "mismatch"
}

func health() {
  let initialIssue = windowIssue()
  let bound = !target.title.isEmpty
  let state = initialIssue == nil && bound ? tabState() : .conflict
  let registration = registrationState()
  let registered = registration == "ready"
  let key = state == .selected ? identity() : "unavailable"
  let settle = state == .selected && key != "mismatch" && registered
  let observed = state == .conflict ? [] : initialControls(settle: settle)
  let items = observed ?? []
  let blocked = observed == nil || !idleEditor(items)
  let initial = attribute(root, reporting) as? Bool
  var reason: String?
  let issue = initialIssue ?? windowIssue()
  if let issue { reason = issue }
  else if bound && state == .conflict { reason = "target-ambiguous-or-unselected" }
  else if key == "mismatch" { reason = "document-mismatch" }
  else if blocked { reason = "menu-busy" }
  else if !registered { reason = "bridge-registration-required" }
  else if initial == nil { reason = "reporting-unknown" }
  else if !bound { reason = "target-required" }
  else if state == .missing { reason = "tab-unavailable" }
  else if items.count != 1 || !canPress(items[0]) ||
    attribute(items[0], "AXExpanded") as? Bool != false { reason = "menu-unavailable" }
  var result: [String: Any] = ["ready": reason == nil, "inactive": issue == nil,
    "accessibility": true, "reportingAvailable": initial != nil,
    "registered": registered, "registrationState": registration,
    "selected": state == .selected, "menuAvailable": items.count == 1,
    "menuBusy": blocked || reason == "menu-busy", "documentKey": key,
    "reportingRequired": initial == false && (reason == "tab-unavailable" || reason == "menu-unavailable")]
  if let reason { result["reason"] = reason }
  guard let data = try? JSONSerialization.data(withJSONObject: result) else { fail("probe-failed") }
  emit("HEALTH " + String(decoding: data, as: UTF8.self))
}

func pipeStatus(_ timeout: Int32 = 0) -> Int16 {
  var source = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
  if poll(&source, 1, timeout) < 0 { return errno == EINTR ? 0 : Int16(POLLERR) }
  return source.revents
}
var routeKind = "selected"
func validTarget() -> Bool {
  if request.backgroundKey != nil { return coldContext() == nil && (routeKind == "selected" || coveredEditor()) }
  return background() && tabState() == .selected && identity() != "mismatch" && background()
}
func uptime() -> Double { ProcessInfo.processInfo.systemUptime }
enum Readiness { case pending, ready, refused }
func waitFor(_ timeout: Double, _ observe: () -> Readiness) -> Bool {
  let deadline = uptime() + timeout
  var interval = 0.025
  while uptime() < deadline && pipeStatus() == 0 && background() {
    switch observe() {
    case .ready: return uptime() < deadline && background() && pipeStatus() == 0
    case .refused: return false
    case .pending:
      RunLoop.current.run(until: Date(timeIntervalSinceNow: min(interval, deadline - uptime())))
      interval = min(interval * 2, 0.16)
    }
  }
  return false
}

func popupReadiness() -> Readiness {
  let items = controls(window)
  if items.count > 1 || busy(items) { return .refused }
  guard let popup = items.first, attribute(popup, "AXExpanded") as? Bool == false,
    canPress(popup) else { return .pending }
  return .ready
}

func prepare(_ initial: TabState, expectedRegistration: String = "ready") -> Bool {
  var seen = initial == .selected
  guard waitFor(15, {
    guard registrationState() == expectedRegistration, identity() != "mismatch" else { return .refused }
    switch tabState() {
    case .conflict: return .refused
    case .missing: return seen ? .refused : .pending
    case .selected:
      if seen { return .ready }
      seen = true
      return .pending
    }
  }) else { return false }
  var observed = false
  return waitFor(12) {
    guard validTarget() else { return .refused }
    let popup = popupReadiness()
    guard popup == .ready else {
      observed = false
      return popup
    }
    if observed { return .ready }
    observed = true
    return .pending
  }
}

func arm() -> Bool { arm(validTarget) }
func arm(_ current: () -> Bool) -> Bool {
  let key = identity()
  guard key != "mismatch", pipeStatus() == 0 else { return false }
  emit("READY " + key)
  let deadline = uptime() + 15
  while uptime() < deadline && current() {
    let state = pipeStatus(100)
    if state == 0 { continue }
    return state == Int16(POLLIN) && readLine() == "ARMED" && uptime() < deadline
  }
  return false
}
// Ownership lasts only for this process, from a successful press of the
// uniquely collapsed popup through the first attempt to send the command.
// Never reacquire a menu after a close, replacement or ambiguous observation.
struct EditorMenu {
  var popup: AXUIElement?
  var commandAttempted = false
  private(set) var expanded = false
  private var plugins: AXUIElement?

  mutating func refuse() -> Readiness {
    popup = nil
    return .refused
  }
  mutating func observe(_ items: [AXUIElement]) -> Readiness {
    guard let popup, let live = unique(items, { role($0) == "AXPopUpButton" }),
      CFEqual(live, popup), matches(live, "Main menu"), pickerSheets().isEmpty,
      let open = attribute(live, "AXExpanded") as? Bool, !incompleteAX else { return refuse() }
    guard open else { return expanded ? refuse() : .pending }
    expanded = true
    let roots = items.filter { role($0) == "AXMenuItem" && matches($0, "Plugins") }
    guard roots.count <= 1, !incompleteAX else { return refuse() }
    if let plugins {
      guard let current = roots.first, CFEqual(plugins, current) else { return refuse() }
    } else { plugins = roots.first }
    return .ready
  }
}

// EOF can interrupt arming. Cleanup requires fresh evidence even then.
func closeIfOwned(_ menu: inout EditorMenu) {
  guard let popup = menu.popup, menu.expanded, !incompleteAX, validTarget(), registered(),
    menu.observe(controls(window)) == .ready, canPress(popup), validTarget(),
    pickerSheets().isEmpty, background(), attribute(popup, "AXExpanded") as? Bool == true,
    !incompleteAX else { return }
  menu.popup = nil
  _ = performPress(popup)
}

func press(_ label: String, _ menu: inout EditorMenu) -> Bool {
  let first = label == "Main menu"
  let kind = first ? "AXPopUpButton" : "AXMenuItem"
  func candidates(_ items: [AXUIElement]) -> [AXUIElement] {
    items.filter { role($0) == kind && matches($0, label) }
  }
  var chosen: AXUIElement?
  let ready = waitFor(14) {
    guard validTarget(), !incompleteAX else { return menu.refuse() }
    let items = controls(window)
    if first {
      guard idleEditor(items) else { return .refused }
    } else {
      let state = menu.observe(items)
      guard state == .ready else { return state }
    }
    let found = candidates(items)
    if found.count > 1 { return menu.refuse() }
    guard let item = found.first, canPress(item) else { return .pending }
    chosen = item
    return .ready
  }
  guard ready, let item = chosen, registered(), validTarget() else { return false }
  if label == command && request.backgroundKey == nil {
    // A user can dismiss the menu while the host is staging. Observing
    // even one close or loss of context forfeits ownership permanently.
    guard arm({
      guard validTarget(), let popup = menu.popup,
        attribute(popup, "AXExpanded") as? Bool == true, !incompleteAX else {
        menu.popup = nil
        return false
      }
      return true
    }) else { return false }
  }
  if label == command, request.backgroundKey != nil {
    guard let pin = coldPin, notifications(pin.editor)?.isEmpty == true else { return false }
  }
  // Revalidate after the asynchronous arming barrier. Never retry an action.
  let items = controls(window)
  let current = candidates(items)
  guard first ? idleEditor(items) : menu.observe(items) == .ready,
    current.count == 1, CFEqual(current[0], item), canPress(item),
    registered(), validTarget(), !incompleteAX, pipeStatus() == 0 else { return false }
  if first {
    guard attribute(item, "AXExpanded") as? Bool == false, !incompleteAX,
      performPress(item) else { return false }
    menu.popup = item
    return true
  }
  // Even an AX transport error can mean the command reached the plugin.
  if label == command {
    menu.popup = nil
    menu.commandAttempted = true
  }
  return performPress(item)
}
func performPress(_ item: AXUIElement) -> Bool {
  if routeKind != "selected" && !coveredEditor() { return false }
  return AXUIElementPerformAction(item, "AXPress" as CFString) == .success
}

func run(_ initial: TabState) -> String? {
  guard prepare(initial) else { return "editor-not-ready" }
  let keyedPair = command == "Pair" && request.backgroundKey != nil
  if keyedPair {
    // Let the staged plugin settle while the editor is still idle. Never
    // leave an expanded menu waiting on the host or acquire a user's menu.
    func idleTarget() -> Bool {
      validTarget() && registered() && idleEditor(controls(window)) && !incompleteAX
    }
    guard idleTarget(), arm(idleTarget), idleTarget(), let pin = coldPin,
      notifications(pin.editor)?.isEmpty == true, idleTarget() else { return "pair-start-interrupted" }
  }
  var menu = EditorMenu()
  defer { closeIfOwned(&menu) }
  for label in ["Main menu", "Plugins", "Development", bridge, command] {
    guard press(label, &menu) else {
      return keyedPair && !menu.commandAttempted ? "pair-start-interrupted" : "dispatch-interrupted"
    }
  }
  emit("SENT")
  return watchSession()
}

// Explicit keyed pairing only. Pin the inactive main window, selected shell
// tab and top-level editor together before any plugin dispatch.
struct ColdPin {
  let offSpace: Bool
  let tab: AXUIElement
  let editor: AXUIElement
}
var coldPin: ColdPin?

func offSpaceState() -> Bool? {
  guard let windows = attribute(root, "AXWindows") as? [AXUIElement],
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
      kCGNullWindowID) as? [[String: Any]] else { return nil }
  let onScreen = rows.contains { row in
    (row[kCGWindowOwnerPID as String] as? Int32) == app.processIdentifier &&
      (row[kCGWindowLayer as String] as? Int) == 0
  }
  if windows.isEmpty && !onScreen { return true }
  if windows.count == 1 && CFEqual(windows[0], originalMain) && onScreen { return false }
  return nil
}

// A link inside the canvas, a tab title or a nested plugin webview cannot
// attest to the editor. Only inspect roots, never the contents of a web area.
func editorRoots(_ item: AXUIElement, _ depth: Int = 0) -> [AXUIElement] {
  let kind = role(item)
  if kind == "AXWebArea" { return [item] }
  if depth >= 16 || kind == "AXTabGroup" { return [] }
  return children(item).flatMap { editorRoots($0, depth + 1) }
}
func editorKey(_ editor: AXUIElement) -> String? {
  let value = attribute(editor, "AXURL")
  return documentKey((value as? URL)?.absoluteString ?? value as? String ?? "")
}
func coldContext() -> String? {
  if let issue = windowIssue() { return issue }
  guard let expected = request.backgroundKey, CFEqual(window, originalMain),
    title(window) == target.title else { return "inactive-target-required" }
  guard let off = offSpaceState() else { return "ambiguous-window" }
  let all = tabs(window)
  if all.isEmpty { return "tab-unavailable" }
  guard let tab = unique(all, { matches($0, target.title) }), let group = tabGroup(tab),
    let selected = unique(tabs(group), { attribute($0, "AXSelected") as? Bool == true }),
    CFEqual(selected, tab) else { return "target-ambiguous-or-unselected" }
  let editors = editorRoots(window).filter { editorKey($0) != nil }
  guard !editors.isEmpty else { return "editor-key-unavailable" }
  guard editors.count == 1, editorKey(editors[0]) == expected, identity() != "mismatch",
    pinned == nil || pinned == expected else { return "document-mismatch" }
  if let prior = coldPin {
    guard prior.offSpace == off, CFEqual(prior.tab, tab), CFEqual(prior.editor, editors[0])
      else { return "desktop-context-lost" }
  }
  guard background(), title(window) == target.title,
    attribute(tab, "AXSelected") as? Bool == true, !incompleteAX else { return "desktop-context-lost" }
  coldPin = ColdPin(offSpace: off, tab: tab, editor: editors[0])
  return nil
}

func nativePairItem() -> AXUIElement? {
  guard registered(), let bar = child(root, "AXMenuBar"), let plugins = submenu(bar, "Plugins"),
    let dev = submenu(plugins, "Development"), let actions = submenu(dev, bridge),
    children(actions).map(title) == commands,
    let item = unique(children(actions), { role($0) == "AXMenuItem" && title($0) == "Pair" }),
    canPress(item) else { return nil }
  return item
}

// The editor can expose a complete web area without its Main menu. A
// disabled or expanded menu, an empty web area and a modal are different
// states. None of those permit a native launch.
func quietEditor(_ editor: AXUIElement) -> Bool {
  var budget = 3000
  let end = uptime() + 3
  var interactive = false
  func visit(_ node: AXUIElement, _ depth: Int) -> Bool {
    budget -= 1
    guard budget >= 0, depth <= 32, !incompleteAX, uptime() < end else { return false }
    let kind = role(node)
    if depth > 0 && kind == "AXWebArea" { return true }
    if ["AXMenu", "AXMenuItem", "AXSheet", "AXDialog"].contains(kind) ||
        attribute(node,"AXModal") as? Bool == true ||
        ["AXDialog", "AXSystemDialog", "AXApplicationAlertDialog"].contains(
          attribute(node,"AXSubrole") as? String ?? "") { return false }
    if kind == "AXPopUpButton" {
      guard !matches(node,"Main menu"), attribute(node,"AXExpanded") as? Bool == false else { return false }
    }
    if kind == "AXButton" || kind == "AXPopUpButton" {
      if canPress(node) { interactive = true }
    }
    return children(node).allSatisfy { visit($0,depth + 1) }
  }
  return visit(editor,0) && interactive && !incompleteAX && uptime() < end
}

// Only the running app's registered Pair command is eligible. Never open
// the app menu, press an overlay control or send a second command.
func nativeSurface(_ editor: AXUIElement) -> Bool {
  guard let key = request.backgroundKey, !incompleteAX, coveredEditor(),
    CFEqual(window,originalMain), currentEditorKey() == key, editorKey(editor) == key,
    controls(window).isEmpty, quietEditor(editor), nativePairItem() != nil,
    !incompleteAX else { return false }
  return coveredEditor() && !incompleteAX
}

func stableNativeSurface() -> Bool {
  guard let pin = coldPin, !pin.offSpace, controls(window).isEmpty else { return false }
  // A keyed web area can arrive before its controls. Use fresh samples
  // on this same root. A popup appearing during startup takes precedence.
  var previous: AXUIElement?
  return waitFor(3) {
    guard validTarget(), coveredEditor(), controls(window).isEmpty,
      !incompleteAX, let item = nativePairItem() else { return .refused }
    guard nativeSurface(pin.editor) else { previous = nil; return .pending }
    if let old = previous, CFEqual(item,old) { return .ready }
    previous = item
    return .pending
  }
}

// Inspect only this editor, and keep notification text inside the private
// pipe. An incomplete or ambiguous scan cannot supply a challenge.
func notifications(_ editor: AXUIElement) -> Set<String>? {
  var codes = Set<String>()
  var remaining = 3000
  let deadline = uptime() + 8
  func visit(_ node: AXUIElement, _ depth: Int) -> Bool {
    remaining -= 1
    if remaining < 0 || depth > 32 || incompleteAX || uptime() >= deadline { return false }
    let kind = role(node)
    if kind == "AXTabGroup" || (depth > 0 && kind == "AXWebArea") { return true }
    for key in ["AXTitle", "AXDescription", "AXValue"] {
      guard let text = attribute(node, key) as? String, text.hasPrefix(bridge + " · ") else { continue }
      let value = String(text.dropFirst((bridge + " · ").count))
      guard value.utf8.count == 8, value.utf8.allSatisfy({ (48...57).contains($0) }) else { return false }
      codes.insert(value)
    }
    return children(node).allSatisfy { visit($0, depth + 1) }
  }
  return visit(editor, 0) && !incompleteAX && uptime() < deadline ? codes : nil
}
func pairingNotification() -> String? {
  guard command == "Pair", request.backgroundKey != nil, let pin = coldPin else { return nil }
  var value: String?
  let ready = waitFor(25) {
    guard validTarget(), let codes = notifications(pin.editor), codes.count <= 1,
      validTarget() else { return .refused }
    value = codes.first
    return value == nil ? .pending : .ready
  }
  return ready ? value : nil
}
func idleEditor(_ items: [AXUIElement]) -> Bool {
  items.count <= 1 && !busy(items) && pickerSheets().isEmpty
}

// A previous launch can still be dismissing its popover. Only observe it
// before staging. A pre-existing menu never belongs to this process.
func initialControls(settle: Bool) -> [AXUIElement]? {
  let first = controls(window)
  guard settle, busy(first), pickerSheets().isEmpty else { return first }
  var current = first
  let settled = waitFor(2) {
    guard validTarget(), registered(), !incompleteAX, pickerSheets().isEmpty else { return .refused }
    current = controls(window)
    guard !incompleteAX else { return .refused }
    return busy(current) ? .pending : .ready
  }
  // AX objects are live handles. A late close cannot turn an expired
  // observation into a successful one when the caller checks the handles.
  return settled ? current : nil
}

func clearForPairing(settle: Bool = false) -> String? {
  guard let items = initialControls(settle: settle), idleEditor(items) else { return "menu-busy" }
  guard let pin = coldPin, notifications(pin.editor)?.isEmpty == true else { return "editor-not-ready" }
  return coldContext()
}
func coldHealth() {
  let context = coldContext()
  let registration = registrationState()
  let available = nativePairItem() != nil
  var reason = context
  let off = offSpaceState()
  // Even a matching accessibility tree can be stale on another Space.
  // Desktop may accept AXPress there without starting the plugin.
  let missingTree = context == "tab-unavailable" || context == "editor-key-unavailable"
  if off == true && (missingTree || context == nil) {
    if registration != "ready" { reason = "bridge-registration-required" }
    else if !available { reason = "menu-unavailable" }
    else { reason = "editor-off-space" }
  }
  var needsPopup = false
  if reason == nil {
    if registration != "ready" { reason = "bridge-registration-required" }
    else if !available { reason = "menu-unavailable" }
    else if let blocked = clearForPairing(settle: true) { reason = blocked }
    else if let pin = coldPin, !pin.offSpace {
      let popup = popupReadiness()
      let native = popup == .pending && nativeSurface(pin.editor)
      needsPopup = popup == .pending && !native && !incompleteAX
      if (popup != .ready && !native) || incompleteAX { reason = "editor-not-ready" }
    }
  }
  var result: [String: Any] = ["ready": reason == nil, "inactive": background(),
    "accessibility": true, "registered": registration == "ready", "registrationState": registration,
    "selected": reason == nil, "menuAvailable": available, "menuBusy": reason == "menu-busy",
    "documentKey": reason == nil ? "matching" : "unavailable",
    "backgroundPairing": true, "launchVerified": false,
    "reportingRequired": (reason == "tab-unavailable" || reason == "editor-key-unavailable" || needsPopup) &&
      attribute(root, reporting) as? Bool == false]
  if let off { result["offSpace"] = off }
  if let reason { result["reason"] = reason }
  guard let data = try? JSONSerialization.data(withJSONObject: result) else { fail("probe-failed") }
  emit("HEALTH " + String(decoding: data, as: UTF8.self))
}
func coldDispatch() -> String? {
  guard command == "Pair", request.backgroundKey != nil else { return "invalid-request" }
  return withColdReporting(sendColdPair)
}
func withColdReporting(_ perform: () -> String?) -> String? {
  let context = coldContext()
  if context == nil && coldPin?.offSpace == true { return "editor-off-space" }
  // The editor can expose the correct URL and labels before its actions.
  // Use the same scoped reporting path. Never dispatch until prepare()
  // sees the collapsed, actionable popup twice in the pinned editor.
  let needsPopup = context == nil && coldPin?.offSpace == false &&
    popupReadiness() == .pending && attribute(root, reporting) as? Bool == false
  if context != nil || needsPopup {
    let reason = context ?? "editor-not-ready"
    if needsPopup {
      guard nativePairItem() != nil else { return reason }
      if let blocked = clearForPairing(settle: true) { return blocked }
    }
    guard reason == "tab-unavailable" || reason == "editor-key-unavailable" || needsPopup,
      !incompleteAX, background(), registered(), let off = offSpaceState(), pipeStatus() == 0 else { return reason }
    // The Space can change after the last health sample. Return to passive
    // observation before acquiring any temporary reporting or arming Pair.
    if off { return "editor-off-space" }
    guard attribute(root, reporting) as? Bool == false else { return reason }
    // This stage runs after any routing. Bind only the selected editor,
    // then release temporary reporting on every exit.
    let enabled = AXUIElementSetAttributeValue(root, reporting as CFString, kCFBooleanTrue) == .success
    var refusal = enabled ? "editor-not-ready" : "reporting-unavailable"
    let ready = enabled && waitFor(12) {
      guard registered(), !incompleteAX else { refusal = "desktop-context-lost"; return .refused }
      guard let issue = coldContext() else {
        if coldPin?.offSpace == true { refusal = "editor-off-space"; return .refused }
        return .ready
      }
      if issue == "tab-unavailable" || issue == "editor-key-unavailable" {
        if offSpaceState() == true { refusal = "editor-off-space"; return .refused }
        refusal = issue
        return .pending
      }
      refusal = issue
      return .refused
    }
    let outcome = ready ? perform() : refusal
    guard AXUIElementSetAttributeValue(root, reporting as CFString, kCFBooleanFalse) == .success,
      attribute(root, reporting) as? Bool == false else { return "reporting-restore-failed" }
    return outcome
  }
  return perform()
}
func sendColdPair() -> String? {
  guard let item = nativePairItem() else { return "background-bridge-unavailable" }
  if let reason = clearForPairing(settle: true) { return reason }
  guard let pin = coldPin else { return "editor-not-ready" }
  guard !pin.offSpace else { return "editor-off-space" }
  if !stableNativeSurface() { return run(.selected) }
  guard arm(), clearForPairing() == nil, nativeSurface(pin.editor),
    let current = nativePairItem(), CFEqual(current, item),
    registered(), validTarget(), canPress(current), !incompleteAX, pipeStatus() == 0
    else { return "pair-start-interrupted" }
  guard coveredEditor(), !incompleteAX else { return "pair-start-interrupted" }
  // AX can report failure after delivering Pair. No automatic second press.
  guard performPress(current) else { return "dispatch-interrupted" }
  emit("SENT")
  return watchSession()
}

// One claim and two challenges per read. Only keyed Pair can additionally
// request the notification once after the claim. EOF ends the session.
func watchSession() -> String? {
  var checks = 0
  var requested = false
  while validTarget() {
    let events = pipeStatus(150)
    if events == 0 { continue }
    var byte: UInt8 = 0
    guard events & Int16(POLLIN | POLLHUP) != 0, events & Int16(POLLERR | POLLNVAL) == 0
      else { return "completion-interrupted" }
    let size = Darwin.read(STDIN_FILENO, &byte, 1)
    guard validTarget() else { return "desktop-context-lost" }
    if size == 0 { return nil }
    if size == 1 && byte == UInt8(ascii: "P") {
      guard checks == 1, !requested, pipeStatus() == 0, let pin = pairingNotification(),
        validTarget(), pipeStatus() == 0 else { return "pairing-notification-unavailable" }
      requested = true
      emit("PIN " + pin)
      continue
    }
    checks += 1
    guard size == 1, checks <= 9, byte == UInt8(ascii: "0") + UInt8(checks), pipeStatus() == 0
      else { return "invalid-context-check" }
    emit("CHECKED \(checks)")
  }
  return "desktop-context-lost"
}

func dispatch() -> String? {
  if request.backgroundKey != nil { return routeToEditor(false) }
  let importing = command == "Import"
  let required = importing ? "missing" : "ready"
  if let issue = windowIssue() { return issue }
  guard registrationState() == required else { return "background-bridge-unavailable" }
  let state = tabState()
  guard state != .conflict else { return "target-ambiguous-or-unselected" }
  guard identity() != "mismatch" else { return "document-mismatch" }
  guard let items = initialControls(settle: !importing && state == .selected), idleEditor(items)
    else { return "menu-busy" }
  func perform() -> String? {
    if !importing { return run(state) }
    return foregroundImport()
  }
  guard let existing = attribute(root, reporting) as? Bool else { return "reporting-unknown" }
  if existing || (state == .selected && items.count == 1 && canPress(items[0]) &&
      attribute(items[0], "AXExpanded") as? Bool == false) {
    return perform()
  }
  guard registrationState() == required, tabState() == state, identity() != "mismatch", background(), pipeStatus() == 0,
    attribute(root, reporting) as? Bool == false,
    AXUIElementSetAttributeValue(root, reporting as CFString, kCFBooleanTrue) == .success
  else { return "reporting-unavailable" }
  let result = perform()
  guard AXUIElementSetAttributeValue(root, reporting as CFString, kCFBooleanFalse) == .success,
    attribute(root, reporting) as? Bool == false else { return "reporting-restore-failed" }
  return result
}

// Serialize all temporary reporting changes with the native launcher.
func withDesktopLock(_ perform: () -> String?) -> String? {
  let directory = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
  let fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
  guard fd >= 0 else { return "cache-unavailable" }
  defer { close(fd) }
  guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { return "desktop-busy" }
  return perform()
}

// A warm bridge may be the only route to a document in a different Space.
// Require the same editor and two actionable popup observations on this
// Space. Stop before any press, arming handshake, or plugin dispatch.
func restartReadiness() -> String? {
  guard ["RestartHealth","RouteHealth"].contains(command), let key = request.backgroundKey else { return "invalid-request" }
  if let issue = windowIssue() { return issue }
  guard let elsewhere = offSpaceState() else { return "desktop-unconfirmed" }
  guard !elsewhere else { return "other-desktop" }
  guard title(window) == target.title else { return "target-ambiguous-or-unselected" }
  guard !incompleteAX else { return "accessibility-incomplete" }
  guard identity() != "mismatch", pinned == nil || pinned == key else { return "document-mismatch" }
  guard nativePairItem() != nil, !incompleteAX else { return "background-bridge-unavailable" }
  guard idleEditor(controls(window)) else { return "menu-busy" }
  guard let initial = attribute(root, reporting) as? Bool, !incompleteAX else { return "reporting-unknown" }
  let result = withColdReporting {
    guard coldPin?.offSpace == false else { return "inactive-target-required" }
    if let issue = clearForPairing() { return issue }
    guard stableNativeSurface() || prepare(.selected), nativePairItem() != nil, !incompleteAX else { return "editor-not-ready" }
    return clearForPairing()
  }
  if let result { return result }
  guard attribute(root, reporting) as? Bool == initial else { return "reporting-restore-failed" }
  // The temporary AX tree may vanish as soon as reporting is restored.
  // RouteHealth has already verified the title, key, editor and popup twice.
  // Pair independently proves all of them again before dispatch.
  if command == "RouteHealth" && !initial && background() &&
    !incompleteAX && coldPin?.offSpace == false && pipeStatus() == 0 { return nil }
  if let issue = coldContext() { return issue }
  guard !incompleteAX, coldPin?.offSpace == false, pipeStatus() == 0 else { return "desktop-context-lost" }
  return nil
}

// This is the sole activation boundary. No probe, session, read or
// document write can enter it. Do not send keys or move the pointer.
func foregroundImport() -> String? {
  guard command == "Import", let path = target.manifest, checkedFiles(path) != nil,
    CFEqual(window, originalMain), validTarget(), !caller.isTerminated, !caller.isHidden,
    registrationState() == "missing", pickerSheets().isEmpty, !incompleteAX,
    pipeStatus() == 0, background(), focus.enter() else { return "import-not-ready" }

  func transferred(_ phase: SetupFocus.Phase, _ active: Bool) -> Bool {
    let deadline = uptime() + 4
    while uptime() < deadline && !focus.lost {
      RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04))
      let pid = ws.frontmostApplication?.processIdentifier
      focus.observe(pid)
      if focus.phase == phase && app.isActive == active && focus.permits(pid, editorActive: active) {
        return true
      }
    }
    return false
  }
  guard app.activate(options: []), transferred(.active, true) else { return "import-focus-unavailable" }
  let result = importBridge()
  // If the user switched away or selected another file, leave them there.
  guard background(), !caller.isTerminated, !caller.isHidden, focus.leave() else {
    return result == "import-unconfirmed" ? result : "desktop-context-lost"
  }
  guard caller.activate(options: []), transferred(.background, false), background() else {
    return "import-return-required"
  }
  return result
}

// The picker may only be used for one freshly checked, idle local bridge.
// No path comes from a document or from the contents of a dialog.
func importBridge() -> String? {
  guard let path = target.manifest, let manifest = checkedFiles(path),
    !target.title.isEmpty, validTarget(), registrationState() == "missing",
    pickerSheets().isEmpty, !busy(controls(window)),
    pipeStatus() == 0 else { return "import-not-ready" }
  // Use the native command directly. Walking the editor's popovers can
  // leave an unrelated menu open while the document is still rendering.
  func importItem() -> AXUIElement? {
    guard let bar = child(root, "AXMenuBar"), let plugins = submenu(bar, "Plugins"),
      let dev = submenu(plugins, "Development") else { return nil }
    let labels = ["Import plugin from manifest", "Import new plugin from manifest"]
      .flatMap { [$0, $0 + "…", $0 + "..."] }
    return unique(children(dev)) { role($0) == "AXMenuItem" && labels.contains(title($0)) }
  }
  // Activation can rebuild the menu. Reacquire the command until it is
  // stable, but never repeat the action itself, even on a transport error.
  var stable: AXUIElement?
  guard waitFor(5, {
    guard !incompleteAX, pickerSheets().isEmpty, validTarget(),
      registrationState() == "missing", checkedFiles(path) == manifest else { return .refused }
    guard let item = importItem(), canPress(item), let current = importItem(),
      CFEqual(item, current), canPress(current) else { return .pending }
    stable = current
    return .ready
  }), let current = stable, !incompleteAX, !busy(controls(window)), pickerSheets().isEmpty,
    background(), pipeStatus() == 0, !incompleteAX else { return "import-menu-unavailable" }
  guard AXUIElementPerformAction(current, "AXPress" as CFString) == .success
    else { return "import-picker-unavailable" }
  // A sheet can appear before its prompt. Pin the first new sheet while
  // it loads. Never follow a replacement, even with the same prompt.
  var picker: AXUIElement?
  var reason = "import-picker-unavailable"
  guard waitFor(8, {
    guard title(window) == target.title, identity() != "mismatch",
      registrationState() == "missing" else { return .refused }
    let sheets = pickerSheets()
    guard !incompleteAX else { return .refused }
    guard sheets.count <= 1 else { reason = "import-picker-ambiguous"; return .refused }
    guard let sheet = sheets.first else {
      if picker == nil { return .pending }
      reason = "import-cancelled"
      return .refused
    }
    if let prior = picker, !CFEqual(prior, sheet) {
      reason = "import-picker-ambiguous"
      return .refused
    }
    picker = sheet
    guard manifestPrompt(sheet) else { reason = "import-picker-unsupported"; return .pending }
    return .ready
  }), let sheet = picker else { return reason }
  return chooseManifest(sheet, path, manifest)
}

// Read only sheets attached to the original editor. The same panel can
// appear in both attributes during the system dialog's opening animation.
func pickerSheets() -> [AXUIElement] {
  var result = children(window).filter { role($0) == "AXSheet" }
  for sheet in attribute(window, "AXSheets") as? [AXUIElement] ?? [] {
    if !result.contains(where: { CFEqual($0, sheet) }) { result.append(sheet) }
  }
  return result
}

func manifestPrompt(_ sheet: AXUIElement) -> Bool {
  guard role(sheet) == "AXSheet" else { return false }
  let prompts = ["pick extension manifest file", "import plugin from manifest",
    "import new plugin from manifest", "choose plugin manifest file"]
  for label in [title(sheet), attribute(sheet, "AXDescription") as? String,
                attribute(sheet, "AXValue") as? String].compactMap({ $0 }) {
    let normal = label.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".… "))
      .split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    if prompts.contains(normal) { return true }
  }
  return false
}

// Owner-only files are also checked by the CLI under its normal bridge lock.
// Pin the bytes through the last check before submitting the picker.
func checkedFiles(_ path: String) -> Data? {
  let url = URL(fileURLWithPath: path)
  let folder = url.deletingLastPathComponent()
  let code = folder.appendingPathComponent("code.js")
  func safe(_ file: URL, _ directory: Bool = false) -> Bool {
    var s = stat()
    return lstat(file.path, &s) == 0 && s.st_uid == getuid() && s.st_mode & 0o077 == 0 &&
      (s.st_mode & S_IFMT) == (directory ? S_IFDIR : S_IFREG) && (directory || s.st_size < 4096)
  }
  // Use the same canonical form as Node, even under /private/var or /private/tmp.
  guard let canonical = realpath(path, nil) else { return nil }
  defer { free(canonical) }
  guard path.hasSuffix("/bridge/manifest.json"), String(cString: canonical) == path,
    safe(folder, true), safe(url), safe(code),
    (try? String(contentsOf: code, encoding: .utf8)) == "// Creative Figma Bridge · managed local build\nfigma.closePlugin()\n",
    let bytes = try? Data(contentsOf: url),
    let json = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
    json["name"] as? String == bridge, json["main"] as? String == "code.js",
    json["id"] as? String == "creative-figma-bridge-local",
    (json["menu"] as? [[String: String]])?.compactMap({ $0["name"] }) == commands
    else { return nil }
  return bytes
}

func pickerTree(_ e: AXUIElement, _ depth: Int = 0) -> [AXUIElement] {
  if depth > 14 || ["AXWebArea", "AXOutline", "AXTable", "AXList", "AXRow",
    "AXTextField", "AXStaticText", "AXImage"].contains(role(e)) { return [e] }
  return [e] + children(e).flatMap { pickerTree($0, depth + 1) }
}

func pickerHome() -> URL? {
  guard let user = getpwuid(getuid()) else { return nil }
  return URL(fileURLWithPath: String(cString: user.pointee.pw_dir), isDirectory: true)
}

// The default home starts with a dot. Use a short-lived Finder alias rather
// than changing hidden-file settings. Delete only the alias we created.
func withBridgeAlias(_ home: URL, _ folder: URL, _ use: (URL) -> Bool) -> Bool {
  let alias = home.appendingPathComponent("! Creative Figma Bridge " + UUID().uuidString)
  guard let data = try? folder.bookmarkData(options: .suitableForBookmarkFile,
    includingResourceValuesForKeys: nil, relativeTo: nil),
    !FileManager.default.fileExists(atPath: alias.path) else { return false }
  do { try URL.writeBookmarkData(data, to: alias) } catch { return false }
  var original = stat()
  guard lstat(alias.path, &original) == 0, original.st_uid == getuid(),
    (original.st_mode & S_IFMT) == S_IFREG else { return false }
  func ours() -> Bool {
    var info = stat()
    return lstat(alias.path, &info) == 0 && info.st_ino == original.st_ino && info.st_dev == original.st_dev &&
      (try? URL(resolvingAliasFileAt: alias, options: [.withoutUI, .withoutMounting]))?.standardizedFileURL.path == folder.standardizedFileURL.path
  }
  defer { if ours() { try? FileManager.default.removeItem(at: alias) } }
  return ours() && use(alias)
}

// Accept local URL metadata only. Never infer a file from its display name.
func pickerMatches(_ raw: Any, _ expected: URL) -> Bool {
  guard let url = (raw as? URL) ?? (raw as? String).flatMap({ URL(string: $0) }),
    url.isFileURL, ["", "localhost"].contains(url.host ?? ""), url.user == nil, url.password == nil,
    url.port == nil, url.query == nil, url.fragment == nil, url.path.hasPrefix("/"),
    !url.pathComponents.contains("..") else { return false }
  if url.path == expected.path { return true }
  // macOS may display /tmp or /var for their /private/... paths.
  // Check only this known spelling. Never resolve arbitrary picker entries.
  guard (url.path.hasPrefix("/tmp/") || url.path.hasPrefix("/var/")),
    expected.path == "/private" + url.path,
    let actual = realpath(url.path, nil) else { return false }
  defer { free(actual) }
  return String(cString: actual) == expected.path
}

func chooseManifest(_ sheet: AXUIElement, _ path: String, _ manifest: Data) -> String? {
  let file = URL(fileURLWithPath: path)
  let folder = file.deletingLastPathComponent()
  var reason: String?
  func sameSheet() -> Bool {
    let sheets = pickerSheets()
    guard sheets.count == 1 && CFEqual(sheets[0], sheet) else {
      reason = sheets.isEmpty ? "import-cancelled" : "import-picker-ambiguous"
      return false
    }
    return manifestPrompt(sheet) && title(window) == target.title && identity() != "mismatch" &&
      !incompleteAX && pipeStatus() == 0 && background()
  }
  // A selected sidebar shortcut is not evidence of the file the system
  // will open. Accept a single content list or a sidebar plus one list.
  func layout() -> (files: AXUIElement, sidebar: AXUIElement?)? {
    let lists = pickerTree(sheet).filter { ["AXOutline", "AXTable"].contains(role($0)) }
    func sidebar(_ item: AXUIElement) -> Bool {
      attribute(item, "AXSubrole") as? String == "AXSourceList" || matches(item, "Sidebar")
    }
    guard let first = lists.first, lists.count <= 2 else { return nil }
    if lists.count == 1 { return sidebar(first) ? nil : (first, nil) }
    let last = lists[1]
    if sidebar(last) { return sidebar(first) ? nil : (first, last) }
    guard role(first) == "AXOutline" else { return nil }
    return (last, first)
  }
  func rows(_ list: AXUIElement) -> [AXUIElement] {
    attribute(list, "AXRows") as? [AXUIElement] ?? []
  }
  typealias Entry = (list: AXUIElement, row: AXUIElement, field: AXUIElement)
  // Different list layouts put AXURL on the row, cell or nested label.
  // Reject conflicting paths, including a stale cell from an earlier folder.
  func field(_ row: AXUIElement, _ url: URL) -> AXUIElement? {
    var found: AXUIElement?
    for item in [row] + children(row).prefix(8).flatMap({ pickerTree($0) }) {
      guard let raw = attribute(item, "AXURL") else { continue }
      guard pickerMatches(raw, url) else { return nil }
      if found == nil || role(item) == "AXTextField" { found = item }
    }
    return found
  }
  func entry(_ url: URL) -> Entry? {
    var match: Entry?
    guard let list = layout()?.files else { return nil }
    // AppKit can expose rows whose offscreen cells have no AXChildren.
    // Only discover visible candidates. Selection is checked independently
    // against the whole list and the exact local URL before any open.
    guard !incompleteAX else { return nil }
    let entries = attribute(list, "AXVisibleRows") as? [AXUIElement] ?? rows(list)
    guard entries.count <= 256, !incompleteAX else { return nil }
    for row in entries {
      let candidate = field(row, url)
      // When a directory refreshes, AppKit replaces the cells in place.
      // Discard the entire discovery pass on a stale cell. No focus, path,
      // selection or submission check is covered by this retry.
      if incompleteAX { incompleteAX = false; return nil }
      guard let candidate else { continue }
      if match != nil { reason = "import-picker-ambiguous"; return nil }
      match = (list, row, candidate)
    }
    return match
  }
  func selected(_ item: Entry, _ url: URL) -> Bool {
    guard let current = layout()?.files, CFEqual(current, item.list),
      rows(current).contains(where: { CFEqual($0, item.row) }),
      let selection = attribute(item.list, "AXSelectedRows") as? [AXUIElement],
      selection.count == 1, CFEqual(selection[0], item.row),
      let live = field(selection[0], url), CFEqual(live, item.field) else { return false }
    return sameSheet()
  }
  func select(_ item: Entry, _ url: URL) -> Bool {
    guard reason == nil, let current = layout()?.files, CFEqual(current, item.list),
      rows(current).contains(where: { CFEqual($0, item.row) }),
      let live = field(item.row, url), CFEqual(live, item.field), sameSheet(),
      AXUIElementSetAttributeValue(item.list, "AXSelectedRows" as CFString, [item.row] as CFArray) == .success
      else { return false }
    return waitFor(2) {
      guard sameSheet() else { return .refused }
      return selected(item, url) ? .ready : .pending
    }
  }
  func openFolder(_ item: Entry, _ url: URL) -> Bool {
    guard select(item, url), selected(item, url) else { return false }
    // AXOpen can return attributeUnsupported after actually navigating.
    // The caller must observe the destination URL before continuing.
    _ = AXUIElementPerformAction(item.field, "AXOpen" as CFString)
    return true
  }
  func waitForEntry(_ url: URL, timeout: Double = 5) -> Entry? {
    var found: Entry?
    let ok = waitFor(timeout) {
      guard sameSheet(), reason == nil else { return .refused }
      found = entry(url)
      if reason != nil { return .refused }
      return found == nil ? .pending : .ready
    }
    return ok ? found : nil
  }
  func button(_ label: String) -> AXUIElement? {
    unique(pickerTree(sheet), { role($0) == "AXButton" && title($0) == label })
  }
  var submitted = false
  defer {
    // Never dismiss a pre-existing or replacement sheet, or interfere after takeover.
    if !submitted, sameSheet(), let cancel = button("Cancel"), canPress(cancel), sameSheet() {
      _ = AXUIElementPerformAction(cancel, "AXPress" as CFString)
    }
  }
  guard waitFor(5, {
    guard sameSheet() else { return .refused }
    return layout() == nil ? .pending : .ready
  }) else { return reason ?? "import-picker-unsupported" }

  // A collapsed sidebar is fine when the manifest is already visible.
  // Allow time for a restored folder's rows before attempting navigation.
  let largeFolder = layout().map { rows($0.files).count > 256 } ?? false
  var candidate = largeFolder ? entry(file) : waitForEntry(file, timeout: 1.5)
  if candidate == nil {
    guard reason == nil, sameSheet() else { return reason ?? "import-folder-unavailable" }
    if let direct = entry(folder) {
      guard openFolder(direct, folder) else { return reason ?? "import-folder-unavailable" }
      candidate = waitForEntry(file)
    } else {
      guard reason == nil, let home = pickerHome(), let sidebar = layout()?.sidebar,
        let row = unique(Array(rows(sidebar).prefix(256)), { row in
          let parts = children(row).flatMap { pickerTree($0) }
          let paths = ([row] + parts).compactMap { attribute($0, "AXURL") }
          return paths.isEmpty ? parts.contains { matches($0, home.lastPathComponent) }
            : paths.allSatisfy { pickerMatches($0, home) }
        }),
        let cell = children(row).first, sameSheet(),
        withBridgeAlias(home, folder, { alias in
          guard sameSheet() else { return false }
          _ = AXUIElementPerformAction(cell, "AXOpen" as CFString)
          guard let item = waitForEntry(alias), openFolder(item, alias) else { return false }
          candidate = waitForEntry(file)
          return candidate != nil
        }) else { return reason ?? "import-folder-unavailable" }
    }
  }
  guard let item = candidate else { return reason ?? "import-path-unverified" }
  guard select(item, file) else { return reason ?? "import-selection-unverified" }
  var ready: AXUIElement?
  guard waitFor(4, {
    guard selected(item, file) else { return .refused }
    guard let open = button("Open"), canPress(open) else { return .pending }
    ready = open
    return .ready
  }), let open = ready, let current = button("Open"), CFEqual(open, current),
    registrationState() == "missing", checkedFiles(path) == manifest,
    selected(item, file) else { return reason ?? "import-selection-unverified" }
  submitted = true
  guard AXUIElementPerformAction(open, "AXPress" as CFString) == .success,
    waitFor(10, {
      guard title(window) == target.title else { return .refused }
      if !pickerSheets().isEmpty { return .pending }
      return registered() && validTarget() ? .ready : .pending
    }) else { return "import-unconfirmed" }
  return nil
}

// A later snapshot cannot re-establish control after a routed window
// became visible, even if the same application is still in front.
var routeCoverageLost = false
func coveredEditor() -> Bool {
  if routeCoverageLost { return false }
  let covered = checkCoverage()
  if !covered && routeKind != "selected" { routeCoverageLost = true }
  return covered
}

func checkCoverage() -> Bool {
  CFRunLoopRunInMode(.defaultMode, 0, false)
  guard !focus.lost, !app.isActive, !app.isHidden, !app.isTerminated,
    ws.frontmostApplication?.processIdentifier == initial, initial != app.processIdentifier,
    CFEqual(window, originalMain), let main = child(root, "AXMainWindow"), CFEqual(main, originalMain),
    let focused = child(root, "AXFocusedWindow"), CFEqual(focused, main),
    attribute(main,"AXMinimized") as? Bool == false,
    let windows = attribute(root, "AXWindows") as? [AXUIElement], windows.count == 1,
    CFEqual(windows[0], main), pickerSheets().isEmpty,
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
      kCGNullWindowID) as? [[String: Any]] else { return false }
  let screens = NSScreen.screens.compactMap { screen -> CGRect? in
    guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32 else { return nil }
    return CGDisplayBounds(id)
  }
  guard screens.count == NSScreen.screens.count else { return false }
  return windowCovered(rows, screens, editor: app.processIdentifier, caller: initial)
}

// AXWindows and the window server can report different inventories. A
// covered accessory must never stand in for a visible main editor.
func windowCovered(_ rows: [[String: Any]], _ screens: [CGRect], editor: pid_t, caller: pid_t) -> Bool {
  var covers: [CGRect] = []
  var found = false
  for row in rows {
    guard let owner = row[kCGWindowOwnerPID as String] as? Int32,
      owner == editor || owner == caller else { continue }
    guard let layer = row[kCGWindowLayer as String] as? Int else { return false }
    guard layer == 0 else { continue }
    guard let bounds = row[kCGWindowBounds as String] as? NSDictionary,
      let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary), !rect.isEmpty else { return false }
    if owner == editor {
      let visible = screens.map { $0.intersection(rect) }.filter { !$0.isEmpty }
      guard !found, !visible.isEmpty, visible.allSatisfy({ part in covers.contains { $0.contains(part) } })
        else { return false }
      found = true
    } else if row[kCGWindowAlpha as String] as? Double == 1 {
      covers.append(rect)
    }
  }
  return found
}

struct RouteOrigin {
  let tab: AXUIElement
  let name: String
  let key: String
  let destination: AXUIElement?
}

func currentEditorKey() -> String? {
  let keys = editorRoots(window).compactMap(editorKey)
  return keys.count == 1 ? keys[0] : nil
}

func sameDestination(_ a: AXUIElement?, _ b: AXUIElement?) -> Bool {
  if let left = a, let right = b { return CFEqual(left,right) }
  return a == nil && b == nil
}

func routeOrigin() -> RouteOrigin? {
  let all = tabs(window)
  guard !originalTitle.isEmpty, originalTitle != target.title, title(window) == originalTitle,
    let original = unique(all, { matches($0,originalTitle) }),
    canPress(original), let group = tabGroup(original),
    let current = unique(tabs(group), { attribute($0,"AXSelected") as? Bool == true }),
    CFEqual(original,current),
    let key = currentEditorKey(), key != request.backgroundKey, idleEditor(controls(window)),
    nativePairItem() != nil, !incompleteAX else { return nil }
  let destinations = all.filter { matches($0, target.title) }
  guard destinations.count <= 1 else { return nil }
  if let tab = destinations.first {
    guard let other = tabGroup(tab), CFEqual(group,other), !CFEqual(original,tab),
      attribute(tab,"AXSelected") as? Bool == false, canPress(tab) else { return nil }
  }
  return RouteOrigin(tab:original,name:originalTitle,key:key,destination:destinations.first)
}

// For an absent document use the running app's file URL handler without
// activation. Never accept a URL, page, callback or node from the caller.
func openFile(_ key: String) -> Bool {
  guard key.lowercased() != "new", let url = URL(string:"figma://file/" + key),
    let bundle = app.bundleURL, app.bundleIdentifier == "com.figma.Desktop",
    coveredEditor(), pipeStatus() == 0 else { return false }
  let config = NSWorkspace.OpenConfiguration()
  config.activates = false
  config.addsToRecentItems = false
  config.createsNewApplicationInstance = false
  config.promptsUserIfNeeded = false
  var completed: Bool?
  ws.open([url], withApplicationAt:bundle, configuration:config) { opened, error in
    completed = error == nil && opened?.processIdentifier == app.processIdentifier
  }
  let deadline = uptime() + 5
  while completed == nil && uptime() < deadline && coveredEditor() {
    RunLoop.current.run(until:Date(timeIntervalSinceNow:0.05))
  }
  return completed == true
}

// Shell selection and the web area's file URL change asynchronously.
// A stale checked radio button, a title alone or a single sample is not proof.
func selectedEditorTab(_ name: String, _ key: String, _ expected: AXUIElement?) -> AXUIElement? {
  guard coveredEditor(), title(window) == name,
    let tab = unique(tabs(window), { matches($0,name) }),
    expected.map({ CFEqual(tab,$0) }) ?? true, let group = tabGroup(tab),
    let selected = unique(tabs(group), { attribute($0,"AXSelected") as? Bool == true }),
    CFEqual(tab,selected), currentEditorKey() == key, !incompleteAX,
    title(window) == name, coveredEditor(), !incompleteAX else { return nil }
  return tab
}

// A pre-existing tab can have the requested title but a different key.
// Pin the observed key for cleanup only. It must never authorize Pair.
func confirmTab(_ name: String, _ key: String, _ origin: RouteOrigin, seconds: Double) -> String? {
  let deadline = uptime() + seconds
  var prior: AXUIElement?
  var observed: String?
  while uptime() < deadline && coveredEditor() {
    let current = title(window)
    if origin.destination != nil && current != name && current != originalTitle && !current.isEmpty { break }
    if current == name, let actual = currentEditorKey(), actual != origin.key,
       actual == key || origin.destination != nil,
       let tab = selectedEditorTab(name,actual,origin.destination) {
      if let observed, observed != actual { return nil }
      observed = actual
      if let prior, CFEqual(tab,prior) { return actual }
      prior = tab
    } else { prior = nil }
    RunLoop.current.run(until:Date(timeIntervalSinceNow:0.10))
  }
  return nil
}

// A failed AX read invalidates the launch. Cleanup can still take fresh,
// independent samples of the captured tabs. Never reuse the launch decision
// or reset a lost focus/coverage check. No second press, even on AX failure.
func restoreTab(_ origin: RouteOrigin, observed: String? = nil) -> Bool {
  guard let key = observed ?? request.backgroundKey, key != origin.key,
    key == request.backgroundKey || origin.destination != nil else { return false }
  let launchIncomplete = incompleteAX
  defer { incompleteAX = launchIncomplete || incompleteAX }
  var deadline = uptime() + 6
  var destination: AXUIElement?
  var returned = false
  var originSeen = false
  var pressed = false
  while uptime() < deadline {
    incompleteAX = false
    guard coveredEditor() else { return false }
    let name = title(window)
    if name == origin.name {
      originSeen = true
      destination = nil
      if selectedEditorTab(origin.name,origin.key,origin.tab) != nil {
        if returned { return true }
        returned = true
      } else { returned = false }
    } else {
      if originSeen { return false }
      guard origin.destination == nil || name == target.title || name.isEmpty else { return false }
      if !pressed && !name.isEmpty, let current = selectedEditorTab(name,key,origin.destination),
         let old = unique(tabs(window), { matches($0,origin.name) }), CFEqual(old,origin.tab),
         let group = tabGroup(current), let originalGroup = tabGroup(old), CFEqual(group,originalGroup),
         attribute(old,"AXSelected") as? Bool == false, canPress(old), !incompleteAX {
        if let previous = destination, CFEqual(current,previous) {
          guard title(window) == name, currentEditorKey() == key, coveredEditor(), !incompleteAX else { return false }
          pressed = true
          _ = performPress(old)
          emit("RESTORE requested")
          deadline = uptime() + 8
        }
        destination = current
      } else { destination = nil }
    }
    RunLoop.current.run(until:Date(timeIntervalSinceNow:0.10))
  }
  return false
}

// After a tab change the shell may already show the new URL while the
// previous web area is being replaced. Do not pin a provisional editor.
// Wait for the same keyed root and the same launch path twice before arming.
func routedEditor(_ key: String) -> String? {
  var seen: AXUIElement?
  var native = false
  var reason = "route-editor-unavailable"
  let stable = waitFor(20) {
    guard coveredEditor(), !incompleteAX else { return .refused }
    let roots = editorRoots(window).filter { editorKey($0) != nil }
    guard roots.count == 1, let current = roots.first, editorKey(current) == key else {
      seen = nil
      reason = "route-target-unconfirmed"
      return .pending
    }
    let state = popupReadiness()
    let candidate = state == .pending && nativeSurface(current)
    guard state == .ready || candidate else {
      seen = nil
      reason = "route-editor-unavailable"
      return state
    }
    if let prior = seen, CFEqual(prior,current), native == candidate { return .ready }
    seen = current
    native = candidate
    return .pending
  }
  guard stable, let prior = seen else { return reason }
  guard coldContext() == nil, let pin = coldPin, CFEqual(prior,pin.editor),
    pin.offSpace == false, coveredEditor() else { return "route-target-unconfirmed" }
  return nil
}

func routeToEditor(_ probe: Bool) -> String? {
  guard let key = request.backgroundKey else { return "invalid-request" }
  if let issue = windowIssue() { return issue }
  if originalTitle == target.title {
    return probe ? restartReadiness() : coldDispatch()
  }
  guard registered() else { return "background-bridge-unavailable" }
  guard !incompleteAX else { return "accessibility-incomplete" }
  guard coveredEditor() else {
    if let issue = windowIssue() { return issue }
    if incompleteAX { return "accessibility-incomplete" }
    return offSpaceState() == true ? "other-desktop" : "route-view-busy"
  }
  guard idleEditor(controls(window)) else { return "menu-busy" }
  guard let prior = attribute(root,reporting) as? Bool else { return "reporting-unknown" }
  guard !incompleteAX else { return "accessibility-incomplete" }
  func perform() -> String? {
    var origin: RouteOrigin?
    let found = waitFor(8) {
      guard coveredEditor(), !incompleteAX else { return .refused }
      origin = routeOrigin()
      return origin == nil ? .pending : .ready
    }
    guard found, let old = origin, let current = routeOrigin(), CFEqual(old.tab,current.tab),
      current.key == old.key, sameDestination(current.destination,old.destination), !incompleteAX,
      pipeStatus() == 0, coveredEditor() else { return "route-unavailable" }
    guard old.destination != nil || key.lowercased() != "new" else { return "route-unavailable" }
    routeKind = old.destination == nil ? "open" : "tab"
    if probe { return nil }
    // AXPress on a verified tab only. Never set AXValue or AXSelected.
    let issued = old.destination.map(performPress) ?? openFile(key)
    let arrived = confirmTab(target.title,key,old,seconds:old.destination == nil ? 23 : 8)
    var outcome: String? = "route-target-unconfirmed"
    if issued && arrived == key {
      originalTitle = target.title
      if let issue = routedEditor(key) { outcome = issue }
      else {
        emit("ROUTED " + routeKind)
        outcome = coldDispatch()
      }
    }
    // EOF is the normal reader/author release. Confirm restoration even
    // then, before accepting a successful launch or authorizing a write.
    emit("RESTORE checking")
    let invalid = incompleteAX
    guard restoreTab(old, observed:arrived) else { return "route-restore-unconfirmed" }
    emit("RESTORE confirmed")
    originalTitle = old.name
    return invalid ? "desktop-context-lost" : outcome
  }
  // A cleanup failure takes precedence over a retriable pre-dispatch refusal.
  let enabled = prior || AXUIElementSetAttributeValue(root, reporting as CFString, kCFBooleanTrue) == .success
  let outcome = enabled ? perform() : "reporting-unavailable"
  let restored = prior || AXUIElementSetAttributeValue(root, reporting as CFString, kCFBooleanFalse) == .success
  guard restored, attribute(root,reporting) as? Bool == prior else { return "reporting-restore-failed" }
  return outcome
}


if command == "Health" {
  if request.backgroundKey != nil { coldHealth() } else { health() }
} else if command == "RouteHealth" {
  if let issue = withDesktopLock({routeToEditor(true)}) { fail(issue) }
  let result: [String:Any] = ["ready":true,"route":routeKind,"inactive":true,"registered":true,"launchVerified":false]
  guard let data = try? JSONSerialization.data(withJSONObject:result) else { fail("probe-failed") }
  emit("HEALTH " + String(decoding:data,as:UTF8.self))
} else if command == "RestartHealth" {
  if let issue = withDesktopLock(restartReadiness) { fail(issue) }
  let result: [String: Any] = ["ready": true, "inactive": true, "accessibility": true,
    "registered": true, "registrationState": "ready", "selected": true,
    "menuAvailable": true, "menuBusy": false, "documentKey": "matching",
    "backgroundPairing": true, "launchVerified": false, "reportingRequired": false, "offSpace": false]
  guard let data = try? JSONSerialization.data(withJSONObject: result) else { fail("probe-failed") }
  emit("HEALTH " + String(decoding: data, as: UTF8.self))
} else if command == "SetupTitle" {
  if let issue = windowIssue() { fail(issue) }
  guard !originalTitle.isEmpty, validTarget(), pipeStatus() == 0,
    let name = try? JSONEncoder().encode(originalTitle) else { fail("target-required") }
  emit("SETUP_TARGET " + String(decoding: name, as: UTF8.self))
} else {
  if let failure = withDesktopLock(dispatch) { fail(failure) }
  emit(command == "Import" ? "IMPORTED" : "CLOSED")
}
ws.notificationCenter.removeObserver(watcher)
