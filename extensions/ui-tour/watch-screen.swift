import AppKit

func log(_ message: String) {
  print(Date().formatted(date: .omitted, time: .standard), message)
  fflush(stdout)
}

func dockApps() -> Set<String> {
  let apps = NSWorkspace.shared.runningApplications.filter { app in
    app.activationPolicy == .regular
  }

  return Set(apps.map { "\($0.localizedName ?? "unnamed") (\($0.processIdentifier))" })
}

func windows() -> [Int: String] {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID)
  var owners: [Int: String] = [:]

  for window in list as? [[String: Any]] ?? [] {
    guard let number = window[kCGWindowNumber as String] as? Int else {
      continue
    }

    let name = window[kCGWindowOwnerName as String] ?? "unnamed"
    let process = window[kCGWindowOwnerPID as String] ?? 0
    owners[number] = "\(name) (\(process))"
  }

  return owners
}

_ = NSApplication.shared

let seconds = CommandLine.arguments.dropFirst().first.flatMap(Double.init) ?? 60
let end = Date().addingTimeInterval(seconds)
var frontApp = ""
var knownApps = dockApps()
var knownWindows = Set(windows().keys)
var checks = 0

while Date() < end {
  RunLoop.current.run(until: Date().addingTimeInterval(0.03))
  checks += 1

  let front = NSWorkspace.shared.frontmostApplication
  let name = "\(front?.localizedName ?? "none") (\(front?.processIdentifier ?? 0))"

  if name != frontApp {
    log("front app: \(name)")
    frontApp = name
  }

  for app in dockApps().subtracting(knownApps) {
    log("new Dock app: \(app)")
    knownApps.insert(app)
  }

  for (number, owner) in windows() where !knownWindows.contains(number) {
    log("new window: \(owner)")
    knownWindows.insert(number)
  }
}

log("done after \(checks) checks")
