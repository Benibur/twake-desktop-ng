// macOS looks for the extension in the applications that were opened, at the place they had then. Nobody opens
// « Twake Drive.app »: launchd, or the application around, starts its program directly. So the program opens it: when it
// starts (installed, updated or moved), and whenever macOS does not know the extension.
import CoreServices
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

/// Makes a call to macOS about a folder. macOS keeps a database per folder. When it loads the extension again (an update) while it
/// works on a folder, it may leave that database locked for good: nothing goes to Twake nor comes from it any more, until the
/// extension is loaded once more. A database may also be locked for a moment, so macOS is asked twice before.
func onceUnlocked<T>(pauses: [TimeInterval] = [20, 20, 60], load: () -> Void = loadAgain, _ call: () throws -> T) throws -> T {
    for (n, pause) in pauses.enumerated() {
        do { return try call() } catch where locked(error) {
            if n > 0 { load() }
            Thread.sleep(forTimeInterval: pause)
        }
    }
    return try call()
}

private func locked(_ error: Error) -> Bool {
    let cause = (error as NSError).userInfo[NSUnderlyingErrorKey] as? NSError
    return cause?.domain == "SqliteErrorDomain" && cause?.code == 5 // SQLITE_BUSY
}

private var loaded = Date.distantPast

/// Has macOS load the extension again: once, when several folders ask for it at the same time.
private func loadAgain() {
    DriveFolder.list.sync {
        guard loaded.timeIntervalSinceNow < -10 else { return }
        loaded = .now
        let status = LSRegisterURL(Bundle.main.bundleURL as CFURL, true)
        logger.notice("extension loaded again, macOS kept a folder locked: \(status)")
    }
}
