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

    private func update() {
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
        NSFileProviderManager.getDomainsWithCompletionHandler { domains, error in
            if let error { return logger.error("folders not listed: \(error, privacy: .public)") }
            for d in domains where !known.contains(d.identifier.rawValue) {
                do { try DriveFolder.remove(d) } catch { logger.error("folder not removed: \(error, privacy: .public)") }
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
