// macOS looks for the extension in the applications that were opened, at the place they had then. Nobody opens
// « Twake Drive.app »: launchd, or the application around, starts its program directly. So the program opens it: when it
// starts (installed, updated or moved), and whenever macOS does not know the extension.
import FileProvider
import Foundation

/// The argument of that opening: the program has nothing to do, and leaves (main.swift).
let justOpened = "--just-opened"

/// Shows nothing, and leaves the window of the user in front.
@discardableResult func openMyself() -> Bool {
    let p = Process()
    p.executableURL = URL(filePath: "/usr/bin/open")
    p.arguments = ["-n", "-g", "-j", "-a", Bundle.main.bundlePath, "--args", justOpened] // -n: this program runs already
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return false }
    p.waitUntilExit()
    logger.notice("application opened for macOS to know the extension: \(p.terminationStatus)")
    return p.terminationStatus == 0
}

/// Makes a call to macOS. If it does not know the extension, opens the application and asks again, for a few seconds.
func onceKnown<T>(pauses: [TimeInterval] = [0.2, 0.5, 1, 2], open: () -> Bool = openMyself, _ call: () throws -> T) throws -> T {
    do { return try call() } catch let e as NSFileProviderError where e.code == .providerNotFound {
        guard open() else { throw e } // thrown away, or moved
    }
    for pause in pauses {
        do { return try call() } catch let e as NSFileProviderError where e.code == .providerNotFound {
            Thread.sleep(forTimeInterval: pause)
        }
    }
    return try call()
}
