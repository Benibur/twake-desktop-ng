// The process of the service, kept running, and the places of an account. What the supervisor asks to macOS needs a signed
// application: see macos/README.md.
import Foundation
import Testing
@testable import TwakeDrive

/// An account in a folder of its own, and a program that plays the service: it notes its start, then waits for its input to
/// close as the real one does.
private final class Setting {
    let account: AccountFolder, program: URL
    private let root = FileManager.default.temporaryDirectory.appending(path: "tw-sup-\(UUID().uuidString)")

    init(_ script: String = "cat >/dev/null") throws {
        account = AccountFolder(group: root, id: "alice.example.org")
        program = root.appending(path: "service")
        try FileManager.default.createDirectory(at: account.root, withIntermediateDirectories: true)
        try "#!/bin/sh\necho $$ >> '\(root.path)/pids'\necho \"$@\" >> '\(root.path)/arguments'\necho started >&2\n\(script)\n".write(to: program, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: program.path)
    }

    deinit { try? FileManager.default.removeItem(at: root) }

    func service(_ later: Later) -> ServiceProcess {
        ServiceProcess(account, instance: "https://alice.example.org", executable: program, after: later.add)
    }

    private func lines(_ name: String) -> [String] {
        ((try? String(contentsOf: root.appending(path: name), encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
    }
    var pids: [pid_t] { lines("pids").compactMap { pid_t($0) } }
    var arguments: [String] { lines("arguments") }
}

/// What is put off, for the tests to do it when they want.
private final class Later {
    private let lock = NSLock()
    private var all: [(seconds: TimeInterval, body: () -> Void)] = []

    func add(_ seconds: TimeInterval, _ body: @escaping () -> Void) { lock.withLock { all.append((seconds, body)) } }
    var seconds: [TimeInterval] { lock.withLock { all.map(\.seconds) } }
    func doLast() { lock.withLock { all.last }?.body() }
}

private func alive(_ pid: pid_t) -> Bool { kill(pid, 0) == 0 }

@Suite struct SupervisorTests {
    @Test func aServiceThatStopsIsStartedAgain() throws {
        let s = try Setting(), later = Later(), service = s.service(later)
        service.start()
        #expect(eventually { s.pids.count == 1 })
        kill(try #require(s.pids.first), SIGKILL)
        #expect(eventually { later.seconds.count == 1 })
        later.doLast()
        #expect(eventually { s.pids.count == 2 && alive(s.pids[1]) })
        service.stop()
        #expect(!alive(s.pids[1]))
        #expect(s.arguments.first == "--instance https://alice.example.org serve --data-dir \(s.account.data.path) --socket \(s.account.socket.path)")
    }

    /// A service that cannot start does not take the processor.
    @Test func aServiceThatKeepsStoppingIsStartedLessAndLess() throws {
        let s = try Setting("exit 1"), later = Later(), service = s.service(later)
        service.start()
        for n in 1...7 {
            #expect(eventually { later.seconds.count == n })
            if n < 7 { later.doLast() }
        }
        #expect(later.seconds == [2, 4, 8, 16, 32, 60, 60] && s.pids.count == 7)
        #expect(try String(contentsOf: s.account.log, encoding: .utf8) == String(repeating: "started\n", count: 7))
    }

    @Test func aServiceStoppedMeanwhileIsNotStartedAgain() throws {
        let s = try Setting("exit 1"), later = Later(), service = s.service(later)
        service.start()
        #expect(eventually { later.seconds.count == 1 })
        try FileManager.default.removeItem(at: s.account.log)
        service.stop()
        later.doLast()
        service.stop() // comes after the start asked just before
        #expect(!FileManager.default.fileExists(atPath: s.account.log.path), "a start opens the log")
    }

    @Test func theLogDoesNotGrowForEver() throws {
        let s = try Setting(), log = Log(url: s.account.log, limit: 10), file = try log.opened()
        try file.write(contentsOf: Data("0123456789".utf8))
        log.trim()
        #expect(try String(contentsOf: log.url, encoding: .utf8) == "0123456789")
        try file.write(contentsOf: Data("+".utf8))
        log.trim()
        try file.write(contentsOf: Data("next".utf8)) // same open file: goes at the new end
        #expect(try String(contentsOf: log.url, encoding: .utf8) == "next")
        #expect(try String(contentsOf: log.url.appendingPathExtension("old"), encoding: .utf8) == "0123456789+")
    }

    @Test func theAccountsOfTheMac() throws {
        let s = try Setting(), group = s.account.group
        #expect(try AccountFolder.all(in: group).isEmpty) // a folder without `account.json` is being made, or erased
        try #"{"label":"Alice","url":"https://alice.example.org"}"#.write(to: s.account.settings, atomically: true, encoding: .utf8)
        #expect(try AccountFolder.all(in: group) == [s.account] && s.account.account() == Account(label: "Alice", url: "https://alice.example.org"))
    }

    /// 104 bytes with the final zero, whatever the account.
    @Test func theSocketPathIsShort() {
        let group = URL(filePath: "/Users/\(String(repeating: "u", count: 28))/Library/Group Containers/KUT463DS29.app.twake.desktop.ng")
        let long = AccountFolder(group: group, id: String(repeating: "a", count: 200) + ".example.org_18080")
        #expect(long.socket.path.utf8.count < 104)
        #expect(long.socket != AccountFolder(group: group, id: "alice.example.org").socket)
    }

    /// The names of the user's files stay out of the system log, that any program run by an administrator can read.
    @Test func anErrorIsToldWithoutItsText() {
        #expect(brief(Refusal(code: Refusal.excluded, message: "secret.odt: stays on this Mac")) == "refused, -32020")
        let missing = CocoaError(.fileNoSuchFile, userInfo: [NSFilePathErrorKey: "/x/secret.odt", NSUnderlyingErrorKey: POSIXError(.ENOENT)])
        #expect(brief(missing) == "NSCocoaErrorDomain 4, from NSPOSIXErrorDomain 2")
    }
}
