// The File Provider extension: relays each request of macOS to the sync service of the account, and its answer back.
// It keeps nothing: macOS ends its process at any time, and may run several at once (ADR 037).
import FileProvider
import Foundation

/// The error macOS expects for `error`. `id`: the item of the request; `parent`: the folder it puts it in.
func systemError(_ error: Error, on id: NSFileProviderItemIdentifier, in parent: NSFileProviderItemIdentifier? = nil) -> Error {
    if error is ServiceGone { return NSFileProviderError(.serverUnreachable) }
    guard let refusal = error as? Refusal else {
        let e = error as NSError
        if [NSCocoaErrorDomain, NSFileProviderErrorDomain].contains(e.domain) { return e }
        return NSError(domain: NSCocoaErrorDomain, code: NSXPCConnectionReplyInvalid, userInfo: [NSUnderlyingErrorKey: e])
    }
    switch refusal.code {
    case Refusal.noSuchItem: return NSError.fileProviderErrorForNonExistentItem(withIdentifier: id)
    case Refusal.noSuchFolder: return NSError.fileProviderErrorForNonExistentItem(withIdentifier: parent ?? id)
    case Refusal.unreachable: return NSFileProviderError(.serverUnreachable)
    case Refusal.excluded: return NSFileProviderError(.excludedFromSync)
    case Refusal.notEmpty: return NSFileProviderError(.directoryNotEmpty)
    case Refusal.anchorExpired: return NSFileProviderError(.syncAnchorExpired)
    case Refusal.notAuthenticated: return NSFileProviderError(.notAuthenticated)
    case Refusal.cannotSynchronize: return NSFileProviderError(.cannotSynchronize)
    case Refusal.cancelled: return CocoaError(.userCancelled)
    case Refusal.diskFull: return CocoaError(.fileWriteOutOfSpace)
    case Refusal.keptByFolder: // the Finder shows these words
        return CocoaError(.featureUnsupported, userInfo: [
            NSLocalizedDescriptionKey: "Cet élément est dans un dossier toujours conservé sur cet appareil.",
            NSLocalizedRecoverySuggestionErrorKey: "Libérez plutôt ce dossier."])
    default: // unexpected: macOS tries again
        let cause = NSError(domain: "app.twake.desktop.ng", code: refusal.code, userInfo: [NSLocalizedDescriptionKey: refusal.message])
        return NSError(domain: NSCocoaErrorDomain, code: NSXPCConnectionReplyInvalid, userInfo: [NSUnderlyingErrorKey: cause])
    }
}

@objc(TwakeExtension)
final class TwakeExtension: NSObject, NSFileProviderReplicatedExtension {
    fileprivate let service: Service
    private let exchange: URL
    /// Folder where macOS takes the contents it asked for.
    private let temporary: () throws -> URL
    private let calls = TwakeExtension.queue("calls", 16)
    /// Apart: long transfers must not hold back the rest.
    private let transfers = TwakeExtension.queue("transfers", 16)

    init(service: Service, exchange: URL, temporary: @escaping () throws -> URL) {
        self.service = service
        self.exchange = exchange
        self.temporary = temporary
    }

    required convenience init(domain: NSFileProviderDomain) {
        guard let group = groupContainer(), let manager = NSFileProviderManager(for: domain) else {
            fatalError("no app group container: the extension is not signed as it should")
        }
        let account = AccountFolder(group: group, id: domain.identifier.rawValue)
        self.init(service: Service(path: account.socket.path), exchange: account.exchange) { try manager.temporaryDirectoryURL() }
        calls.addOperation { [weak self] in self?.tidy() }
        logger.info("started, pid \(getpid())")
    }

    /// macOS deletes each content it was given, unless it or the extension stopped in between: one this old belongs to nobody
    /// any more.
    func tidy(older seconds: TimeInterval = 3600) {
        guard let given = try? FileManager.default.contentsOfDirectory(at: temporary(), includingPropertiesForKeys: [.attributeModificationDateKey]) else { return }
        for file in given where UUID(uuidString: file.lastPathComponent) != nil {
            let at = try? file.resourceValues(forKeys: [.attributeModificationDateKey]).attributeModificationDate
            if let at, Date().timeIntervalSince(at) > seconds { try? FileManager.default.removeItem(at: file) }
        }
    }

    func invalidate() { logger.info("released, pid \(getpid())") }

    private static func queue(_ name: String, _ width: Int) -> OperationQueue {
        let q = OperationQueue()
        q.name = name
        q.maxConcurrentOperationCount = width
        q.qualityOfService = .userInitiated
        return q
    }

    /// Runs `body` away from the thread of macOS; what it throws goes to `fail`.
    @discardableResult
    fileprivate func run(_ what: String, on queue: OperationQueue? = nil, fail: @escaping (Error) -> Void,
                         _ body: @escaping (Progress) throws -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        (queue ?? calls).addOperation {
            let start = Date()
            do {
                if progress.isCancelled { throw CocoaError(.userCancelled) }
                try body(progress)
                logger.info("\(what, privacy: .public): \(Int(Date().timeIntervalSince(start) * 1000)) ms")
            } catch {
                // macOS asks for each item of a folder that has just been deleted.
                let expected = [Refusal.noSuchItem, Refusal.excluded, Refusal.cancelled].contains((error as? Refusal)?.code)
                logger.log(level: expected ? .info : .error, "\(what, privacy: .public): \(brief(error), privacy: .public)")
                fail(error)
            }
        }
        return progress
    }

    // MARK: reading

    func enumerator(for id: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        id == .workingSet ? WorkingSet(self) : Folder(self, id)
    }

    func item(for id: NSFileProviderItemIdentifier, request: NSFileProviderRequest,
              completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {
        run("item \(id.rawValue)", fail: { completionHandler(nil, systemError($0, on: id)) }) { [service] _ in
            guard case .folder(let number) = try Place(id) else { return completionHandler(TrashItem(), nil) }
            let answer: One = try service.call("fp.item", Ask(id: number))
            completionHandler(Item(answer.item), nil)
        }
    }

    func fetchContents(for id: NSFileProviderItemIdentifier, version: NSFileProviderItemVersion?, request: NSFileProviderRequest,
                       completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {
        run("fetch \(id.rawValue)", on: transfers, fail: { completionHandler(nil, nil, systemError($0, on: id)) }) { [self] progress in
            guard case .folder(let number) = try Place(id) else { throw Refusal(code: Refusal.noSuchItem, message: "the trash") }
            let answer: Fetched = try service.call("fp.fetch", Ask(id: number), progress: progress) {
                guard let done = $0.done, let total = $0.total, total > 0 else { return }
                progress.totalUnitCount = total
                progress.completedUnitCount = min(done, total)
            }
            let given = URL(filePath: answer.path)
            do {
                let taken = try temporary().appending(path: UUID().uuidString)
                try FileManager.default.moveItem(at: given, to: taken)
                completionHandler(taken, Item(answer.item), nil)
            } catch {
                try? FileManager.default.removeItem(at: given)
                throw error
            }
        }
    }

    // MARK: changes made on this Mac

    /// A clone of `url` for the service, which takes it away: macOS deletes its own file after the answer.
    private func handOver(_ url: URL?) throws -> URL? {
        guard let url else { return nil }
        guard FileManager.default.fileExists(atPath: exchange.path) else { throw ServiceGone(reason: "no exchange folder yet") }
        let copy = exchange.appending(path: "in-\(UUID().uuidString)")
        try FileManager.default.copyItem(at: url, to: copy)
        return copy
    }

    func createItem(basedOn template: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?,
                    options: NSFileProviderCreateItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let id = template.itemIdentifier, parent = template.parentItemIdentifier
        return run("create \(id.rawValue) in \(parent.rawValue)", on: url == nil ? nil : transfers,
                   fail: { completionHandler(nil, [], false, systemError($0, on: id, in: parent)) }) { [self] progress in
            let copy = try handOver(url)
            defer { copy.map { try? FileManager.default.removeItem(at: $0) } }
            let ask = try Create(template, fields, path: copy?.path)
            let answer: Outcome = try service.call("fp.create", ask, progress: progress)
            // Nil without an error makes macOS delete the item from the disk: only when it asks about one it may already have.
            guard answer.item != nil || options.contains(.mayAlreadyExist) else { throw Refusal(code: Refusal.cannotSynchronize, message: "no content") }
            completionHandler(answer.item.map(Item.init), [], answer.fetch, nil)
        }
    }

    func modifyItem(_ item: NSFileProviderItem, baseVersion: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields,
                    contents url: URL?, options: NSFileProviderModifyItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let id = item.itemIdentifier, parent = item.parentItemIdentifier
        return run("modify \(id.rawValue) fields \(changedFields.rawValue)", on: url == nil ? nil : transfers,
                   fail: { completionHandler(nil, [], false, systemError($0, on: id, in: parent)) }) { [self] progress in
            let copy = try handOver(url)
            defer { copy.map { try? FileManager.default.removeItem(at: $0) } }
            let ask = try Modify(item, changedFields, base: baseVersion.contentVersion, path: copy?.path)
            let answer: Outcome = try service.call("fp.modify", ask, progress: progress)
            guard let now = answer.item else { throw Refusal(code: Refusal.cannotSynchronize, message: "no item") }
            completionHandler(Item(now), [], answer.fetch, nil)
        }
    }

    func deleteItem(identifier id: NSFileProviderItemIdentifier, baseVersion: NSFileProviderItemVersion,
                    options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (Error?) -> Void) -> Progress {
        run("delete \(id.rawValue)", fail: { completionHandler(systemError($0, on: id)) }) { [service] _ in
            guard case .folder(let number) = try Place(id) else { throw Refusal(code: Refusal.cannotSynchronize, message: "the trash") }
            do {
                let ask = Delete(number, recursive: options.contains(.recursive), base: baseVersion)
                let _: Nothing = try service.call("fp.delete", ask)
                completionHandler(nil)
            } catch let e as Refusal where e.code == Refusal.deletionRejected {
                let still: One = try service.call("fp.item", Ask(id: number))
                completionHandler(NSError.fileProviderErrorForRejectedDeletion(of: Item(still.item)))
            }
        }
    }
}

extension TwakeExtension: NSFileProviderCustomAction {
    /// What the user chose in the menu of the Finder (`Item.userInfo`). An item that is refused does not hold back the others.
    func performAction(identifier action: NSFileProviderExtensionActionIdentifier, onItemsWithIdentifiers ids: [NSFileProviderItemIdentifier],
                       completionHandler: @escaping (Error?) -> Void) -> Progress {
        run("\(action.rawValue) \(ids.count) items", fail: { completionHandler(systemError($0, on: ids[0])) }) { [service] _ in
            var refused: Error?
            for case .folder(let id) in try ids.map(Place.init) {
                do {
                    let _: Nothing = try service.call("fp.act", Act(id: id, action: action.rawValue))
                } catch { refused = refused ?? error }
            }
            if let refused { throw refused }
            completionHandler(nil)
        }
    }
}

/// Items given at once: what macOS suggests makes many small answers.
private func many(_ suggested: Int?) -> Int { min((suggested ?? 200) * 10, 2000) }

/// The items of a folder, or of the trash.
private final class Folder: NSObject, NSFileProviderEnumerator {
    private let owner: TwakeExtension
    private let id: NSFileProviderItemIdentifier

    init(_ owner: TwakeExtension, _ id: NSFileProviderItemIdentifier) { (self.owner, self.id) = (owner, id) }

    func invalidate() {}

    /// macOS asks for the next page on another enumerator: a page only holds the number of the last item given.
    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        let limit = many(observer.suggestedPageSize)
        owner.run("list \(id.rawValue)", fail: { [id] in observer.finishEnumeratingWithError(systemError($0, on: id)) }) { [owner, id] _ in
            let after = UInt64(String(decoding: page.rawValue, as: UTF8.self)) ?? 0
            let answer: Page = try owner.service.call("fp.children", Children(id: Place(id), after: after, limit: limit))
            observer.didEnumerate(answer.items.map(Item.init))
            observer.finishEnumerating(upTo: answer.next.map { NSFileProviderPage(Data(String($0).utf8)) })
        }
    }

    /// Changes only come through the working set.
    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        observer.finishEnumeratingChanges(upTo: anchor, moreComing: false)
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) { owner.anchor(completionHandler) }
}

/// Every change of the account, whoever made it: macOS sorts out what it has on disk.
private final class WorkingSet: NSObject, NSFileProviderEnumerator {
    private let owner: TwakeExtension

    init(_ owner: TwakeExtension) { self.owner = owner }

    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        observer.finishEnumerating(upTo: nil)
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        let limit = many(observer.suggestedBatchSize)
        owner.run("changes", fail: { observer.finishEnumeratingWithError(systemError($0, on: .workingSet)) }) { [owner] _ in
            let from = String(decoding: anchor.rawValue, as: UTF8.self)
            let answer: Changed = try owner.service.call("fp.changes", Changes(anchor: from, limit: limit))
            if !answer.items.isEmpty { observer.didUpdate(answer.items.map(Item.init)) }
            if !answer.deleted.isEmpty { observer.didDeleteItems(withIdentifiers: answer.deleted.map { Place.folder($0).identifier }) }
            logger.info("changes: \(answer.items.count) items, \(answer.deleted.count) deleted, more \(answer.more)")
            observer.finishEnumeratingChanges(upTo: NSFileProviderSyncAnchor(Data(answer.anchor.utf8)), moreComing: answer.more)
        }
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) { owner.anchor(completionHandler) }
}

private extension TwakeExtension {
    func anchor(_ completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        run("anchor", fail: { _ in completionHandler(nil) }) { [service] _ in
            let answer: AnchorNow = try service.call("fp.anchor", Nothing())
            completionHandler(NSFileProviderSyncAnchor(Data(answer.anchor.utf8)))
        }
    }
}
