// Started with the session by macOS (agent of the application, ADR 035): keeps one sync service per account running, and
// speaks to macOS for them.
import FileProvider
import Foundation
import os

let logger = Logger(subsystem: "app.twake.desktop.ng", category: "supervisor")

final class Supervisor {
    private let group: URL
    private let executable: URL
    private var running: [String: (service: ServiceProcess, folder: DriveFolder, label: String)] = [:]
    private var watcher: DispatchSourceFileSystemObject?
    private let version = Supervisor.installed()

    init(group: URL, executable: URL) {
        self.group = group
        self.executable = executable
    }

    /// The services and folders follow the list of accounts, read again when it changes.
    func follow() {
        update()
        let folder = open(group.appending(path: "accounts").path, O_EVTONLY)
        watcher = DispatchSource.makeFileSystemObjectSource(fileDescriptor: folder, eventMask: .write, queue: .main)
        watcher?.setEventHandler { [weak self] in DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self?.update() } }
        watcher?.resume()
        Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.update() }
    }

    /// What tells one installation of this program from another; nil when the application is not there.
    private static func installed() -> [Int]? {
        var s = stat()
        guard let path = Bundle.main.executablePath, stat(path, &s) == 0 else { return nil }
        return [Int(s.st_dev), Int(s.st_ino), s.st_mtimespec.tv_sec]
    }

    private func update() {
        if let now = Self.installed(), now != version {
            logger.notice("the application was updated: starting again")
            exit(0) // macOS starts the new one
        }
        for r in running.values { r.service.log.trim() }
        let accounts: [AccountFolder]
        do { accounts = try AccountFolder.all(in: group) } catch {
            return logger.error("accounts not readable: \(error, privacy: .public)")
        }
        for a in accounts {
            guard let label = try? a.account().label, running[a.id]?.label != label else { continue }
            running[a.id]?.folder.stop() // renamed: declared again under its new name
            let service = running[a.id]?.service ?? {
                let s = ServiceProcess(a, executable: executable)
                s.start()
                return s
            }()
            let folder = DriveFolder(a, label: label)
            folder.start()
            running[a.id] = (service, folder, label)
        }
        for (id, r) in running where !accounts.contains(where: { $0.id == id }) {
            logger.notice("\(id, privacy: .public): account removed")
            r.folder.stop()
            r.service.stop()
            running[id] = nil
        }
        forget(allBut: Set(accounts.map(\.id)))
    }

    /// Folders of accounts that are no longer there.
    private func forget(allBut known: Set<String>) {
        DriveFolder.list.async {
            do {
                for d in try DriveFolder.declared() where !known.contains(d.identifier.rawValue) { try DriveFolder.remove(d) }
            } catch {
                logger.error("folders of removed accounts: \(error, privacy: .public)")
            }
        }
    }
}

guard let group = groupContainer(), let executable = Bundle.main.url(forAuxiliaryExecutable: "twake-vfs-macos") else {
    logger.fault("no app group container, or no service in the application")
    exit(78) // EX_CONFIG
}
// Two supervisors would start two services for one account.
let lock = open(group.appending(path: "supervisor.lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else {
    logger.error("another supervisor is running")
    Thread.sleep(forTimeInterval: 10) // macOS starts it again at once otherwise
    exit(75) // EX_TEMPFAIL
}
logger.notice("started, pid \(getpid())")
let supervisor = Supervisor(group: group, executable: executable)
supervisor.follow()
RunLoop.main.run()
