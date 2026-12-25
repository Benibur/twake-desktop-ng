// What the extension and the supervisor say to the system log. No file name in it: only numbers.
//   log stream --level info --predicate 'subsystem == "app.twake.desktop.ng"'
import Foundation
import os

let logger = Logger(subsystem: "app.twake.desktop.ng", category: Bundle.main.bundleURL.pathExtension == "appex" ? "extension" : "supervisor")

/// What the system log may say of an error: its kind. Its text can name a file (the service writes it in its own log).
func brief(_ error: Error) -> String {
    if let e = error as? Refusal { return "refused, \(e.code)" }
    if let e = error as? ServiceGone { return "no service, \(e.reason)" }
    let e = error as NSError, cause = e.userInfo[NSUnderlyingErrorKey] as? NSError
    return "\(e.domain) \(e.code)" + (cause.map { ", from \($0.domain) \($0.code)" } ?? "")
}
