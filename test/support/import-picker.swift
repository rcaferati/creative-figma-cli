// Offline fixture. String IDs replace every desktop object. All files, including
// temporary Finder aliases, live under the test's private scratch directory.
import Foundation
// BRIDGE DEFINITION
// TEMPORARY MANIFEST
typealias AXUIElement = String
typealias CFString = String
typealias CFArray = [String]
enum Result { case success, failure }
enum Readiness { case ready, pending, refused }
enum TabState { case selected }
let folder = file.deletingLastPathComponent()
let home = folder.deletingLastPathComponent().deletingLastPathComponent()
let decoy = home.appendingPathComponent("other/manifest.json")
let bytes = try Data(contentsOf: file)
let target = Target(title: "Poster", fileKey: nil, manifest: file.path)
let window = "window"
let steps = ["Import plugin from manifest…"]
let root = "app"
func child(_ node: String, _ key: String) -> String? { node == root && key == "AXMenuBar" ? "bar" : nil }
func submenu(_ parent: String, _ label: String) -> String? {
  if parent == "bar" && label == "Plugins" { return label }
  if parent == "Plugins" && label == "Development" { return label }
  return nil
}
var mode = "", menu = 0, poll = 0, openPolls = 0
var incompleteAX = false, inactive = true, installed = false
var sheets: [String] = [], selection: [String] = [], actions: [String] = []
var listing: [String] = [], locations: [String:Any] = [:]
var view = "AXOutline", label = "", sidebar = true
func CFEqual(_ a: String, _ b: String) -> Bool { a == b }
func title(_ item: String) -> String {
  if item == window { return "Poster" }
  if ["panel","other"].contains(item) { return label }
  return item
}
func matches(_ item: String, _ value: String) -> Bool { title(item) == value }
func role(_ item: String) -> String {
  switch item {
  case "Main menu": return "AXPopUpButton"
  case "panel", "other": return "AXSheet"
  case "sidebar": return "AXOutline"
  case "files": return view
  case "Open", "Cancel": return "AXButton"
  case "row", "wrong", "duplicate": return "AXRow"
  case "caption": return "AXStaticText"
  case "field": return "AXTextField"
  default: return steps.contains(item) ? "AXMenuItem" : "AXGroup"
  }
}
func children(_ item: String) -> [String] {
  switch item {
  case "Development": return mode == "duplicate-menu" ? steps + steps : steps
  case window: return mode == "sheet-attribute" ? [] : sheets
  case "panel":
    if mode == "reordered" { return ["files", "sidebar", "Open", "Cancel"] }
    return (sidebar ? ["sidebar"] : []) + ["files","Open","Cancel"]
  case "home": return ["homeCell"]
  case "row": return ["cell"]
  case "cell": return mode == "table" ? ["group"] : ["field"]
  case "group": return ["caption"]
  case "wrong":
    if mode == "unreadable" || (mode == "refresh" && poll < 5) { incompleteAX = true }
    return ["wrongCell"]
  default: return []
  }
}
func attribute(_ item: String, _ key: String) -> Any? {
  if item == window && key == "AXSheets" { return sheets }
  if item == "panel" && key == "AXDescription" && mode == "sheet-attribute" { return "Choose plugin manifest file" }
  if key == "AXVisibleRows" && mode == "virtualized" && item == "files" { return ["row"] }
  if key == "AXRows" { return item == "files" ? listing : ["home"] }
  if key == "AXSubrole" && item == "sidebar" && mode != "original" { return "AXSourceList" }
  if key == "AXSelectedRows" { return item == "files" ? selection : ["home"] }
  if key == "AXURL" { return locations[item] }
  return nil
}
func unique(_ items: [String], _ matches: (String) -> Bool) -> String? {
  let found = items.filter(matches)
  return found.count == 1 ? found[0] : nil
}
func registrationState() -> String { installed ? "ready" : "missing" }
func registered() -> Bool { installed }
func identity() -> String { "unverified" }
func background() -> Bool { inactive }
func validTarget() -> Bool { inactive }
func pipeStatus() -> Int16 { 0 }
func prepare(_ state: TabState, expectedRegistration: String) -> Bool { registrationState() == expectedRegistration }
func controls(_ item: String) -> [String] { menu < steps.count ? [steps[menu]] : [] }
func busy(_ items: [String]) -> Bool { false }
func waitFor(_ timeout: Double, _ observe: () -> Readiness) -> Bool {
  for _ in 0..<8 {
    guard inactive else { return false }
    if menu == steps.count {
      poll += 1
      if mode == "delayed" {
        if poll == 3 { label = "  Pick   Extension Manifest File..." }
        if poll == 6 { listing = ["wrong","row"] }
      }
      if mode == "cancel" && poll == 2 { sheets = [] }
      if mode == "replaced-loading" && poll == 2 { sheets = ["other"] }
    }
    switch observe() {
    case .ready: return inactive
    case .refused: return false
    case .pending: continue
    }
  }
  return false
}
func canPress(_ item: String) -> Bool {
  if item == "Open" {
    openPolls += 1
    switch mode {
    case "delayed": return openPolls >= 3
    case "wrong-row": selection = ["wrong"]
    case "stale": listing = ["wrong"]
    case "changed-url": locations["field"] = decoy
    case "other-registration": installed = true
    case "changed-bytes": try! (bytes + Data([10])).write(to: file)
    case "replacement": sheets = ["other"]
    case "focus": inactive = false
    default: break
    }
  }
  return true
}
func fixtureSelect(_ list: String, _ name: String, _ value: [String]) -> Result {
  precondition(list == "files" && name == "AXSelectedRows" && value == ["row"])
  precondition(sheets == ["panel"] && inactive)
  selection = value
  actions.append("select")
  return .success
}
func fixtureAction(_ item: String, _ action: String) -> Result {
  precondition(inactive)
  if menu < steps.count {
    precondition(item == steps[menu] && action == "AXPress" && sheets.isEmpty)
    menu += 1
    if menu == steps.count && mode != "missing" {
      sheets = mode == "two-sheets" ? ["panel", "other"] : ["panel"]
    }
    return .success
  }
  precondition(sheets == ["panel"])
  actions.append(item)
  if action == "AXOpen" {
    if item == "homeCell" {
      let aliases = try! FileManager.default.contentsOfDirectory(at: home, includingPropertiesForKeys: nil)
        .filter { $0.lastPathComponent.hasPrefix("! Creative Figma Bridge ") }
      precondition(aliases.count == 1)
      listing = ["row"]
      locations["field"] = aliases[0]
      if mode == "navigated-with-error" { return .failure }
    } else {
      precondition(item == "field" && selection == ["row"])
      if mode == "alias-fail" { return .failure }
      locations["field"] = file
      selection = []
      if mode == "navigated-with-error" { return .failure }
    }
  } else {
    precondition(action == "AXPress")
    if item == "Open" {
      precondition(selection == ["row"] && !installed)
      sheets = []
      installed = mode != "unconfirmed"
    }
  }
  return .success
}
// NATIVE IMPORT

func check(_ scenario: String, _ expected: [String], _ error: String? = nil) {
  mode = scenario
  menu = 0; poll = 0; openPolls = 0
  selection = []; actions = []; sheets = []
  installed = false; inactive = true
  view = mode == "table" ? "AXTable" : "AXOutline"
  label = "pick extension manifest file"
  sidebar = mode != "no-sidebar" && mode != "table"
  listing = ["wrong","row"]
  locations = ["wrongCell":decoy, "field":file, "homeCell":home]
  switch mode {
  case "unreadable", "refresh": listing = ["row", "wrong"]; sidebar = false
  case "table": locations["field"] = nil; locations["caption"] = file.absoluteString
  case "no-sidebar": locations["field"] = nil; locations["row"] = file
  case "sheet-attribute", "replaced-loading", "cancel": label = ""
  case "delayed": label = ""; listing = []
  case "unknown": label = "Open"
  case "unsupported": view = "AXGrid"; sidebar = false
  case "pre-existing": sheets = ["panel"]
  case "folder": locations["field"] = folder
  case "tmp-alias": locations["field"] = URL(fileURLWithPath: String(file.path.dropFirst("/private".count)))
  case "sidebar-match": locations["homeCell"] = file; listing = ["wrong"]; selection = ["wrong"]
  case "remote-stale": locations["row"] = "file://remote/manifest.json"; sidebar = false
  case "alias", "alias-fail", "navigated-with-error": listing = ["wrong"]
  case "virtualized": listing += Array(repeating: "wrong", count: 3000)
  case "duplicate": listing.append("duplicate"); locations["duplicate"] = file
  case "remote": locations["field"] = "file://remote" + file.path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)!; sidebar = false
  case "conflict": locations["row"] = decoy; sidebar = false
  default: break
  }
  let result = importBridge()
  if mode == "changed-bytes" { try! bytes.write(to: file) }
  precondition(actions == expected && result == error, "\(mode) got \(actions), \(String(describing: result))")
  if error == nil { precondition(installed && menu == steps.count) }
  let files = try! FileManager.default.contentsOfDirectory(atPath: home.path)
  precondition(files == [".creative-figma"], "alias cleanup failed")
}
for scenario in ["original","table","no-sidebar","sheet-attribute","delayed","reordered","tmp-alias"] {
  check(scenario, ["select","Open"])
}
check("folder", ["select","field","select","Open"])
check("alias", ["homeCell","select","field","select","Open"])
check("navigated-with-error", ["homeCell","select","field","select","Open"])
check("virtualized", ["select","Open"])
check("refresh", ["select","Open"])
check("unreadable", ["Cancel"], "import-folder-unavailable")
check("alias-fail", ["homeCell","select","field","Cancel"], "import-folder-unavailable")
check("duplicate-menu", [], "import-menu-unavailable")
check("pre-existing", [], "import-not-ready")
check("missing", [], "import-picker-unavailable")
check("cancel", [], "import-cancelled")
check("unknown", [], "import-picker-unsupported")
check("unsupported", ["Cancel"], "import-picker-unsupported")
check("two-sheets", [], "import-picker-ambiguous")
check("replaced-loading", [], "import-picker-ambiguous")
check("duplicate", ["Cancel"], "import-picker-ambiguous")
for scenario in ["remote","remote-stale","conflict","sidebar-match"] { check(scenario, ["Cancel"], "import-folder-unavailable") }
for scenario in ["wrong-row","changed-url","other-registration","changed-bytes","stale"] {
  check(scenario, ["select","Cancel"], "import-selection-unverified")
}
check("replacement", ["select"], "import-picker-ambiguous")
check("focus", ["select"], "import-selection-unverified")
check("unconfirmed", ["select","Open"], "import-unconfirmed")
