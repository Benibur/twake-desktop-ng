// Started with the session by macOS (agent of the application, ADR 037): keeps one sync service per account running, and
// speaks to macOS for them.
import FileProvider
import Foundation

final class Supervisor {
    private let group: URL
    private let executable: URL
    private var running: [String: (service: ServiceProcess, folder: DriveFolder, label: String)] = [:]
    private var watcher: DispatchSourceFileSystemObject?
    private let installation = Bundle.main.executablePath.flatMap(Installation.init)

    init(group: URL, executable: URL) {
        self.group = group
        self.executable = executable
    }

    /// The services and folders follow the list of accounts, read again when it changes.
    func follow() {
        update()
        installation?.whenMoved { [weak self] in self?.update() }
        let folder = open(group.appending(path: "accounts").path, O_EVTONLY)
        watcher = DispatchSource.makeFileSystemObjectSource(fileDescriptor: folder, eventMask: .write, queue: .main)
        watcher?.setEventHandler { [weak self] in DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self?.update() } }
        watcher?.resume()
        Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.update() }
    }

    private func update() {
        switch installation?.state {
        case .replaced:
            logger.notice("the application was updated: starting again")
            exit(0) // macOS starts the new one
        case .thrownAway:
            // Or an update has just taken the old one away, and brings the new one.
            return DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [self] in if installation?.state == .thrownAway { leave() } }
        default: break
        }
        for r in running.values { r.service.log.trim() }
        let accounts: [AccountFolder]
        do { accounts = try AccountFolder.all(in: group) } catch {
            return logger.error("accounts not readable: \(brief(error), privacy: .public)")
        }
        for a in accounts {
            guard let settings = try? a.account(), running[a.id]?.label != settings.label else { continue }
            running[a.id]?.folder.stop() // renamed: declared again under its new name
            let service = running[a.id]?.service ?? {
                let s = ServiceProcess(a, instance: settings.url, executable: executable)
                s.start()
                return s
            }()
            let folder = DriveFolder(a, label: settings.label)
            folder.start()
            running[a.id] = (service, folder, settings.label)
        }
        for (id, r) in running where !accounts.contains(where: { $0.id == id }) {
            logger.notice("\(id, privacy: .public): account removed")
            r.folder.stop()
            r.service.stop()
            running[id] = nil
        }
        forgetRemoved()
    }

    /// Takes the folders of the accounts that are no longer there out of the Finder, then erases what these accounts kept.
    private func forgetRemoved() {
        DriveFolder.list.async { [group] in
            do {
                let known = try AccountFolder.all(in: group).map(\.id)
                for d in try DriveFolder.declared() where !known.contains(d.identifier.rawValue) { try DriveFolder.remove(d) }
                try AccountFolder.eraseRemoved(in: group)
            } catch {
                logger.error("removed accounts: \(brief(error), privacy: .public)")
            }
        }
    }

    /// The application is in the Trash: its folders leave the Finder while macOS still knows its extension. The accounts stay as
    /// they are, unsent changes included, for the application to find them if it comes back.
    private func leave() {
        logger.notice("the application was thrown away: its folders go too")
        for r in running.values {
            r.folder.stop()
            r.service.stop()
        }
        DriveFolder.list.sync {
            do {
                for d in try DriveFolder.declared() { try DriveFolder.remove(d) }
            } catch {
                logger.error("folders not removed: \(brief(error), privacy: .public)")
            }
        }
        exit(0)
    }
}

if CommandLine.arguments.contains(justOpened) { exit(0) }
guard let group = groupContainer(), let executable = Bundle.main.url(forAuxiliaryExecutable: "twake-vfs-macos"), let alone = Alone(in: group) else {
    logger.fault("no app group container, or no service in the application")
    exit(78) // EX_CONFIG
}
// The application asks which supervisor runs.
if CommandLine.arguments.contains("--pid") {
    guard let pid = alone.holder else { exit(1) }
    print(pid)
    exit(0)
}
// The user does not want it in the background: the application runs it itself, and holds its input. It leaves with it.
if CommandLine.arguments.contains("--attached") {
    Thread.detachNewThread {
        _ = try? FileHandle.standardInput.readToEnd()
        exit(0)
    }
}
let supervisor = Supervisor(group: group, executable: executable)
guard alone.wait() else {
    logger.fault("supervisor.lock: \(errno)")
    exit(71) // EX_OSERR
}
logger.notice("started, pid \(getpid())")
DriveFolder.list.async { openMyself() }
supervisor.follow()
RunLoop.main.run()
