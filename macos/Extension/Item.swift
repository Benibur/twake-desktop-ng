// The items of the service (core/crates/twake-vfs-macos/src/item.rs) as macOS wants them, and the other way round.
import FileProvider
import Foundation
import UniformTypeIdentifiers

/// Where an item is: in a folder, or at the top of the trash.
enum Place: Codable, Equatable {
    case folder(UInt64)
    case trash

    static let root = Place.folder(1)

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let id = try? c.decode(UInt64.self) {
            self = .folder(id)
        } else if try c.decode(String.self) == "trash" {
            self = .trash
        } else {
            throw DecodingError.dataCorruptedError(in: c, debugDescription: "neither a folder nor the trash")
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .folder(let id): try c.encode(id)
        case .trash: try c.encode("trash")
        }
    }

    init(_ identifier: NSFileProviderItemIdentifier) throws {
        switch identifier {
        case .rootContainer: self = .root
        case .trashContainer: self = .trash
        default:
            guard let id = UInt64(identifier.rawValue) else { throw Refusal(code: Refusal.noSuchItem, message: "not an item number") }
            self = .folder(id)
        }
    }

    var identifier: NSFileProviderItemIdentifier {
        switch self {
        case .root: .rootContainer
        case .trash: .trashContainer
        case .folder(let id): NSFileProviderItemIdentifier(String(id))
        }
    }
}

/// What only this Mac knows about an item. The service keeps it and gives it back as it came.
struct Extra: Decodable, Equatable {
    var tags: Data?
    var xattrs: [String: Data]?
    var created: Double?
    var hidden: Bool?
    var hideExtension: Bool?
    var type: UInt32?
    var creator: UInt32?

    enum CodingKeys: CodingKey { case tags, xattrs, created, hidden, hideExtension, type, creator }
}

/// What changed in it. macOS fills in the changed fields of an item only: the others must not be read, nor sent.
struct ExtraChange: Encodable {
    static let fields: NSFileProviderItemFields = [.tagData, .extendedAttributes, .creationDate, .fileSystemFlags, .typeAndCreator]
    let item: NSFileProviderItem
    let changed: NSFileProviderItemFields

    /// A null removes what was there.
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Extra.CodingKeys.self)
        if changed.contains(.tagData) { try c.encode(item.tagData ?? nil, forKey: .tags) }
        if changed.contains(.extendedAttributes) { try c.encode(item.extendedAttributes, forKey: .xattrs) }
        if changed.contains(.creationDate) { try c.encode((item.creationDate ?? nil)?.timeIntervalSince1970, forKey: .created) }
        if changed.contains(.fileSystemFlags) {
            let flags = item.fileSystemFlags ?? []
            try c.encode(flags.contains(.hidden) ? true : nil, forKey: .hidden)
            try c.encode(flags.contains(.pathExtensionHidden) ? true : nil, forKey: .hideExtension)
        }
        if changed.contains(.typeAndCreator) {
            let t = item.typeAndCreator.flatMap { $0.type == 0 && $0.creator == 0 ? nil : $0 }
            try c.encode(t?.type, forKey: .type)
            try c.encode(t?.creator, forKey: .creator)
        }
    }
}

struct FileItem: Decodable, Equatable {
    let id: UInt64
    let parent: Place
    let name: String
    let dir: Bool
    let size: Int64
    let mtime: Double
    let exec: Bool
    let content: String
    let meta: String
    let uploaded: Bool
    let uploading: Bool
    let readOnly: Bool
    let known: Bool
    let fixed: Bool
    let kept: Bool
    let pinned: Bool
    let used: Double?
    let extra: Extra?
    let state: String?

    enum CodingKeys: String, CodingKey {
        case id, parent, name, dir, size, mtime, exec, content, meta, uploaded, uploading, known, fixed, kept, pinned, used, extra, state
        case readOnly = "read_only"
    }
}

final class Item: NSObject, NSFileProviderItemDecorating {
    let file: FileItem

    init(_ file: FileItem) { self.file = file }

    private var place: Place { .folder(file.id) }
    var itemIdentifier: NSFileProviderItemIdentifier { place.identifier }
    var parentItemIdentifier: NSFileProviderItemIdentifier { place == .root ? .rootContainer : file.parent.identifier }
    var filename: String { file.name.isEmpty ? "Twake Drive" : file.name }
    var itemVersion: NSFileProviderItemVersion {
        NSFileProviderItemVersion(contentVersion: Data(file.content.utf8), metadataVersion: Data(file.meta.utf8))
    }

    var contentType: UTType {
        let ext = (file.name as NSString).pathExtension
        if file.dir {
            // Some documents are folders (`.pages`, `.key`…); any other dot in the name of a folder means nothing.
            guard !ext.isEmpty, let t = UTType(filenameExtension: ext, conformingTo: .directory), t.conforms(to: .package) else { return .folder }
            return t
        }
        return ext.isEmpty ? .data : UTType(filenameExtension: ext, conformingTo: .data) ?? .data
    }

    var capabilities: NSFileProviderItemCapabilities {
        var c: NSFileProviderItemCapabilities = .allowsReading
        if !file.readOnly { c.insert(file.dir ? .allowsAddingSubItems : .allowsWriting) }
        if !file.readOnly && !file.fixed { c.formUnion([.allowsRenaming, .allowsReparenting, .allowsTrashing, .allowsDeleting]) }
        return c
    }

    var fileSystemFlags: NSFileProviderFileSystemFlags {
        var f: NSFileProviderFileSystemFlags = .userReadable
        if !file.readOnly { f.insert(.userWritable) }
        if file.dir || file.exec { f.insert(.userExecutable) }
        if file.extra?.hidden == true { f.insert(.hidden) }
        if file.extra?.hideExtension == true { f.insert(.pathExtensionHidden) }
        return f
    }

    var documentSize: NSNumber? { file.dir ? nil : NSNumber(value: file.size) }
    var contentModificationDate: Date? { Date(timeIntervalSince1970: file.mtime) }
    var creationDate: Date? { Date(timeIntervalSince1970: file.extra?.created ?? file.mtime) }
    var lastUsedDate: Date? { file.used.map(Date.init(timeIntervalSince1970:)) }
    var tagData: Data? { file.extra?.tags }
    var extendedAttributes: [String: Data] { file.extra?.xattrs ?? [:] }
    var typeAndCreator: NSFileProviderTypeAndCreator {
        NSFileProviderTypeAndCreator(type: file.extra?.type ?? 0, creator: file.extra?.creator ?? 0)
    }

    /// False while the service has not sent the content: macOS then never frees it.
    var isUploaded: Bool { file.uploaded }
    var isUploading: Bool { file.uploading }
    var contentPolicy: NSFileProviderContentPolicy {
        file.pinned ? .downloadEagerlyAndKeepDownloaded : place == .root ? .downloadLazily : .inherited
    }

    /// The menu of the Finder: the actions that make sense for this item, by their names in `fp.act`. The rules that read them
    /// are in macos/build.sh.
    var userInfo: [AnyHashable: Any]? {
        guard file.parent != .trash else { return nil }
        return [
            "solve": file.state == "conflict", "keep": !file.kept && place != .root, "free": file.kept,
            "open": file.known, "share": file.known && place != .root,
        ]
    }

    /// The Finder shows the first badge only.
    var decorations: [NSFileProviderItemDecorationIdentifier]? {
        [file.state, file.kept ? "kept" : nil].compactMap { $0.map { .init("\(Bundle.main.bundleIdentifier ?? "").\($0)") } }
    }
}

/// The trash itself. The service only knows what it holds.
final class TrashItem: NSObject, NSFileProviderItem {
    var itemIdentifier: NSFileProviderItemIdentifier { .trashContainer }
    var parentItemIdentifier: NSFileProviderItemIdentifier { .trashContainer }
    var filename: String { "Corbeille" }
    var contentType: UTType { .folder }
    var capabilities: NSFileProviderItemCapabilities { [.allowsReading, .allowsAddingSubItems] }
    var itemVersion: NSFileProviderItemVersion { NSFileProviderItemVersion(contentVersion: Data("dir".utf8), metadataVersion: Data("1".utf8)) }
}
