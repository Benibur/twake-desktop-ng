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

    private func lines(_ name: String) -> [String] {
        ((try? String(contentsOf: root.appending(path: name), encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
    }
    var pids: [pid_t] { lines("pids").compactMap { pid_t($0) } }
    var arguments: [String] { lines("arguments") }
}

private func alive(_ pid: pid_t) -> Bool { kill(pid, 0) == 0 }

@Suite struct SupervisorTests {
    @Test func aServiceThatStopsIsStartedAgain() throws {
        let s = try Setting(), service = ServiceProcess(s.account, executable: s.program)
        service.start()
        #expect(eventually { s.pids.count == 1 })
        kill(try #require(s.pids.first), SIGKILL)
        #expect(eventually { s.pids.count == 2 && alive(s.pids[1]) })
        service.stop()
        #expect(!alive(s.pids[1]))
        Thread.sleep(forTimeInterval: 2.5) // longer than the wait before a new start
        #expect(s.pids.count == 2)
        #expect(s.arguments.first == "serve --data-dir \(s.account.data.path) --socket \(s.account.socket.path) --token-file \(s.account.token.path)")
    }

    /// 2 s, then 4 s, and so on: a service that cannot start does not take the processor.
    @Test func aServiceThatKeepsStoppingIsStartedLessAndLess() throws {
        let s = try Setting("exit 1"), service = ServiceProcess(s.account, executable: s.program)
        service.start()
        Thread.sleep(forTimeInterval: 3.5)
        #expect(s.pids.count == 2)
        service.stop()
        #expect(eventually { (try? String(contentsOf: s.account.log, encoding: .utf8)) == "started\nstarted\n" })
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
        let account = Account(id: s.account.id, url: "https://alice.example.org", label: "Alice")
        try JSONEncoder().encode(account).write(to: s.account.settings)
        #expect(try AccountFolder.all(in: group) == [s.account] && s.account.account() == account)
    }

    /// 104 bytes with the final zero, whatever the account.
    @Test func theSocketPathIsShort() {
        let group = URL(filePath: "/Users/\(String(repeating: "u", count: 28))/Library/Group Containers/KUT463DS29.app.twake.desktop.ng")
        let long = AccountFolder(group: group, id: String(repeating: "a", count: 200) + ".example.org_18080")
        #expect(long.socket.path.utf8.count < 104)
        #expect(long.socket != AccountFolder(group: group, id: "alice.example.org").socket)
    }
}
