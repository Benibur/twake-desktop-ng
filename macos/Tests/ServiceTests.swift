// The dialogue with the service: its answers, its restarts, its absence.
import Foundation
import Synchronization
import Testing
@testable import TwakeDrive

private struct Text: Codable, Equatable { var text: String }

@Suite(.serialized) struct ServiceTests {
    @Test func aCallAndItsAnswer() throws {
        let fake = try FakeService { .result(#"{"text":"\#($0.params["text"]!) world"}"#) }
        let answer: Text = try Service(path: fake.path).call("say", Text(text: "hello"))
        #expect(answer.text == "hello world")
        #expect(fake.asked.map(\.method) == ["say"])
    }

    @Test func aRefusalHasItsCode() throws {
        let fake = try FakeService { _ in .refusal(Refusal.excluded) }
        let service = Service(path: fake.path)
        for _ in 1...2 { // the connection stays good after a refusal
            #expect { let _: Nothing = try service.call("no", Nothing()) } throws: { ($0 as? Refusal)?.code == Refusal.excluded }
        }
        #expect(fake.connections == 1)
    }

    @Test func eventsComeBeforeTheAnswer() throws {
        let fake = try FakeService { _ in .result("{}", after: [#"{"done":1,"total":9}"#, #"{"anchor":"a.1","limits":[5,0,0],"online":true}"#]) }
        var heard: [Event] = []
        let _: Nothing = try Service(path: fake.path).call("fetch", Nothing()) { heard.append($0) }
        #expect(heard == [Event(done: 1, total: 9), Event(anchor: "a.1", limits: [5, 0, 0], online: true)])
    }

    @Test func aLongAnswerComesInSeveralParts() throws {
        let long = String(repeating: "é", count: 1 << 20)
        let fake = try FakeService { _ in .result(#"{"text":"\#(long)"}"#) }
        let answer: Text = try Service(path: fake.path).call("say", Nothing())
        #expect(answer.text == long)
    }

    @Test func callsFollowOneAnotherOnTheSameConnection() throws {
        let fake = try FakeService { _ in .result("{}") }
        let service = Service(path: fake.path)
        for _ in 1...3 { let _: Nothing = try service.call("a", Nothing()) }
        #expect(fake.connections == 1)
    }

    @Test func callsMadeTogetherDoNotWaitForOneAnother() throws {
        let both = DispatchSemaphore(value: 0), fakeSeesBoth = DispatchGroup()
        fakeSeesBoth.enter(); fakeSeesBoth.enter()
        let fake = try FakeService { _ in
            fakeSeesBoth.leave()
            return fakeSeesBoth.wait(timeout: .now() + 5) == .success ? .result("{}") : .hangUp
        }
        let service = Service(path: fake.path)
        for _ in 1...2 {
            Thread { let r: Nothing? = try? service.call("a", Nothing()); if r != nil { both.signal() } }.start()
        }
        #expect(both.wait(timeout: .now() + 6) == .success && both.wait(timeout: .now() + 6) == .success)
        #expect(fake.connections == 2)
    }

    @Test func theServiceRestartedBetweenTwoCalls() throws {
        let path = FakeService.newPath(), service = Service(path: path)
        defer { unlink(path) }
        let first = try FakeService(path) { _ in .result("{}") }
        let _: Nothing = try service.call("a", Nothing())
        first.stop()
        let second = try FakeService(path) { _ in .result("{}") }
        let _: Nothing = try service.call("b", Nothing())
        #expect(second.asked.map(\.method) == ["b"])
    }

    @Test func theServiceStopsWhileItAnswers() throws {
        let fake = try FakeService { _ in .hangUp }
        #expect(throws: ServiceGone.self) { let _: Nothing = try Service(path: fake.path).call("a", Nothing()) }
        #expect(fake.asked.count == 1) // macOS asks again, not us
    }

    @Test func aServiceThatIsStartingIsWaitedFor() throws {
        let path = FakeService.newPath()
        defer { unlink(path) }
        var fake: FakeService?
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.4) { fake = try? FakeService(path) { _ in .result("{}") } }
        let _: Nothing = try Service(path: path, patience: 5).call("a", Nothing())
        #expect(fake?.asked.count == 1)
    }

    @Test func aServiceThatIsNotThereIsNotWaitedForLong() {
        let start = Date()
        #expect(throws: ServiceGone.self) { let _: Nothing = try Service(path: FakeService.newPath(), patience: 0.3).call("a", Nothing()) }
        #expect(Date().timeIntervalSince(start) < 1)
    }

    /// A descriptor closed twice may be, the second time, the one another thread was just given: the input of a service, that stops.
    @Test func aFailedConnectionClosesNothingOfTheOthers() {
        let path = FakeService.newPath(), closedByAnother = Atomic(0), calling = Atomic(true)
        DispatchQueue.concurrentPerform(iterations: 4) { n in
            if n == 0 { // nobody listens there
                for _ in 1...3000 { let _: Nothing? = try? Service(path: path, patience: 0).call("a", Nothing()) }
                calling.store(false, ordering: .relaxed)
            }
            while calling.load(ordering: .relaxed) {
                let mine = (1...8).map { _ in dup(STDERR_FILENO) }
                closedByAnother.add(mine.count { close($0) != 0 }, ordering: .relaxed)
            }
        }
        #expect(closedByAnother.load(ordering: .relaxed) == 0)
    }

    @Test func aPathTooLongIsSaid() {
        let path = "/tmp/" + String(repeating: "x", count: 120)
        #expect { let _: Nothing = try Service(path: path, patience: 0).call("a", Nothing()) } throws: { ($0 as? ServiceGone)?.reason.contains("too long") == true }
    }

    @Test func aCancelledCallEndsAtOnce() throws {
        let fake = try FakeService { $0.method == "long" ? .silence : .result("{}") }
        let service = Service(path: fake.path), progress = Progress(totalUnitCount: 1)
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) { progress.cancel() }
        let start = Date()
        #expect { let _: Nothing = try service.call("long", Nothing(), progress: progress) } throws: { ($0 as? CocoaError)?.code == .userCancelled }
        #expect(Date().timeIntervalSince(start) < 2)
        #expect(eventually { fake.held == 0 }) // the service knows: nobody waits for the answer any more
        let _: Nothing = try service.call("short", Nothing())
    }

    @Test func aCallCancelledBeforehandAsksNothing() throws {
        let fake = try FakeService { _ in .result("{}") }
        let progress = Progress(totalUnitCount: 1)
        progress.cancel()
        #expect { let _: Nothing = try Service(path: fake.path).call("a", Nothing(), progress: progress) } throws: { ($0 as? CocoaError)?.code == .userCancelled }
        #expect(fake.asked.isEmpty)
    }

    @Test func cancellingAFinishedCallLeavesTheNextOnesAlone() throws {
        let fake = try FakeService { _ in .result("{}") }
        let service = Service(path: fake.path), progress = Progress(totalUnitCount: 1)
        let _: Nothing = try service.call("a", Nothing(), progress: progress)
        progress.cancel()
        let _: Nothing = try service.call("b", Nothing())
        #expect(fake.connections == 1)
    }
}
