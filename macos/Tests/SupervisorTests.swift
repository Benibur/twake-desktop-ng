// The process of the service, kept running, and the places of an account. What the supervisor asks to macOS needs a signed
// application: see macos/README.md.
import FileProvider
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

private func make(_ files: URL...) throws {
    for f in files {
        try FileManager.default.createDirectory(at: f.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "{}".write(to: f, atomically: false, encoding: .utf8)
    }
}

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

    /// The application only takes `account.json` away: the rest of the account goes once its folder has left the Finder.
    @Test func whatARemovedAccountKeptIsErased() throws {
        let s = try Setting(), group = s.account.group, bob = AccountFolder(group: group, id: "bob.example.org")
        try make(s.account.settings)
        for a in [s.account, bob] { try make(a.data.appending(path: "db"), a.log, a.log.appendingPathExtension("old"), a.socket) }
        try make(group.appending(path: "accounts/.carol.example.org.json")) // being written by the application
        try make(group.appending(path: "accounts/.erased-1/account.json")) // the erasing was interrupted
        #expect(try AccountFolder.all(in: group) == [s.account])
        try AccountFolder.eraseRemoved(in: group)
        let left = try FileManager.default.subpathsOfDirectory(atPath: group.path).filter { $0.contains(".") && !$0.hasSuffix(".org") }
        #expect(Set(left) == ["accounts/alice.example.org/account.json", "accounts/alice.example.org/data", "accounts/alice.example.org/data/db",
                              "accounts/.carol.example.org.json", "logs/alice.example.org.log", "logs/alice.example.org.log.old"])
        #expect(FileManager.default.fileExists(atPath: s.account.socket.path) && !FileManager.default.fileExists(atPath: bob.socket.path))
    }

    /// The user sees one application, that holds « Twake Drive.app », that holds this program.
    @Test func theApplicationIsReplacedOrThrownAway() throws {
        let s = try Setting(), root = s.account.group, files = FileManager.default
        let app = root.appending(path: "Twake.app"), inside = "Contents/Helpers/Drive.app/Contents/MacOS/supervisor"
        func at(_ place: String) -> URL { root.appending(path: place) }
        try make(app.appending(path: inside))
        let i = try #require(Installation(program: app.appending(path: inside).path)), moves = Later()
        i.whenMoved { moves.add(0) {} }
        #expect(i.state == .unchanged)

        try files.createDirectory(at: at("Elsewhere/.Trash"), withIntermediateDirectories: true)
        try files.moveItem(at: app, to: at("Elsewhere/Twake.app"))
        #expect(eventually { moves.seconds.count == 1 })
        #expect(i.state == .unchanged, "moved by the user")
        try make(app.appending(path: inside))
        #expect(i.state == .replaced)

        try files.removeItem(at: app)
        try files.moveItem(at: at("Elsewhere/Twake.app"), to: at("Elsewhere/.Trash/Twake 2.app"))
        #expect(i.state == .thrownAway)
        try make(app.appending(path: "Contents/Info.plist"))
        #expect(i.state == .unchanged, "an update is being copied")
        try files.removeItem(at: app)
        try files.moveItem(at: at("Elsewhere/.Trash/Twake 2.app"), to: app)
        #expect(i.state == .unchanged, "put back")
        try files.removeItem(at: app)
        #expect(i.state == .thrownAway, "erased")
    }

    /// macOS does not know the extension of an application never opened: it is opened once, and macOS asked again.
    @Test func anExtensionThatMacOSDoesNotKnowYet() throws {
        let unknown = NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.providerNotFound.rawValue)
        var asked = 0, opened = 0
        func ask(_ answers: Error?..., opens: Bool = true) throws {
            (asked, opened) = (0, 0)
            try onceKnown(pauses: [0, 0], open: { opened += 1; return opens }) {
                asked += 1
                if let e = answers[asked - 1] { throw e }
            }
        }
        try ask(nil)
        #expect(asked == 1 && opened == 0)
        try ask(unknown, unknown, nil)
        #expect(asked == 3 && opened == 1)
        #expect(throws: NSFileProviderError.self) { try ask(unknown, unknown, unknown, unknown) }
        #expect(asked == 4 && opened == 1)
        #expect(throws: NSFileProviderError.self, "nothing to open") { try ask(unknown, opens: false) }
        #expect(throws: NSFileProviderError.self, "another error") { try ask(NSFileProviderError(.serverUnreachable)) }
        #expect(asked == 1 && opened == 0)
    }

    /// macOS may leave the database of a folder locked when it loads the extension again: loading it once more is enough.
    @Test func aFolderThatMacOSKeepsLocked() throws {
        func failure(_ domain: String, _ code: Int) -> Error {
            CocoaError(.xpcConnectionReplyInvalid, userInfo: [NSUnderlyingErrorKey: NSError(domain: domain, code: code)])
        }
        let locked = failure("SqliteErrorDomain", 5)
        var asked = 0, loads = 0
        func ask(_ answers: Error?...) throws {
            (asked, loads) = (0, 0)
            try onceUnlocked(pauses: [0, 0, 0], load: { loads += 1 }) {
                asked += 1
                if let e = answers[asked - 1] { throw e }
            }
        }
        try ask(locked, nil)
        #expect(asked == 2 && loads == 0, "locked for a moment")
        try ask(locked, locked, nil)
        #expect(asked == 3 && loads == 1)
        #expect(throws: CocoaError.self) { try ask(locked, locked, locked, locked) }
        #expect(asked == 4 && loads == 2)
        #expect(throws: CocoaError.self, "another error") { try ask(failure("NSFileProviderInternalErrorDomain", 12)) }
        #expect(asked == 1 && loads == 0)
    }

    /// « Vider le cache » just after a folder is no longer kept on this Mac: macOS may not have heard of it, and refuses.
    @Test func aFileThatMacOSDoesNotFreeYet() {
        let kept = NSError(domain: NSFileProviderErrorDomain, code: NSFileProviderError.nonEvictable.rawValue)
        func free(_ answers: Error?...) -> (pauses: [TimeInterval], asked: Int, last: Error??) {
            let later = Later()
            var asked = 0, last: Error??
            evictOnceAllowed(after: later.add) { asked += 1; $0(answers[min(asked, answers.count) - 1]) } done: { last = .some($0) }
            while last == nil && asked < 20 { later.doLast() }
            return (later.seconds, asked, last)
        }
        let atOnce = free(nil), soon = free(kept, kept, nil), never = free(kept), open = free(POSIXError(.EBUSY))
        #expect(atOnce.asked == 1 && atOnce.last! == nil)
        #expect(soon.pauses == [1, 2] && soon.asked == 3 && soon.last! == nil)
        #expect(never.pauses == [1, 2, 4, 8, 16, 32] && (never.last! as? NSFileProviderError)?.code == .nonEvictable)
        #expect(open.asked == 1 && open.last! is POSIXError, "a file in use: with the next ones, later")
    }

    /// A second supervisor waits for the first one to leave, and the application can ask which one runs.
    @Test func oneSupervisorAtATime() throws {
        let s = try Setting(), group = s.account.group, alone = try #require(Alone(in: group))
        #expect(alone.holder == nil)
        // The lock does not tell apart two parts of one program: another one takes it.
        let first = Process(), input = Pipe()
        first.executableURL = URL(filePath: "/usr/bin/perl")
        first.arguments = ["-MFcntl=:DEFAULT,:flock,:seek", "-e", #"""
            open(my $f, "+<", $ARGV[0]) or die; my $l = pack("q q l s s", 0, 0, 0, F_WRLCK, SEEK_SET); fcntl($f, F_SETLK, $l) or die; <STDIN>
            """#, group.appending(path: "supervisor.lock").path]
        first.standardInput = input
        try first.run()
        #expect(eventually { alone.holder == first.processIdentifier })
        let done = DispatchSemaphore(value: 0)
        Thread.detachNewThread { if alone.wait() { done.signal() } }
        #expect(done.wait(timeout: .now() + 0.2) == .timedOut)
        try input.fileHandleForWriting.close()
        #expect(done.wait(timeout: .now() + 5) == .success)
        first.waitUntilExit()
        #expect(first.terminationStatus == 0)
    }

    /// 104 bytes with the final zero, whatever the account.
    @Test func theSocketPathIsShort() {
        let group = URL(filePath: "/Users/\(String(repeating: "u", count: 28))/Library/Group Containers/KUT463DS29.app.twake.desktop.ng")
        let long = AccountFolder(group: group, id: String(repeating: "a", count: 200) + ".example.org_18080")
        #expect(long.socket.path.utf8.count < 104)
        // The application computes the same: app/tests/unit/macos.test.ts.
        #expect(AccountFolder(group: URL(filePath: "/g"), id: "alice.example.org").socket.path == "/g/s/cf290f3a")
    }

    /// The names of the user's files stay out of the system log, that any program run by an administrator can read.
    @Test func anErrorIsToldWithoutItsText() {
        #expect(brief(Refusal(code: Refusal.excluded, message: "secret.odt: stays on this Mac")) == "refused, -32020")
        let missing = CocoaError(.fileNoSuchFile, userInfo: [NSFilePathErrorKey: "/x/secret.odt", NSUnderlyingErrorKey: POSIXError(.ENOENT)])
        #expect(brief(missing) == "NSCocoaErrorDomain 4, from NSPOSIXErrorDomain 2")
    }
}
