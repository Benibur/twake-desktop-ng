// Items of the service → items of macOS, and what macOS says of an item → what is asked to the service.
import FileProvider
import Foundation
import Testing
import UniformTypeIdentifiers
@testable import TwakeDrive

/// An item as the service gives it, `changes` apart.
func answer(_ changes: [String: Any] = [:]) -> String {
    var item: [String: Any] = [
        "id": 42, "parent": 7, "name": "Note.odt", "dir": false, "size": 12, "mtime": 1_798_139_449.0, "exec": false, "content": "md5", "meta": "3",
        "uploaded": true, "uploading": false, "read_only": false, "known": true, "fixed": false, "kept": false, "pinned": false,
        "used": NSNull(), "extra": NSNull(), "state": NSNull(),
    ]
    item.merge(changes) { $1 }
    return String(decoding: try! JSONSerialization.data(withJSONObject: item, options: .sortedKeys), as: UTF8.self)
}

private func item(_ changes: [String: Any] = [:]) throws -> Item {
    Item(try JSONDecoder().decode(FileItem.self, from: Data(answer(changes).utf8)))
}

/// An item as macOS gives it with a change: only what changed has a value. Reading anything else is a mistake.
final class Given: NSObject, NSFileProviderItem {
    let itemIdentifier: NSFileProviderItemIdentifier
    let parentItemIdentifier: NSFileProviderItemIdentifier
    let filename: String
    var contentType = UTType.data
    var changed: NSFileProviderItemFields = []
    var date: Date?, flags: NSFileProviderFileSystemFlags = [], tags: Data?, xattrs: [String: Data] = [:]
    var finder = NSFileProviderTypeAndCreator(type: 0, creator: 0), target: String?
    private(set) var misread: [String] = []

    init(_ id: String, in parent: NSFileProviderItemIdentifier = .rootContainer, name: String = "Note.odt") {
        (itemIdentifier, parentItemIdentifier, filename) = (NSFileProviderItemIdentifier(id), parent, name)
    }

    private func field<T>(_ f: NSFileProviderItemFields, _ value: T, _ name: String = #function) -> T? {
        if changed.contains(f) { return value }
        misread.append(name)
        return nil
    }

    var contentModificationDate: Date? { field(.contentModificationDate, date) ?? nil }
    var creationDate: Date? { field(.creationDate, date) ?? nil }
    var lastUsedDate: Date? { field(.lastUsedDate, date) ?? nil }
    var tagData: Data? { field(.tagData, tags) ?? nil }
    var extendedAttributes: [String: Data] { field(.extendedAttributes, xattrs) ?? [:] }
    var fileSystemFlags: NSFileProviderFileSystemFlags { field(.fileSystemFlags, flags) ?? [] }
    var typeAndCreator: NSFileProviderTypeAndCreator { field(.typeAndCreator, finder) ?? finder }
    var symlinkTargetPath: String? { target }
}

private func json(_ v: some Encodable) throws -> NSDictionary {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(v)) as! NSDictionary
}

@Suite struct ItemTests {
    @Test func aFile() throws {
        let i = try item()
        #expect(i.itemIdentifier.rawValue == "42" && i.parentItemIdentifier.rawValue == "7" && i.filename == "Note.odt")
        #expect(i.contentType.identifier == "org.oasis-open.opendocument.text" && i.documentSize == 12)
        #expect(i.itemVersion.contentVersion == Data("md5".utf8) && i.itemVersion.metadataVersion == Data("3".utf8))
        #expect(i.contentModificationDate == Date(timeIntervalSince1970: 1_798_139_449) && i.creationDate == i.contentModificationDate && i.lastUsedDate == nil)
        #expect(i.fileSystemFlags == [.userReadable, .userWritable] && i.contentPolicy == .inherited && i.isUploaded && !i.isUploading)
    }

    @Test func theRootAndTheTrash() throws {
        let root = try item(["id": 1, "parent": 1, "name": "", "dir": true])
        #expect(root.itemIdentifier == .rootContainer && root.parentItemIdentifier == .rootContainer && !root.filename.isEmpty)
        #expect(root.contentPolicy == .downloadLazily) // nothing comes to the Mac before it is opened
        #expect(try item(["parent": 1]).parentItemIdentifier == .rootContainer && item(["parent": "trash"]).parentItemIdentifier == .trashContainer)
        #expect(TrashItem().itemIdentifier == .trashContainer && !TrashItem().filename.isEmpty)
        #expect(throws: DecodingError.self) { try item(["parent": "elsewhere"]) }
    }

    @Test(arguments: [("Plan", UTType.folder), ("v1.2", .folder), ("site.html", .folder)]) func aFolderWhateverItsName(_ name: String, _ type: UTType) throws {
        #expect(try item(["name": name, "dir": true]).contentType == type)
    }

    @Test func aDocumentMadeOfAFolder() throws {
        #expect(try item(["name": "Livre.rtfd", "dir": true]).contentType.conforms(to: .package))
        #expect(try item(["name": "sans extension"]).contentType == .data && item(["name": "x.zzzz"]).contentType.conforms(to: .data))
    }

    @Test func whatCanBeDone() throws {
        let all: NSFileProviderItemCapabilities = [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsTrashing, .allowsDeleting]
        #expect(try item().capabilities == all)
        #expect(try item(["read_only": true]).capabilities == .allowsReading && !item(["read_only": true]).fileSystemFlags.contains(.userWritable))
        #expect(try item(["dir": true, "fixed": true]).capabilities == [.allowsReading, .allowsAddingSubItems]) // top of a shared drive
        #expect(try item(["dir": true, "read_only": true]).capabilities == .allowsReading)
    }

    @Test func whatOnlyThisMacKnows() throws {
        let extra: [String: Any] = ["tags": "dGFn", "xattrs": ["a": "eA=="], "created": 5.5, "hidden": true, "hideExtension": true, "type": 1, "creator": 2]
        let i = try item(["extra": extra, "used": 9, "exec": true, "uploaded": false, "uploading": true, "pinned": true])
        #expect(i.tagData == Data("tag".utf8) && i.extendedAttributes == ["a": Data("x".utf8)] && i.creationDate == Date(timeIntervalSince1970: 5.5))
        #expect(i.fileSystemFlags == [.userReadable, .userWritable, .userExecutable, .hidden, .pathExtensionHidden])
        #expect(i.typeAndCreator.type == 1 && i.typeAndCreator.creator == 2 && i.lastUsedDate == Date(timeIntervalSince1970: 9))
        #expect(!i.isUploaded && i.isUploading && i.contentPolicy == .downloadEagerlyAndKeepDownloaded)
    }

    /// Entries of the menu of the Finder, by the names their rules read (macos/build.sh).
    static let menus: [([String: Any], [String])] = [
        ([:], ["keep", "open", "share"]), (["kept": true, "pinned": true], ["free", "open", "share"]),
        (["state": "conflict", "pinned": true], ["keep", "open", "share", "solve"]), // both files stay on this Mac: the user did not ask for it
        (["known": false, "state": "pending"], ["keep"]), (["dir": true, "fixed": true], ["keep", "open", "share"]),
        (["id": 1, "parent": 1, "name": "", "dir": true, "fixed": true], ["open"]), (["parent": "trash"], []),
    ]

    @Test(arguments: menus.indices) func theMenuOfTheFinder(_ n: Int) throws {
        let (given, entries) = Self.menus[n]
        let told = try item(given).userInfo as? [String: Bool] ?? [:]
        #expect(told.filter(\.value).keys.sorted() == entries)
    }

    @Test func theBadges() throws {
        func badges(_ changes: [String: Any]) throws -> [String]? { try item(changes).decorations?.map { $0.rawValue.components(separatedBy: ".").last ?? "" } }
        #expect(try badges([:]) == [] && badges(["pinned": true]) == [])
        #expect(try badges(["kept": true]) == ["kept"] && badges(["state": "conflict", "kept": true]) == ["conflict", "kept"])
        #expect(try badges(["state": "pending"]) == ["pending"])
    }

    @Test func onlyTheChangedFieldsAreReadAndSent() throws {
        let tagged = Given("42", in: NSFileProviderItemIdentifier("7"))
        (tagged.changed, tagged.tags) = (.tagData, Data("rouge".utf8))
        let sent = try json(Modify(tagged, .tagData, base: Data("md5".utf8), path: nil))
        #expect(sent == ["id": 42, "fields": [String](), "parent": 7, "name": "Note.odt", "base": "md5", "extra": ["tags": "cm91Z2U="]] as NSDictionary)
        #expect(tagged.misread.isEmpty)
    }

    @Test func aChangeOfEverything() throws {
        let g = Given("42", in: .trashContainer)
        g.changed = ExtraChange.fields.union([.contents, .filename, .parentItemIdentifier, .contentModificationDate, .lastUsedDate])
        (g.date, g.flags, g.xattrs) = (Date(timeIntervalSince1970: 3), [.userReadable, .userExecutable, .hidden], ["a": Data("x".utf8)])
        let sent = try json(Modify(g, g.changed, base: NSFileProviderItemVersion.beforeFirstSyncComponent, path: "/x"))
        #expect(sent == [
            "id": 42, "fields": ["name", "parent", "content", "exec"], "parent": "trash", "name": "Note.odt", "path": "/x", "base": "", "mtime": 3, "used": 3, "exec": true,
            // Null: no longer there.
            "extra": ["tags": NSNull(), "xattrs": ["a": "eA=="], "created": 3, "hidden": true, "hideExtension": NSNull(), "type": NSNull(), "creator": NSNull()] as [String: Any],
        ] as NSDictionary)
    }

    @Test func aCreation() throws {
        let g = Given("__fp/fs/docID(9)", name: "script.sh")
        g.changed = [.contents, .filename, .parentItemIdentifier, .contentModificationDate, .lastUsedDate, .fileSystemFlags]
        (g.date, g.flags) = (Date(timeIntervalSince1970: 3), [.userReadable, .userExecutable])
        let sent = try json(Create(g, .fileSystemFlags, path: "/x"))
        #expect(sent == ["template": "__fp/fs/docID(9)", "parent": 1, "name": "script.sh", "dir": false, "path": "/x", "mtime": 3, "used": 3,
                         "exec": true, "extra": ["hidden": NSNull(), "hideExtension": NSNull()]] as NSDictionary)
        g.contentType = .folder
        let folder = try json(Create(g, [], path: nil))
        #expect(folder["dir"] as? Bool == true && folder["exec"] as? Bool == false) // every folder can be entered
        (g.contentType, g.target) = (.symbolicLink, "ailleurs")
        #expect(try json(Create(g, [], path: nil))["link"] as? String == "ailleurs")
        g.target = nil
        #expect(try json(Create(g, [], path: nil))["link"] as? String == "") // still a link
    }

    @Test func anItemThatIsNotOurs() {
        for id in ["", "12a", "-3"] { #expect { try Place(NSFileProviderItemIdentifier(id)) } throws: { ($0 as? Refusal)?.code == Refusal.noSuchItem } }
    }
}

@Suite struct ErrorTests {
    static let codes: [(Int, String, Int)] = [
        (Refusal.noSuchItem, NSFileProviderErrorDomain, NSFileProviderError.noSuchItem.rawValue), (Refusal.noSuchFolder, NSFileProviderErrorDomain, NSFileProviderError.noSuchItem.rawValue),
        (Refusal.unreachable, NSFileProviderErrorDomain, NSFileProviderError.serverUnreachable.rawValue), (Refusal.excluded, NSFileProviderErrorDomain, NSFileProviderError.excludedFromSync.rawValue),
        (Refusal.notEmpty, NSFileProviderErrorDomain, NSFileProviderError.directoryNotEmpty.rawValue), (Refusal.anchorExpired, NSFileProviderErrorDomain, NSFileProviderError.syncAnchorExpired.rawValue),
        (Refusal.notAuthenticated, NSFileProviderErrorDomain, NSFileProviderError.notAuthenticated.rawValue), (Refusal.cannotSynchronize, NSFileProviderErrorDomain, NSFileProviderError.cannotSynchronize.rawValue),
        (Refusal.cancelled, NSCocoaErrorDomain, NSUserCancelledError), (Refusal.diskFull, NSCocoaErrorDomain, NSFileWriteOutOfSpaceError), (-32603, NSCocoaErrorDomain, NSXPCConnectionReplyInvalid),
    ]

    @Test(arguments: codes) func eachRefusal(_ code: Int, _ domain: String, _ expected: Int) {
        let e = systemError(Refusal(code: code, message: "no"), on: NSFileProviderItemIdentifier("42")) as NSError
        #expect(e.domain == domain && e.code == expected)
    }

    /// Without the parent's identifier, macOS would remove the item from the disk instead of making its folder again.
    @Test func theFolderIsGone() {
        let e = systemError(Refusal(code: Refusal.noSuchFolder, message: "no"), on: NSFileProviderItemIdentifier("42"), in: NSFileProviderItemIdentifier("7")) as NSError
        #expect(e.userInfo[NSFileProviderErrorNonExistentItemIdentifierKey] as? NSFileProviderItemIdentifier == NSFileProviderItemIdentifier("7"))
    }

    /// macOS only understands two domains.
    @Test func anyOtherError() {
        for e in [POSIXError(.EIO), DecodingError.valueNotFound(Int.self, .init(codingPath: [], debugDescription: "x"))] as [Error] {
            let given = systemError(e, on: .rootContainer) as NSError
            #expect([NSCocoaErrorDomain, NSFileProviderErrorDomain].contains(given.domain))
        }
        #expect((systemError(ServiceGone(reason: "x"), on: .rootContainer) as? NSFileProviderError)?.code == .serverUnreachable)
        #expect((systemError(CocoaError(.userCancelled), on: .rootContainer) as? CocoaError)?.code == .userCancelled)
    }
}
