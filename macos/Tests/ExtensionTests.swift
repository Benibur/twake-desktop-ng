// The extension as macOS calls it, with a service played by the tests.
import FileProvider
import Foundation
import Testing
@testable import TwakeDrive

/// The folders of an extension, and the service it talks to.
private final class Setting {
    let exchange: URL, taken: URL, fake: FakeService, ext: TwakeExtension
    private let root = FileManager.default.temporaryDirectory.appending(path: "tw-ext-\(UUID().uuidString)")

    init(patience: TimeInterval = 1, _ reply: @escaping (Asked) -> Reply) throws {
        (exchange, taken) = (root.appending(path: "exchange"), root.appending(path: "taken"))
        for d in [exchange, taken] { try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true) }
        fake = try FakeService(reply: reply)
        let to = taken
        ext = TwakeExtension(service: Service(path: fake.path, patience: patience), exchange: exchange) { to }
    }

    deinit { try? FileManager.default.removeItem(at: root) }

    func file(_ text: String) throws -> URL {
        let url = root.appending(path: "given-\(UUID().uuidString)")
        try text.write(to: url, atomically: true, encoding: .utf8)
        return url
    }

    var left: [String] { (try? FileManager.default.contentsOfDirectory(atPath: exchange.path)) ?? ["?"] }
}

/// What a completion handler was given.
private func given<T>(_ call: (@escaping (T) -> Void) -> Void) -> T? {
    let done = DispatchSemaphore(value: 0)
    var value: T?
    call { value = $0; done.signal() }
    return done.wait(timeout: .now() + 10) == .success ? value : nil
}

private final class Observer: NSObject, NSFileProviderEnumerationObserver, NSFileProviderChangeObserver {
    var items: [NSFileProviderItem] = [], deleted: [NSFileProviderItemIdentifier] = []
    var next: NSFileProviderPage?, anchor: String?, more = false, error: Error?
    private let done = DispatchSemaphore(value: 0)

    func didEnumerate(_ updated: [NSFileProviderItem]) { items += updated }
    func didUpdate(_ updated: [NSFileProviderItem]) { items += updated }
    func didDeleteItems(withIdentifiers ids: [NSFileProviderItemIdentifier]) { deleted += ids }
    func finishEnumerating(upTo page: NSFileProviderPage?) { next = page; done.signal() }
    func finishEnumeratingChanges(upTo a: NSFileProviderSyncAnchor, moreComing: Bool) {
        (anchor, more) = (String(decoding: a.rawValue, as: UTF8.self), moreComing)
        done.signal()
    }
    func finishEnumeratingWithError(_ e: Error) { error = e; done.signal() }

    func after(_ call: (Observer) -> Void) -> Observer? {
        call(self)
        return done.wait(timeout: .now() + 10) == .success ? self : nil
    }
}

private typealias Done = (item: NSFileProviderItem?, fetch: Bool, error: Error?)
private let request = NSFileProviderRequest(), version = NSFileProviderItemVersion(contentVersion: Data("md5".utf8), metadataVersion: Data("1".utf8))
private func code(_ e: Error?) -> NSFileProviderError.Code? { (e as? NSFileProviderError)?.code }

@Suite(.serialized) struct ExtensionTests {
    @Test func theItemsMacOSAsksFor() throws {
        let s = try Setting { $0.params["id"] as? Int == 9 ? .refusal(Refusal.noSuchItem) : .result(#"{"item":\#(answer())}"#) }
        func ask(_ id: NSFileProviderItemIdentifier) -> (NSFileProviderItem?, Error?)? { given { done in _ = s.ext.item(for: id, request: request) { done(($0, $1)) } } }
        #expect(ask(NSFileProviderItemIdentifier("42"))?.0?.filename == "Note.odt")
        #expect(code(ask(NSFileProviderItemIdentifier("9"))?.1) == .noSuchItem)
        #expect(ask(.rootContainer)?.1 == nil && s.fake.asked.last?.params["id"] as? Int == 1)
        let n = s.fake.asked.count
        #expect(ask(.trashContainer)?.0?.itemIdentifier == .trashContainer && s.fake.asked.count == n)
    }

    @Test func aContentIsGivenToMacOS() throws {
        var path = ""
        let s = try Setting { _ in .result(#"{"item":\#(answer()),"path":"\#(path)"}"#, after: [#"{"done":3,"total":6}"#]) }
        path = s.exchange.appending(path: "out-1").path
        try "bonjour".write(toFile: path, atomically: true, encoding: .utf8)
        var progress: Progress?
        let got: (URL?, NSFileProviderItem?, Error?)? = given { done in
            progress = s.ext.fetchContents(for: NSFileProviderItemIdentifier("42"), version: nil, request: request) { done(($0, $1, $2)) }
        }
        let url = try #require(got?.0)
        #expect(try String(contentsOf: url, encoding: .utf8) == "bonjour")
        #expect(url.deletingLastPathComponent().lastPathComponent == "taken" && s.left.isEmpty)
        #expect(got?.1?.itemIdentifier.rawValue == "42" && progress?.totalUnitCount == 6 && progress?.completedUnitCount == 3)
    }

    /// The extension or macOS stopped before macOS deleted the content it was given.
    @Test func aContentLeftBehindIsDeleted() throws {
        let s = try Setting { _ in .silence }
        func left() throws -> [String] { try FileManager.default.contentsOfDirectory(atPath: s.taken.path) }
        for name in [UUID().uuidString, "not ours"] { try "bonjour".write(to: s.taken.appending(path: name), atomically: false, encoding: .utf8) }
        s.ext.tidy()
        #expect(try left().count == 2, "macOS may still be taking it")
        s.ext.tidy(older: 0)
        #expect(try left() == ["not ours"])
    }

    @Test func aDownloadGivenUp() throws {
        let s = try Setting { _ in .silence }
        let start = Date()
        let got: (URL?, Error?)? = given { done in
            let p = s.ext.fetchContents(for: NSFileProviderItemIdentifier("42"), version: nil, request: request) { url, _, e in done((url, e)) }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) { p.cancel() }
        }
        #expect((got?.1 as? CocoaError)?.code == .userCancelled && Date().timeIntervalSince(start) < 2)
    }

    @Test func aNewFileIsHandedOver() throws {
        var read: String?
        let s = try Setting { asked in
            read = (asked.params["path"] as? String).flatMap { try? String(contentsOfFile: $0, encoding: .utf8) }
            return .result(#"{"item":\#(answer(["uploaded": false])),"fetch":false}"#)
        }
        let url = try s.file("de l'utilisateur"), new = Given("tmp-1")
        new.changed = [.contents, .contentModificationDate, .lastUsedDate, .fileSystemFlags]
        let got: Done? = given { done in
            _ = s.ext.createItem(basedOn: new, fields: .contents, contents: url, options: [], request: request) { done(($0, $2, $3)) }
        }
        #expect(got?.item?.itemIdentifier.rawValue == "42" && got?.fetch == false && read == "de l'utilisateur")
        #expect(try String(contentsOf: url, encoding: .utf8) == "de l'utilisateur") // the file of macOS is left alone
        #expect(s.left.isEmpty) // nothing stays behind when the service did not take the copy
    }

    /// Nil without an error tells macOS to delete the file of the user.
    @Test func aFileIsNeverDeletedForLackOfAnAnswer() throws {
        let s = try Setting { _ in .result(#"{"item":null,"fetch":false}"#) }
        func create(_ options: NSFileProviderCreateItemOptions) -> Done? {
            let new = Given("tmp-1")
            new.changed = [.contentModificationDate, .lastUsedDate, .fileSystemFlags]
            return given { done in _ = s.ext.createItem(basedOn: new, fields: [], contents: nil, options: options, request: request) { done(($0, $2, $3)) } }
        }
        #expect(create([])?.error != nil)
        #expect(create(.mayAlreadyExist).map { $0.item == nil && $0.error == nil } == true) // asked by macOS, which has the content
    }

    @Test func withoutTheServiceNothingIsLost() throws {
        let s = try Setting(patience: 0.2) { _ in .hangUp }
        s.fake.stop()
        let url = try s.file("en cours")
        let got: Done? = given { done in
            _ = s.ext.modifyItem(Given("42"), baseVersion: version, changedFields: .contents, contents: url, options: [], request: request) { done(($0, $2, $3)) }
        }
        #expect(code(got?.error) == .serverUnreachable) // macOS keeps the change, and tries again
        #expect(s.left.isEmpty && FileManager.default.fileExists(atPath: url.path))
    }

    @Test func beforeTheFirstStartOfTheService() throws {
        let s = try Setting { _ in .result("{}") }
        try FileManager.default.removeItem(at: s.exchange)
        let url = try s.file("x")
        let got: Done? = given { done in
            _ = s.ext.modifyItem(Given("42"), baseVersion: version, changedFields: .contents, contents: url, options: [], request: request) { done(($0, $2, $3)) }
        }
        #expect(code(got?.error) == .serverUnreachable && s.fake.asked.isEmpty)
    }

    @Test func aChangeAsksForAnotherReading() throws {
        let s = try Setting { _ in .result(#"{"item":\#(answer(["name": "Autre.odt"])),"fetch":true}"#) }
        let got: Done? = given { done in
            _ = s.ext.modifyItem(Given("42"), baseVersion: version, changedFields: .filename, contents: nil, options: [], request: request) { done(($0, $2, $3)) }
        }
        #expect(got?.item?.filename == "Autre.odt" && got?.fetch == true)
        #expect(s.fake.asked.first?.method == "fp.modify" && s.fake.asked.first?.params["fields"] as? [String] == ["name"])
    }

    @Test func aDeletion() throws {
        let s = try Setting { asked in
            switch asked.params["id"] as? Int {
            case 1: .refusal(Refusal.notEmpty)
            case 2: asked.method == "fp.item" ? .result(#"{"item":\#(answer(["id": 2, "name": "gardé"]))}"#) : .refusal(Refusal.deletionRejected)
            default: .result("{}")
            }
        }
        func delete(_ id: NSFileProviderItemIdentifier, _ options: NSFileProviderDeleteItemOptions = []) throws -> Error? {
            let answer: Error?? = given { done in _ = s.ext.deleteItem(identifier: id, baseVersion: version, options: options, request: request) { done($0) } }
            return try #require(answer)
        }
        #expect(try delete(NSFileProviderItemIdentifier("42"), .recursive) == nil && s.fake.asked.last?.params["recursive"] as? Bool == true)
        #expect(s.fake.asked.last?.params["base"] as? String == "md5" && s.fake.asked.last?.params["meta"] as? String == "1") // what macOS had
        #expect(try code(delete(.rootContainer)) == .directoryNotEmpty && s.fake.asked.last?.params["recursive"] as? Bool == false)
        // Refused: macOS puts the item it is given back.
        let refused = try delete(NSFileProviderItemIdentifier("2"))
        #expect(code(refused) == .deletionRejected && ((refused as NSError?)?.userInfo[NSFileProviderErrorItemKey] as? NSFileProviderItem)?.filename == "gardé")
        #expect(try code(delete(.trashContainer)) == .cannotSynchronize)
    }

    @Test func anActionOfTheMenu() throws {
        let s = try Setting { $0.params["id"] as? Int == 5 ? .refusal(Refusal.keptByFolder) : .result(#"{"pinned":true}"#) }
        func act(_ ids: String...) throws -> Error? {
            let items = ids.map { NSFileProviderItemIdentifier($0) }, free = NSFileProviderExtensionActionIdentifier("free")
            let answer: Error?? = given { done in _ = s.ext.performAction(identifier: free, onItemsWithIdentifiers: items) { done($0) } }
            return try #require(answer)
        }
        #expect(try act("42", "43") == nil)
        #expect(s.fake.asked.map(\.method) == ["fp.act", "fp.act"] && s.fake.asked.map { $0.params["action"] as? String } == ["free", "free"])
        #expect(s.fake.asked.map { $0.params["id"] as? Int } == [42, 43])
        #expect(try act("5", "6")?.localizedDescription.contains("toujours conservé") == true) // said by the Finder
        #expect(s.fake.asked.last?.params["id"] as? Int == 6) // the others are done all the same
    }

    @Test func aFolderPageByPage() throws {
        let s = try Setting { $0.params["after"] as? Int == 0 ? .result(#"{"items":[\#(answer())],"next":42}"#) : .result(#"{"items":[\#(answer(["id": 43]))],"next":null}"#) }
        var page: NSFileProviderPage? = NSFileProviderPage(NSFileProviderPage.initialPageSortedByName as Data), ids: [String] = []
        while let p = page { // each page on another enumerator, as macOS does
            let seen = try #require(Observer().after { try? s.ext.enumerator(for: .trashContainer, request: request).enumerateItems(for: $0, startingAt: p) })
            ids += seen.items.map(\.itemIdentifier.rawValue)
            page = seen.next
        }
        #expect(ids == ["42", "43"] && s.fake.asked.map { $0.params["id"] as? String } == ["trash", "trash"])
    }

    @Test func theChanges() throws {
        let s = try Setting { asked in
            asked.method == "fp.anchor" ? .result(#"{"anchor":"g.1"}"#)
                : asked.params["anchor"] as? String == "g.1" ? .result(#"{"items":[\#(answer())],"deleted":[5],"anchor":"g.2","more":true}"#) : .refusal(Refusal.anchorExpired)
        }
        let set = try s.ext.enumerator(for: .workingSet, request: request)
        let now: NSFileProviderSyncAnchor?? = given { done in set.currentSyncAnchor?(completionHandler: { done($0) }) }
        let anchor = try #require(now ?? nil)
        let seen = try #require(Observer().after { set.enumerateChanges?(for: $0, from: anchor) })
        #expect(seen.items.map(\.filename) == ["Note.odt"] && seen.deleted.map(\.rawValue) == ["5"] && seen.anchor == "g.2" && seen.more)
        let old = Observer().after { set.enumerateChanges?(for: $0, from: NSFileProviderSyncAnchor(Data("old.9".utf8))) }
        #expect(code(old?.error) == .syncAnchorExpired) // macOS lists everything again
    }
}
