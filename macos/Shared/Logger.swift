// What the extension and the supervisor say to the system log. No file name in it: only numbers.
//   log stream --level info --predicate 'subsystem == "app.twake.desktop.ng"'
import Foundation
import os

let logger = Logger(subsystem: "app.twake.desktop.ng", category: Bundle.main.bundleURL.pathExtension == "appex" ? "extension" : "supervisor")
