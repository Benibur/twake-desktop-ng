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

final class FakeService: @unchecked Sendable {
    let path: String
    private let listener: Int32
    private let reply: (Asked) -> Reply
    private let lock = NSLock()
    private var requests: [Asked] = []
    private var open: Set<Int32> = []
    private var accepted = 0

    /// Short whatever the temporary folder: a socket path holds in 104 bytes.
    static func newPath() -> String {
        FileManager.default.temporaryDirectory.appending(path: "tw-\(UUID().uuidString.prefix(8))").path
    }

    init(_ path: String = FakeService.newPath(), reply: @escaping (Asked) -> Reply) throws {
        self.path = path
        self.reply = reply
        unlink(path)
        listener = socket(AF_UNIX, SOCK_STREAM, 0)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8) + [0]) }
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard bound == 0, listen(listener, 16) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        Thread { [self] in
            while case let fd = accept(listener, nil, nil), fd >= 0 {
                var on: Int32 = 1
                setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
                lock.withLock { accepted += 1; _ = open.insert(fd) }
                Thread { self.serve(fd) }.start()
            }
        }.start()
    }

    deinit { stop() }

    var asked: [Asked] { lock.withLock { requests } }
    var connections: Int { lock.withLock { accepted } }
    /// Connections the client has not closed.
    var held: Int { lock.withLock { open.count } }

    /// As when the service stops: its socket file stays, its connections are closed.
    func stop() {
        shutdown(listener, SHUT_RDWR)
        close(listener)
        lock.withLock { open.forEach { shutdown($0, SHUT_RDWR) } }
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
