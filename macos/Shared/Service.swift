// Client of the local API of a sync service: JSON-RPC 2.0 over a Unix socket, one message per line
// (core/crates/twake-service/src/rpc.rs).
import Foundation

/// Error answered by the service. Codes: `code` in core/crates/twake-vfs-macos/src/fs.rs.
struct Refusal: Error, Decodable, Equatable {
    let code: Int
    let message: String

    static let noSuchItem = -32004, unreachable = -32003, excluded = -32020, deletionRejected = -32022, notEmpty = -32023
    /// The folder where the item goes.
    static let noSuchFolder = -32021
    static let anchorExpired = -32024, notAuthenticated = -32026, cannotSynchronize = -32027, cancelled = -32028
    static let diskFull = -32029, keptByFolder = -32030
}

/// No service at the other end of the socket: not started yet, stopped, or stopped while it was answering.
struct ServiceGone: Error { let reason: String }

/// What the service says before it answers: progress of a transfer (`fp.fetch`, contents received), or news (`fp.watch`).
struct Event: Decodable, Equatable {
    var done: Int64?
    var total: Int64?
    var anchor: String?
    /// Limits of the Preferences on the space used by the downloaded files.
    var limits: [UInt64]?
    var online: Bool?
}

/// One connection: one call at a time, the service answers in order.
private final class Connection {
    private let fd: Int32
    private var pending = Data()

    init(path: String) throws {
        fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw ServiceGone(reason: "socket: errno \(errno)") }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8) + [0]
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else {
            throw ServiceGone(reason: "socket path too long: \(bytes.count) bytes")
        }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        let done = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard done == 0 else { throw ServiceGone(reason: "connect: errno \(errno)") }
    }

    /// Runs after an `init` that throws too, once `fd` is set: nothing else may close it, another thread has its number by then.
    deinit { close(fd) }

    /// Ends the call in progress on this connection, from any thread: its reader gets the end of the stream.
    func cut() { shutdown(fd, SHUT_RDWR) }

    func send(_ line: Data) throws {
        try line.withUnsafeBytes { (all: UnsafeRawBufferPointer) in
            var rest = all
            while !rest.isEmpty {
                let n = write(fd, rest.baseAddress, rest.count)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw ServiceGone(reason: "write: errno \(errno)") }
                rest = UnsafeRawBufferPointer(rebasing: rest[n...])
            }
        }
    }

    func line() throws -> Data {
        var searched = pending.startIndex
        while true {
            if let end = pending[searched...].firstIndex(of: 0x0A) {
                let line = Data(pending[..<end])
                pending = Data(pending[(end + 1)...])
                return line
            }
            searched = pending.endIndex
            var buffer = [UInt8](repeating: 0, count: 1 << 16)
            let n = read(fd, &buffer, buffer.count)
            if n < 0 && errno == EINTR { continue }
            guard n > 0 else { throw ServiceGone(reason: n == 0 ? "connection closed" : "read: errno \(errno)") }
            pending.append(contentsOf: buffer[..<n])
        }
    }
}

private struct Request<P: Encodable>: Encodable {
    let jsonrpc = "2.0", id = 1
    let method: String
    let params: P
}

private struct Message<R: Decodable>: Decodable {
    let params: Event?
    let result: R?
    let error: Refusal?
    /// `result` is there, even null.
    let answered: Bool

    enum Key: CodingKey { case params, result, error }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        answered = c.contains(.result)
        params = answered ? nil : try c.decodeIfPresent(Event.self, forKey: .params)
        result = try c.decodeIfPresent(R.self, forKey: .result)
        error = try c.decodeIfPresent(Refusal.self, forKey: .error)
    }
}

/// Parameters or answer without any field.
struct Nothing: Codable, Equatable {}

/// The sync service of one account. Calls block, and can be made from several threads.
final class Service {
    private let path: String
    private let patience: TimeInterval
    private let lock = NSLock()
    private var idle: [Connection] = []

    /// `patience`: how long a call waits for a service that is starting.
    init(path: String, patience: TimeInterval = 2) {
        self.path = path
        self.patience = patience
    }

    /// `progress`: cancelling it gives the call up, on both sides.
    func call<P: Encodable, R: Decodable>(_ method: String, _ params: P, progress: Progress? = nil,
                                          event: ((Event) -> Void)? = nil) throws -> R {
        var line = try JSONEncoder().encode(Request(method: method, params: params))
        line.append(0x0A)
        while let c = reused() {
            // Closed since its last call when the service was restarted: nothing was asked, another one is taken.
            if let answer: R = try exchange(line, on: c, progress, event, mayBeClosed: true) { return answer }
        }
        guard let answer: R = try exchange(line, on: opened(progress), progress, event, mayBeClosed: false) else {
            throw ServiceGone(reason: "no answer")
        }
        return answer
    }

    private func reused() -> Connection? { lock.withLock { idle.popLast() } }

    private func opened(_ progress: Progress?) throws -> Connection {
        let start = Date()
        while true {
            do { return try Connection(path: path) } catch {
                if Date().timeIntervalSince(start) > patience || progress?.isCancelled == true { throw error }
                Thread.sleep(forTimeInterval: 0.1)
            }
        }
    }

    /// Nil when `c` was closed before it gave anything back.
    private func exchange<R: Decodable>(_ line: Data, on c: Connection, _ progress: Progress?, _ event: ((Event) -> Void)?,
                                        mayBeClosed: Bool) throws -> R? {
        progress?.cancellationHandler = { c.cut() }
        defer { progress?.cancellationHandler = nil }
        if progress?.isCancelled == true { throw CocoaError(.userCancelled) }
        var heard = false
        do {
            try c.send(line)
            while true {
                let message = try JSONDecoder().decode(Message<R>.self, from: c.line())
                heard = true
                if message.answered || message.error != nil {
                    progress?.cancellationHandler = nil // from now on the connection belongs to the next call
                    keep(c)
                    if let e = message.error { throw e }
                    guard let result = message.result else { throw ServiceGone(reason: "empty answer") }
                    return result
                }
                if let e = message.params { event?(e) }
            }
        } catch let e as ServiceGone {
            if progress?.isCancelled == true { throw CocoaError(.userCancelled) }
            if mayBeClosed && !heard { return nil }
            throw e
        }
    }

    private func keep(_ c: Connection) { lock.withLock { if idle.count < 16 { idle.append(c) } } }
}
