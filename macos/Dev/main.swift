// Development application: stands in for the Electron one until it is packaged for macOS, and does what a user does in the
// Twake Drive folder for the tests. Not to be shipped: anyone who can open its socket can use the folder.
//
//   --serve <socket>   answers one JSON object per line, {"op": ..., ...} → {"ok": ...} or {"error": ...}
//
// macOS lets an application use the folder it declared. A program started from a terminal would need the user's consent.
import AppKit
import CryptoKit
import FileProvider
import Foundation
import ServiceManagement

typealias Fields = [String: Any]

struct Failure: Error { let text: String }

func failure(_ what: String) -> Failure { Failure(text: "\(what): \(String(cString: strerror(errno))) (\(errno))") }

func describe(_ e: Error) -> String {
    if let f = e as? Failure { return f.text }
    let n = e as NSError, cause = n.userInfo[NSUnderlyingErrorKey] as? NSError
    return "\(n.domain) \(n.code) \(n.localizedDescription)" + (cause.map { " <- \($0.domain) \($0.code)" } ?? "")
}

let fm = FileManager.default
let agent = SMAppService.agent(plistName: "\(Bundle.main.bundleIdentifier!).supervisor.plist")

func text(_ f: Fields, _ key: String) throws -> String {
    guard let s = f[key] as? String else { throw Failure(text: "\(key)?") }
    return s
}

func container() throws -> URL {
    guard let group = groupContainer() else { throw Failure(text: "no app group container") }
    return group
}

func folder(_ f: Fields) throws -> AccountFolder { AccountFolder(group: try container(), id: try text(f, "account")) }

/// `twake-vfs-macos account <command>`: the Keychain only opens the tokens to the program that stored them, the service.
func keychain(_ command: String, _ instance: String, _ input: String = "") throws {
    let p = Process(), given = Pipe(), said = Pipe()
    p.executableURL = Bundle.main.url(forAuxiliaryExecutable: "twake-vfs-macos")
    p.arguments = ["--instance", instance, "account", command]
    (p.standardInput, p.standardOutput, p.standardError) = (given, FileHandle.nullDevice, said)
    try p.run()
    try given.fileHandleForWriting.write(contentsOf: Data(input.utf8))
    try given.fileHandleForWriting.close()
    let text = String(decoding: said.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    p.waitUntilExit()
    guard p.terminationStatus == 0 else { throw Failure(text: "account \(command): \(text)") }
}

func domains() throws -> [NSFileProviderDomain] { try wait(NSFileProviderManager.getDomainsWithCompletionHandler) ?? [] }

func domain(_ f: Fields) throws -> NSFileProviderDomain {
    let id = try text(f, "account")
    guard let d = try domains().first(where: { $0.identifier.rawValue == id }) else { throw Failure(text: "\(id): no such folder") }
    return d
}

func manager(_ f: Fields) throws -> NSFileProviderManager {
    guard let m = NSFileProviderManager(for: try domain(f)) else { throw Failure(text: "no manager") }
    return m
}

/// `path`: absolute, inside a Twake Drive folder.
func url(_ f: Fields, _ key: String = "path") throws -> URL { URL(filePath: try text(f, key)) }

func bytes(_ f: Fields) throws -> Data {
    if let b = f["base64"] as? String, let d = Data(base64Encoded: b) { return d }
    if let n = f["size"] as? Int { return Data((0..<n).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ $0 >> 8) }) }
    return Data(try text(f, "text").utf8)
}

func look(_ u: URL) throws -> Fields {
    var s = stat()
    guard lstat(u.path, &s) == 0 else { throw failure("lstat") }
    let time = { (t: timespec) in Double(t.tv_sec) + Double(t.tv_nsec) / 1e9 }
    return ["dir": s.st_mode & S_IFMT == S_IFDIR, "link": s.st_mode & S_IFMT == S_IFLNK, "size": Int(s.st_size), "mode": Int(s.st_mode & 0o777),
            "mtime": time(s.st_mtimespec), "atime": time(s.st_atimespec), "birth": time(s.st_birthtimespec), "flags": Int(s.st_flags),
            "downloaded": s.st_flags & UInt32(SF_DATALESS) == 0, "ino": s.st_ino]
}

func xattrs(_ u: URL) throws -> [String: String] {
    let size = listxattr(u.path, nil, 0, XATTR_NOFOLLOW)
    guard size >= 0 else { throw failure("listxattr") }
    var names = [CChar](repeating: 0, count: size)
    listxattr(u.path, &names, size, XATTR_NOFOLLOW)
    var all: [String: String] = [:]
    for name in names.split(separator: 0).map({ String(decoding: $0.map(UInt8.init(bitPattern:)), as: UTF8.self) }) {
        let n = getxattr(u.path, name, nil, 0, 0, XATTR_NOFOLLOW)
        var value = [UInt8](repeating: 0, count: max(n, 0))
        getxattr(u.path, name, &value, value.count, 0, XATTR_NOFOLLOW)
        all[name] = Data(value).base64EncodedString()
    }
    return all
}

/// Writes in the file itself, as `>` and `>>` do.
func write(_ u: URL, _ d: Data, append: Bool, create: Bool) throws {
    let fd = open(u.path, O_WRONLY | (append ? O_APPEND : O_TRUNC) | (create ? O_CREAT : 0), 0o644)
    guard fd >= 0 else { throw failure("open") }
    defer { close(fd) }
    let done = d.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
    guard done == d.count else { throw failure("write") }
}

struct AnyValue: Codable {
    let value: Any
    init(_ value: Any) { self.value = value }
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let v = try? c.decode(Bool.self) { value = v } else if let v = try? c.decode(Int.self) { value = v }
        else if let v = try? c.decode(Double.self) { value = v } else if let v = try? c.decode(String.self) { value = v }
        else if let v = try? c.decode([AnyValue].self) { value = v.map(\.value) }
        else if let v = try? c.decode([String: AnyValue].self) { value = v.mapValues(\.value) }
        else { value = NSNull() }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch value {
        case let v as NSNumber where CFGetTypeID(v) == CFBooleanGetTypeID(): try c.encode(v.boolValue)
        case let v as Int: try c.encode(v)
        case let v as Double: try c.encode(v)
        case let v as String: try c.encode(v)
        case let v as [Any]: try c.encode(v.map(AnyValue.init))
        case let v as Fields: try c.encode(v.mapValues(AnyValue.init))
        default: try c.encodeNil()
        }
    }
}

func perform(_ op: String, _ f: Fields) throws -> Any {
    switch op {
    // Accounts and supervisor
    // Both as the Electron application does it (app/src/main/service-macos.ts): the supervisor watches `accounts/`.
    case "account": // records an account, with its tokens
        let a = try folder(f), account = Account(label: try text(f, "label"), url: try text(f, "url")), new = a.group.appending(path: "accounts/.\(a.id).json")
        if let tokens = f["token"] as? String { try keychain("save", account.url, tokens) }
        try fm.createDirectory(at: a.root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try JSONEncoder().encode(account).write(to: new)
        guard rename(new.path, a.settings.path) == 0 else { throw failure("rename") }
        return true
    case "forget": // removes the account: the supervisor erases what it kept on this Mac
        let a = try folder(f), gone = a.group.appending(path: "accounts/.\(a.id).json")
        if let url = try? a.account().url { try keychain("delete", url) }
        guard rename(a.settings.path, gone.path) == 0 else { throw failure("rename") }
        try fm.removeItem(at: gone)
        return true
    case "agent":
        switch f["do"] as? String {
        case "register": try agent.register()
        case "unregister": try agent.unregister()
        default: break
        }
        return ["not registered", "enabled", "requires approval", "not found"][agent.status.rawValue]
    case "service": // a call to the local API of the account
        let params = AnyValue(f["params"] ?? Fields()), answer: AnyValue = try Service(path: try folder(f).socket.path).call(try text(f, "method"), params)
        return answer.value
    case "log": // end of a file of the group container
        let d = try Data(contentsOf: try container().appending(path: try text(f, "file")))
        return String(decoding: d.suffix(f["bytes"] as? Int ?? 20_000), as: UTF8.self)
    case "container": return try fm.subpathsOfDirectory(atPath: try container().path).sorted()
    case "discard": // removes a file or folder of the group container
        try fm.removeItem(at: try container().appending(path: try text(f, "file")))

    // Folders, as macOS knows them
    case "domains":
        return try domains().map { ["id": $0.identifier.rawValue, "name": $0.displayName, "enabled": $0.userEnabled, "trash": $0.supportsSyncingTrash] as Fields }
    case "remove":
        let d = try domain(f), mode: NSFileProviderManager.DomainRemovalMode = f["all"] as? Bool == true ? .removeAll : .preserveDirtyUserData
        let kept: URL? = try wait { NSFileProviderManager.remove(d, mode: mode, completionHandler: $0) }
        return kept?.path ?? ""
    case "root":
        let m = try manager(f), u: URL? = try wait { m.getUserVisibleURL(for: .rootContainer, completionHandler: $0) }
        return u?.path ?? "" // using this address would let the whole application in: it is for the supervisor to do so
    case "id":
        let u = try url(f)
        return try wait { done in NSFileProviderManager.getIdentifierForUserVisibleFile(at: u) { id, _, e in done(id?.rawValue, e) } } ?? ""
    case "evict":
        let u = try url(f), m = try manager(f)
        let _: Bool? = try wait { done in
            NSFileProviderManager.getIdentifierForUserVisibleFile(at: u) { id, _, e in
                guard let id else { return done(nil, e) }
                m.evictItem(identifier: id) { done(true, $0) }
            }
        }
        return true
    case "stable": // everything known so far is on the disk and at the service
        let m = try manager(f)
        try wait { m.waitForStabilization(completionHandler: $0) }
        return true
    case "show": return NSWorkspace.shared.open(try url(f))
    case "reveal": NSWorkspace.shared.activateFileViewerSelecting([try url(f)])
    case "open": // with the application `app`, as a double click does
        let u = try url(f), a = try url(f, "app")
        let _: NSRunningApplication? = try wait { NSWorkspace.shared.open([u], withApplicationAt: a, configuration: .init(), completionHandler: $0) }

    // Files
    case "ls": return try fm.contentsOfDirectory(atPath: try url(f).path).sorted()
    case "tree": return try fm.subpathsOfDirectory(atPath: try url(f).path).sorted()
    case "stat": return try look(try url(f))
    case "exists": return (try? look(try url(f))) != nil
    case "names": // as shown by the Finder
        let v = try (try url(f)).resourceValues(forKeys: [.localizedNameKey, .nameKey, .localizedTypeDescriptionKey, .tagNamesKey, .isHiddenKey])
        return ["localized": v.localizedName ?? "", "name": v.name ?? "", "type": v.localizedTypeDescription ?? "", "tags": v.tagNames ?? [], "hidden": v.isHidden ?? false] as Fields
    case "read":
        let start = Date(), d = try Data(contentsOf: try url(f)), text = String(data: d.prefix(4096), encoding: .utf8)
        return ["size": d.count, "text": text ?? NSNull(), "md5": Data(Insecure.MD5.hash(data: d)).base64EncodedString(), "seconds": Date().timeIntervalSince(start)] as Fields
    case "create": try write(try url(f), try bytes(f), append: false, create: true)
    case "write": try write(try url(f), try bytes(f), append: false, create: false)
    case "append": try write(try url(f), try bytes(f), append: true, create: false)
    case "save": try bytes(f).write(to: try url(f), options: .atomic) // as most applications do
    case "mkdir": try fm.createDirectory(at: try url(f), withIntermediateDirectories: false)
    case "symlink": try fm.createSymbolicLink(atPath: try url(f).path, withDestinationPath: try text(f, "to"))
    case "rename": guard rename(try url(f).path, try url(f, "to").path) == 0 else { throw failure("rename") }
    case "swap": guard renamex_np(try url(f).path, try url(f, "to").path, UInt32(RENAME_SWAP)) == 0 else { throw failure("renamex_np") }
    case "copy": try fm.copyItem(at: try url(f), to: try url(f, "to"))
    case "trash":
        var place: NSURL?
        try fm.trashItem(at: try url(f), resultingItemURL: &place)
        return place?.path ?? ""
    case "rm": try fm.removeItem(at: try url(f))
    case "chmod": guard chmod(try url(f).path, mode_t(f["mode"] as? Int ?? 0o644)) == 0 else { throw failure("chmod") }
    case "touch": try fm.setAttributes([.modificationDate: Date(timeIntervalSince1970: f["mtime"] as? Double ?? 0)], ofItemAtPath: try url(f).path)
    case "tags": try (try url(f) as NSURL).setResourceValue(f["tags"] as? [String] ?? [], forKey: .tagNamesKey)
    case "xattrs": return try xattrs(try url(f))
    case "xattr":
        let d = try bytes(f), done = d.withUnsafeBytes { setxattr((try? url(f).path) ?? "", (try? text(f, "name")) ?? "", $0.baseAddress, $0.count, 0, 0) }
        guard done == 0 else { throw failure("setxattr") }

    case "quit": exit(0)
    default: throw Failure(text: "unknown op \(op)")
    }
    return true
}

/// One thread per connection: several operations at once.
func serve(_ path: String) -> Never {
    unlink(path)
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let name = Array(path.utf8) + [0]
    guard name.count <= MemoryLayout.size(ofValue: address.sun_path) else { fatalError("socket path too long") }
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: name) }
    umask(0o177)
    let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    umask(0o022)
    guard bound == 0, listen(fd, 16) == 0 else { fatalError("socket: \(errno)") }
    signal(SIGPIPE, SIG_IGN)
    Thread.detachNewThread {
        while true {
            let c = accept(fd, nil, nil)
            guard c >= 0 else { continue }
            Thread.detachNewThread {
                let h = FileHandle(fileDescriptor: c, closeOnDealloc: true)
                var rest = Data()
                while case let d = h.availableData, !d.isEmpty {
                    rest.append(d)
                    while let end = rest.firstIndex(of: 0x0A) {
                        let f = (try? JSONSerialization.jsonObject(with: Data(rest[..<end]))) as? Fields ?? [:]
                        rest = Data(rest[(end + 1)...])
                        let answer: Fields
                        do { answer = ["ok": try autoreleasepool { try perform(f["op"] as? String ?? "", f) }] } catch { answer = ["error": describe(error)] }
                        guard var line = try? JSONEncoder().encode(AnyValue(answer)) else { continue }
                        line.append(0x0A)
                        do { try h.write(contentsOf: line) } catch { return }
                    }
                }
            }
        }
    }
    RunLoop.main.run()
    exit(0)
}

let args = CommandLine.arguments
guard args.count == 3, args[1] == "--serve" else {
    print("usage: --serve <socket>")
    exit(64)
}
serve(args[2])
