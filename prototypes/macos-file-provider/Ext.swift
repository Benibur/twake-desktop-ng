// Throwaway File Provider extension loaded by macOS, on top of twake-core. Talks to a fake server on loopback.
import FileProvider
import Foundation
import UniformTypeIdentifiers
import os

private let logger = Logger(subsystem: "app.twake.desktop.ng.spike", category: "extension")
func say(_ s: String) { logger.notice("\(s, privacy: .public)") }

func memory() -> String {
    var i = task_vm_info_data_t()
    var n = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    _ = withUnsafeMutablePointer(to: &i) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(n)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &n) }
    }
    return String(format: "mem=%.1fMB peak=%.1fMB limitLeft=%llu", Double(i.phys_footprint) / 1_048_576,
                  Double(i.ledger_phys_footprint_peak) / 1_048_576, i.limit_bytes_remaining)
}

extension NSFileProviderItemIdentifier {
    init(ino: UInt64) { self = ino == 1 ? .rootContainer : NSFileProviderItemIdentifier(String(ino)) }
    var ino: UInt64 { self == .rootContainer ? 1 : (UInt64(rawValue) ?? 0) }
    var short: String { self == .rootContainer ? "root" : self == .workingSet ? "workingSet" : self == .trashContainer ? "trash" : rawValue }
}

func fpError(_ error: Error) -> Error {
    guard let e = error as? FpError else { return error }
    switch e {
    case .NotFound: return NSFileProviderError(.noSuchItem)
    case .Offline: return NSFileProviderError(.serverUnreachable)
    case .Auth: return NSFileProviderError(.notAuthenticated)
    case .Other: return NSFileProviderError(.cannotSynchronize)
    }
}

final class Item: NSObject, NSFileProviderItem {
    let i: FpItem
    init(_ i: FpItem) { self.i = i }
    var itemIdentifier: NSFileProviderItemIdentifier { .init(ino: i.ino) }
    var parentItemIdentifier: NSFileProviderItemIdentifier { .init(ino: i.parentIno) }
    var filename: String { i.name.isEmpty ? "Twake" : i.name }
    var contentType: UTType { i.isDir ? .folder : (UTType(filenameExtension: (i.name as NSString).pathExtension) ?? .data) }
    var capabilities: NSFileProviderItemCapabilities {
        [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsTrashing, .allowsDeleting]
    }
    var itemVersion: NSFileProviderItemVersion {
        .init(contentVersion: Data((i.md5 ?? "-").utf8), metadataVersion: Data("\(i.rev)|\(i.name)|\(i.parentIno)|\(i.pending)".utf8))
    }
    var documentSize: NSNumber? { i.isDir ? nil : NSNumber(value: i.size) }
    var contentModificationDate: Date? { Date(timeIntervalSince1970: TimeInterval(i.mtime)) }
    var isUploaded: Bool { !i.pending }
    var contentPolicy: NSFileProviderContentPolicy { i.name.hasPrefix("Épinglé") ? .downloadEagerlyAndKeepDownloaded : .downloadLazily }
}

let pageSize = Int(Bundle.main.object(forInfoDictionaryKey: "SpikePage") as? String ?? "") ?? 0

final class Enumerator: NSObject, NSFileProviderEnumerator {
    private let ext: TwakeExtension
    private let container: NSFileProviderItemIdentifier
    init(_ ext: TwakeExtension, _ container: NSFileProviderItemIdentifier) { self.ext = ext; self.container = container }
    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        ext.work.async { [self] in
            guard container != .workingSet, container != .trashContainer else { return observer.finishEnumerating(upTo: nil) }
            do {
                let t = Date(), offset = Int(String(decoding: page.rawValue, as: UTF8.self)) ?? 0
                try ext.firstPull()
                // The system asks for the next page on a new enumerator: each page must stand on its own.
                let all = try ext.core.children(parentIno: container.ino)
                let suggested = observer.suggestedPageSize ?? 200
                let start = min(offset, all.count), end = min(start + (pageSize == 0 ? suggested : min(suggested * 100, pageSize)), all.count)
                observer.didEnumerate(all[start..<end].map { Item($0) })
                observer.finishEnumerating(upTo: end < all.count ? NSFileProviderPage(Data(String(end).utf8)) : nil)
                say("enumerateItems \(container.short) \(start)..<\(end) of \(all.count) suggestedPage=\(suggested) in \(ms(t)) \(memory())")
            } catch { say("enumerateItems \(container.short) FAILED \(error)"); observer.finishEnumeratingWithError(fpError(error)) }
        }
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        ext.work.async { [self] in
            guard let from = Int64(String(decoding: anchor.rawValue, as: UTF8.self)) else {
                return observer.finishEnumeratingWithError(NSFileProviderError(.syncAnchorExpired))
            }
            guard container == .workingSet else { return observer.finishEnumeratingChanges(upTo: anchor, moreComing: false) }
            do {
                let t = Date()
                _ = try ext.core.flush()
                let p = try ext.core.pull()
                let suggested = observer.suggestedBatchSize ?? 200
                let c = try ext.core.changesPage(anchor: from, limit: UInt32(min(suggested * 50, 5000)))
                observer.didUpdate(c.updated.map { Item($0) })
                observer.didDeleteItems(withIdentifiers: c.deleted.map { NSFileProviderItemIdentifier(ino: $0) })
                observer.finishEnumeratingChanges(upTo: NSFileProviderSyncAnchor(Data(String(c.anchor).utf8)), moreComing: c.more)
                say("enumerateChanges from \(from): pulled=\(p.changes) updated=\(c.updated.count) deleted=\(c.deleted.count) more=\(c.more) suggestedBatch=\(suggested) in \(ms(t)) \(memory())")
            } catch { say("enumerateChanges FAILED \(error)"); observer.finishEnumeratingWithError(fpError(error)) }
        }
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        ext.work.async { [self] in
            do {
                try ext.firstPull()
                completionHandler(NSFileProviderSyncAnchor(Data(String(try ext.core.anchor()).utf8)))
            } catch { say("currentSyncAnchor FAILED \(error)"); completionHandler(nil) }
        }
    }
}

func ms(_ t: Date) -> String { String(format: "%.0fms", Date().timeIntervalSince(t) * 1000) }

@objc(TwakeExtension)
final class TwakeExtension: NSObject, NSFileProviderReplicatedExtension {
    let core: FpCore
    let work = DispatchQueue(label: "spike.work", attributes: .concurrent)
    private let manager: NSFileProviderManager
    private let pendingDir: URL
    private let first = NSLock()
    private var pulled = false
    private var listener: NSXPCListener?

    required init(domain: NSFileProviderDomain) {
        manager = NSFileProviderManager(for: domain)!
        let group = Bundle.main.object(forInfoDictionaryKey: "SpikeGroup") as? String ?? ""
        var base = URL.applicationSupportDirectory
        if !group.isEmpty, let u = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) { base = u }
        let dir = base.appendingPathComponent(domain.identifier.rawValue, isDirectory: true)
        pendingDir = dir.appendingPathComponent("pending", isDirectory: true)
        let port = domain.identifier.rawValue.split(separator: "-").last ?? "0"
        do {
            try FileManager.default.createDirectory(at: pendingDir, withIntermediateDirectories: true)
            core = try FpCore.open(db: dir.appendingPathComponent("twake.sqlite").path, instance: "http://127.0.0.1:\(port)", token: "probe-token")
        } catch {
            say("init FAILED in \(dir.path): \(error)")
            fatalError("init failed")
        }
        super.init()
        say("init pid=\(getpid()) data=\(dir.path) \(memory())")
        if !group.isEmpty { serveSocket(base.appendingPathComponent("s").path) }
    }

    var state: String { "pid=\(getpid()) \(memory()) anchor=\((try? core.anchor()) ?? -1)" }

    /// Plan B of the guide: a Unix socket in the shared container, readable by a plain Node/Electron process.
    private func serveSocket(_ path: String) {
        unlink(path)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        var a = sockaddr_un()
        a.sun_family = sa_family_t(AF_UNIX)
        let fits = withUnsafeMutableBytes(of: &a.sun_path) { p -> Bool in
            let b = Array(path.utf8) + [0]
            guard b.count <= p.count else { return false }
            p.copyBytes(from: b)
            return true
        }
        let bound = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        guard fits, bound == 0, listen(fd, 8) == 0 else { return say("socket FAILED errno=\(errno) fits=\(fits) bytes=\(path.utf8.count)") }
        say("socket ready, path of \(path.utf8.count) bytes")
        Thread.detachNewThread { [weak self] in
            while true {
                let c = accept(fd, nil, nil)
                if c < 0 { break }
                let m = (self?.state ?? "gone") + "\n"
                _ = m.withCString { write(c, $0, strlen($0)) }
                close(c)
            }
        }
    }

    func invalidate() { say("invalidate pid=\(getpid())") }

    func firstPull() throws {
        first.lock(); defer { first.unlock() }
        guard !pulled else { return }
        if try core.anchor() == 0 {
            let p = try core.pull()
            say(String(format: "first sync: %llu changes in %.2fs ", p.changes, p.seconds) + memory())
        }
        pulled = true
    }

    func enumerator(for id: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        say("enumerator \(id.short) finder=\(request.isFileViewerRequest) system=\(request.isSystemRequest)")
        return Enumerator(self, id)
    }

    /// Runs one request in the background, logs its duration, reports its error.
    private func run(_ what: String, _ fail: @escaping (Error) -> Void, _ f: @escaping (TwakeExtension) throws -> Void) -> Progress {
        work.async { [self] in
            let t = Date()
            do { try f(self); say("\(what) ok in \(ms(t))") } catch { say("\(what) FAILED \(error) in \(ms(t))"); fail(fpError(error)) }
        }
        return Progress(totalUnitCount: 1)
    }

    /// Our own copy (an APFS clone): the system's file goes away after the call.
    private func keep(_ url: URL) throws -> String {
        let u = pendingDir.appendingPathComponent(UUID().uuidString)
        try FileManager.default.copyItem(at: url, to: u)
        return u.path
    }

    func item(for id: NSFileProviderItemIdentifier, request: NSFileProviderRequest,
              completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {
        run("item \(id.short)", { completionHandler(nil, $0) }) { x in completionHandler(Item(try x.core.item(ino: id.ino)), nil) }
    }

    func fetchContents(for id: NSFileProviderItemIdentifier, version: NSFileProviderItemVersion?, request: NSFileProviderRequest,
                       completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {
        run("fetchContents \(id.short) finder=\(request.isFileViewerRequest) system=\(request.isSystemRequest)", { completionHandler(nil, nil, $0) }) { x in
            let item = try x.core.item(ino: id.ino)
            let url = try x.manager.temporaryDirectoryURL().appendingPathComponent(UUID().uuidString)
            let md5 = try x.core.download(ino: item.ino, dest: url.path)
            if let want = item.md5, want != md5 { throw NSFileProviderError(.cannotSynchronize) }
            completionHandler(url, Item(item), nil)
        }
    }

    func createItem(basedOn t: NSFileProviderItem, fields: NSFileProviderItemFields, contents: URL?,
                    options: NSFileProviderCreateItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let known = options.contains(.mayAlreadyExist)
        return run("createItem \(t.filename) mayAlreadyExist=\(known)", { completionHandler(nil, [], false, $0) }) { x in
            let parent = t.parentItemIdentifier.ino
            if known, let same = try x.core.children(parentIno: parent).first(where: { $0.name == t.filename }) {
                return completionHandler(Item(same), [], false, nil)
            }
            let folder = t.contentType?.conforms(to: .folder) ?? false
            var kept: String?
            if !folder {
                guard let contents else { throw NSFileProviderError(.cannotSynchronize) }
                kept = try x.keep(contents)
            }
            let made = try x.core.create(parentIno: parent, name: t.filename, content: kept)
            completionHandler(Item(made), [], false, nil)
        }
    }

    func modifyItem(_ item: NSFileProviderItem, baseVersion: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields,
                    contents: URL?, options: NSFileProviderModifyItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let ino = item.itemIdentifier.ino, name = item.filename, parent = item.parentItemIdentifier.ino
        return run("modifyItem \(name) fields=\(changedFields.rawValue)", { completionHandler(nil, [], false, $0) }) { x in
            var now = try x.core.item(ino: ino)
            if !changedFields.isDisjoint(with: [.filename, .parentItemIdentifier]) { now = try x.core.rename(ino: ino, parentIno: parent, name: name) }
            if changedFields.contains(.contents), let u = contents { now = try x.core.write(ino: ino, content: x.keep(u)) }
            completionHandler(Item(now), [], false, nil)
        }
    }

    func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion: NSFileProviderItemVersion,
                    options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (Error?) -> Void) -> Progress {
        run("deleteItem \(identifier.short)", { completionHandler($0) }) { x in try x.core.trash(ino: identifier.ino); completionHandler(nil) }
    }
}

// The transport chosen by the ADRs: XPC, through a service attached to the root of the domain.
@objc(SpikeLink) protocol SpikeLink {
    func state(reply: @escaping (String) -> Void)
    func wipe(reply: @escaping (String) -> Void)
}

extension TwakeExtension: NSFileProviderServicing, NSFileProviderServiceSource, NSXPCListenerDelegate, SpikeLink {
    var serviceName: NSFileProviderServiceName { NSFileProviderServiceName("app.twake.desktop.ng.spike.link") }
    var isRestricted: Bool { true }
    func supportedServiceSources(for id: NSFileProviderItemIdentifier,
                                 completionHandler: @escaping ([NSFileProviderServiceSource]?, Error?) -> Void) -> Progress {
        completionHandler(id == .rootContainer ? [self] : [], nil)
        return Progress()
    }
    func makeListenerEndpoint() throws -> NSXPCListenerEndpoint {
        let l = NSXPCListener.anonymous()
        l.delegate = self
        l.resume()
        listener = l
        return l.endpoint
    }
    func listener(_ l: NSXPCListener, shouldAcceptNewConnection c: NSXPCConnection) -> Bool {
        c.exportedInterface = NSXPCInterface(with: SpikeLink.self)
        c.exportedObject = self
        c.resume()
        return true
    }
    func state(reply: @escaping (String) -> Void) { reply(state) }
    /// End of the trial: erases the data of every account of this variant.
    func wipe(reply: @escaping (String) -> Void) {
        let fm = FileManager.default, base = pendingDir.deletingLastPathComponent().deletingLastPathComponent()
        let ours = ((try? fm.contentsOfDirectory(atPath: base.path)) ?? []).filter { $0.hasPrefix("spike-") || $0 == "s" }
        for name in ours { try? fm.removeItem(at: base.appendingPathComponent(name)) }
        reply("erased: \(ours.sorted())")
    }
}
