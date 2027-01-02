// A sync service played by the tests, on a real Unix socket.
import Foundation
@testable import TwakeDrive

struct Asked {
    let method: String
    let params: [String: Any]
}

enum Reply {
    /// The result, as JSON, after some events.
    case result(String, after: [String] = [])
    case refusal(Int)
    /// Closes the connection instead of answering.
    case hangUp
    /// Leaves the caller waiting, for five seconds: a test that waits for nothing must fail, not hang.
    case silence
}

/// Held by the test alone: the socket goes with it.
final class FakeService {
    let path: String
    /// Whoever gives a path removes the socket: two services may follow one another on it.
    private let own: Bool
    private let clients: Clients
    private let listening: DispatchSourceRead
    private let closed = DispatchSemaphore(value: 0)
    private var stopped = false

    /// Short whatever the temporary folder: a socket path holds in 104 bytes.
    static func newPath() -> String {
        FileManager.default.temporaryDirectory.appending(path: "tw-\(UUID().uuidString.prefix(8))").path
    }

    init(_ given: String? = nil, reply: @escaping (Asked) -> Reply) throws {
        let path = given ?? FakeService.newPath(), clients = Clients(reply)
        unlink(path)
        let listener = socket(AF_UNIX, SOCK_STREAM, 0)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8) + [0]) }
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard bound == 0, listen(listener, 16) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        listening = DispatchSource.makeReadSource(fileDescriptor: listener, queue: DispatchQueue(label: "accept"))
        listening.setEventHandler { clients.add(accept(listener, nil, nil)) }
        listening.setCancelHandler { [closed] in
            close(listener)
            closed.signal()
        }
        listening.resume()
        (self.path, self.clients, own) = (path, clients, given == nil)
    }

    deinit {
        stop()
        if own { unlink(path) }
    }

    var asked: [Asked] { clients.lock.withLock { clients.requests } }
    var connections: Int { clients.lock.withLock { clients.accepted } }
    /// Connections the client has not closed.
    var held: Int { clients.lock.withLock { clients.open.count } }

    /// As when the service stops: its socket file stays, its connections are closed.
    func stop() {
        guard !stopped else { return }
        stopped = true
        listening.cancel()
        closed.wait()
        clients.lock.withLock { clients.open.forEach { shutdown($0, SHUT_RDWR) } }
    }
}

private final class Clients: @unchecked Sendable {
    let lock = NSLock()
    var requests: [Asked] = [], open: Set<Int32> = [], accepted = 0
    private let reply: (Asked) -> Reply

    init(_ reply: @escaping (Asked) -> Reply) { self.reply = reply }

    func add(_ fd: Int32) {
        guard fd >= 0 else { return }
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        lock.withLock { accepted += 1; _ = open.insert(fd) }
        Thread { self.serve(fd) }.start()
    }

    private func serve(_ fd: Int32) {
        var pending = Data(), buffer = [UInt8](repeating: 0, count: 1 << 16)
        defer { lock.withLock { _ = open.remove(fd) }; close(fd) }
        while case let n = read(fd, &buffer, buffer.count), n > 0 {
            pending.append(contentsOf: buffer[..<n])
            while let end = pending.firstIndex(of: 0x0A) {
                let line = Data(pending[..<end])
                pending = Data(pending[(end + 1)...])
                guard let request = try? JSONSerialization.jsonObject(with: line) as? [String: Any], let method = request["method"] as? String
                else { return }
                let asked = Asked(method: method, params: request["params"] as? [String: Any] ?? [:])
                lock.withLock { requests.append(asked) }
                let id = request["id"] ?? 0
                switch reply(asked) {
                case .result(let result, let events):
                    say(fd, events.map { #"{"jsonrpc":"2.0","method":"event","params":\#($0)}"# + "\n" }.joined()
                        + #"{"jsonrpc":"2.0","id":\#(id),"result":\#(result)}"# + "\n")
                case .refusal(let code): say(fd, #"{"jsonrpc":"2.0","id":\#(id),"error":{"code":\#(code),"message":"no"}}"# + "\n")
                case .hangUp: return
                case .silence: DispatchQueue.global().asyncAfter(deadline: .now() + 5) { [self] in lock.withLock { if open.contains(fd) { shutdown(fd, SHUT_RDWR) } } }
                }
            }
        }
    }

    private func say(_ fd: Int32, _ text: String) {
        var rest = Array(text.utf8)[...]
        while !rest.isEmpty {
            let n = rest.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
            guard n > 0 else { return }
            rest = rest.dropFirst(n)
        }
    }
}

/// Runs `body` until it is true, for a few seconds.
func eventually(_ seconds: TimeInterval = 5, _ body: () -> Bool) -> Bool {
    let end = Date() + seconds
    while Date() < end {
        if body() { return true }
        Thread.sleep(forTimeInterval: 0.02)
    }
    return body()
}
