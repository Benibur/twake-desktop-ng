// Methods `fp.*` of the service (core/crates/twake-vfs-macos/src/fs.rs): what each one takes and answers.
import FileProvider
import Foundation
import UniformTypeIdentifiers

struct Ask: Encodable { let id: UInt64 }
struct Children: Encodable { let id: Place, after: UInt64, limit: Int }
struct Changes: Encodable { let anchor: String, limit: Int }
struct Act: Encodable { let id: UInt64, action: String }

/// The version of the content on disk, or of the rest of the item, empty when the service never gave it.
private func known(_ version: Data) -> String {
    version == NSFileProviderItemVersion.beforeFirstSyncComponent ? "" : String(decoding: version, as: UTF8.self)
}

struct Delete: Encodable {
    let id: UInt64
    let recursive: Bool
    let base: String
    let meta: String

    init(_ id: UInt64, recursive: Bool, base version: NSFileProviderItemVersion) {
        (self.id, self.recursive, base, meta) = (id, recursive, known(version.contentVersion), known(version.metadataVersion))
    }
}

struct One: Decodable { let item: FileItem }
struct Page: Decodable { let items: [FileItem], next: UInt64? }
struct Changed: Decodable { let items: [FileItem], deleted: [UInt64], anchor: String, more: Bool }
struct AnchorNow: Decodable { let anchor: String }
struct Fetched: Decodable { let item: FileItem, path: String }
/// `item`: null for a file given without its content, when nothing matches. `fetch`: macOS must read the content again.
struct Outcome: Decodable { let item: FileItem?, fetch: Bool }

struct Create: Encodable {
    let template: String
    let parent: Place
    let name: String
    let dir: Bool
    /// Target of a symbolic link: the service refuses it, and the link stays on this Mac.
    let link: String?
    let path: String?
    let mtime: Double?
    let used: Double?
    let exec: Bool
    let extra: ExtraChange

    init(_ item: NSFileProviderItem, _ fields: NSFileProviderItemFields, path: String?) throws {
        let type = item.contentType ?? .data
        template = item.itemIdentifier.rawValue
        parent = try Place(item.parentItemIdentifier)
        name = item.filename
        dir = type.conforms(to: .directory)
        link = type.conforms(to: .symbolicLink) ? (item.symlinkTargetPath ?? nil) ?? "" : nil
        self.path = path
        mtime = (item.contentModificationDate ?? nil)?.timeIntervalSince1970
        used = (item.lastUsedDate ?? nil)?.timeIntervalSince1970
        exec = !dir && item.fileSystemFlags?.contains(.userExecutable) == true
        extra = ExtraChange(item: item, changed: fields)
    }
}

struct Modify: Encodable {
    let id: UInt64
    let fields: [String]
    let parent: Place
    let name: String
    let path: String?
    let base: String
    let mtime: Double?
    let used: Double?
    let exec: Bool?
    let extra: ExtraChange?

    init(_ item: NSFileProviderItem, _ changed: NSFileProviderItemFields, base version: Data, path: String?) throws {
        guard case .folder(let id) = try Place(item.itemIdentifier) else { throw Refusal(code: Refusal.noSuchItem, message: "the trash") }
        self.id = id
        let named: [(NSFileProviderItemFields, String)] = [
            (.filename, "name"), (.parentItemIdentifier, "parent"), (.contents, "content"), (.fileSystemFlags, "exec"),
        ]
        fields = named.filter { changed.contains($0.0) }.map(\.1)
        parent = try Place(item.parentItemIdentifier)
        name = item.filename
        self.path = path
        base = known(version)
        mtime = changed.contains(.contentModificationDate) ? (item.contentModificationDate ?? nil)?.timeIntervalSince1970 : nil
        used = changed.contains(.lastUsedDate) ? (item.lastUsedDate ?? nil)?.timeIntervalSince1970 : nil
        exec = changed.contains(.fileSystemFlags) ? item.fileSystemFlags?.contains(.userExecutable) : nil
        extra = changed.isDisjoint(with: ExtraChange.fields) ? nil : ExtraChange(item: item, changed: changed)
    }
}
