// The sync service of one account, kept running: started again when it stops, later and later when it keeps stopping.
import Foundation

final class ServiceProcess {
    private let account: AccountFolder
    /// Address of the Twake space: the service finds its tokens in the Keychain with it.
    private let instance: String
    private let executable: URL
    /// Does something after a number of seconds.
    private let after: (TimeInterval, @escaping () -> Void) -> Void
    private let queue: DispatchQueue
    private var process: Process?
    let log: Log
    private var stopped = false
    private var pause: TimeInterval = 1

    init(_ account: AccountFolder, instance: String, executable: URL,
         after: @escaping (TimeInterval, @escaping () -> Void) -> Void = { DispatchQueue.global().asyncAfter(deadline: .now() + $0, execute: $1) }) {
        self.account = account
        self.instance = instance
        self.executable = executable
        self.after = after
        queue = DispatchQueue(label: "service \(account.id)")
        log = Log(url: account.log)
    }

    func start() { queue.async { self.launch() } }

    func stop() {
        queue.sync {
            stopped = true
            process?.terminationHandler = nil
            process?.terminate()
            process?.waitUntilExit()
            process = nil
        }
    }

    private func launch() {
        guard !stopped else { return }
        let started = Date()
        do {
            let p = Process()
            p.executableURL = executable
            p.arguments = ["--instance", instance, "serve", "--data-dir", account.data.path, "--socket", account.socket.path]
            // The service leaves when its input closes, that is with the supervisor, whatever the way it ends.
            p.standardInput = Pipe()
            p.standardOutput = FileHandle.nullDevice
            p.standardError = try log.opened()
            p.terminationHandler = { [weak self] p in self?.queue.async { self?.ended(p, lasted: Date().timeIntervalSince(started)) } }
            try p.run()
            process = p
            logger.notice("service \(self.account.id, privacy: .public) started, pid \(p.processIdentifier)")
        } catch {
            logger.error("service \(self.account.id, privacy: .public) not started: \(brief(error), privacy: .public)")
            again(lasted: 0)
        }
    }

    private func ended(_ p: Process, lasted seconds: TimeInterval) {
        logger.error("service \(self.account.id, privacy: .public) ended, status \(p.terminationStatus), after \(Int(seconds)) s")
        process = nil
        again(lasted: seconds)
    }

    private func again(lasted seconds: TimeInterval) {
        pause = seconds > 60 ? 1 : min(pause * 2, 60)
        after(pause) { self.start() }
    }
}

/// What a service says: a file it writes itself, for nothing here to hold it back.
struct Log {
    let url: URL
    var limit: UInt64 = 10 << 20

    /// Each line goes at the end of the file as it is then: `trim` can empty it meanwhile.
    func opened() throws -> FileHandle {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let fd = open(url.path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    /// Starts afresh when the file is big. The part before is kept, once.
    func trim() {
        let fm = FileManager.default, old = url.appendingPathExtension("old")
        guard let size = try? fm.attributesOfItem(atPath: url.path)[.size] as? UInt64, size > limit else { return }
        try? fm.removeItem(at: old)
        try? fm.copyItem(at: url, to: old)
        truncate(url.path, 0)
    }
}
