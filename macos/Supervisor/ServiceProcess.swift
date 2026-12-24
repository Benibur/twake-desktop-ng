// The sync service of one account, kept running: started again when it stops, later and later when it keeps stopping.
import Foundation

final class ServiceProcess {
    private let account: AccountFolder
    private let executable: URL
    private let queue: DispatchQueue
    private var process: Process?
    private var stopped = false
    private var wait: TimeInterval = 1

    init(_ account: AccountFolder, executable: URL) {
        self.account = account
        self.executable = executable
        queue = DispatchQueue(label: "service \(account.id)")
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
            p.arguments = ["serve", "--data-dir", account.data.path, "--socket", account.socket.path, "--token-file", account.token.path]
            // The service leaves when its input closes, that is with the supervisor, whatever the way it ends.
            p.standardInput = Pipe()
            p.standardOutput = FileHandle.nullDevice
            p.standardError = try log()
            p.terminationHandler = { [weak self] p in self?.queue.async { self?.ended(p, after: Date().timeIntervalSince(started)) } }
            try p.run()
            process = p
            logger.notice("service \(self.account.id, privacy: .public) started, pid \(p.processIdentifier)")
        } catch {
            logger.error("service \(self.account.id, privacy: .public) not started: \(error, privacy: .public)")
            again(after: 0)
        }
    }

    private func ended(_ p: Process, after seconds: TimeInterval) {
        logger.error("service \(self.account.id, privacy: .public) ended, status \(p.terminationStatus), after \(Int(seconds)) s")
        process = nil
        again(after: seconds)
    }

    private func again(after seconds: TimeInterval) {
        wait = seconds > 60 ? 1 : min(wait * 2, 60)
        queue.asyncAfter(deadline: .now() + wait) { self.launch() }
    }

    /// The log of the service, started afresh when it gets big.
    private func log() throws -> FileHandle {
        let fm = FileManager.default, url = account.log
        try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 10 << 20 {
            let old = url.appendingPathExtension("old")
            try? fm.removeItem(at: old)
            try fm.moveItem(at: url, to: old)
        }
        if !fm.fileExists(atPath: url.path) { fm.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
        let h = try FileHandle(forWritingTo: url)
        try h.seekToEnd()
        return h
    }
}
