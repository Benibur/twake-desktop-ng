// The Twake Drive folder of one account, on the side of macOS: declares it, says when something changed, frees space.
import FileProvider
import Foundation
import UniformTypeIdentifiers

/// Waits for the answer of a call made to macOS, a minute at most.
func wait<T>(_ call: (@escaping (T?, Error?) -> Void) -> Void) throws -> T? {
    let done = DispatchSemaphore(value: 0)
    var value: T?, failure: Error?
    call { value = $0; failure = $1; done.signal() }
    guard done.wait(timeout: .now() + 60) == .success else { throw CocoaError(.xpcConnectionInterrupted) }
    if let failure { throw failure }
    return value
}

func wait(_ call: (@escaping (Error?) -> Void) -> Void) throws {
    let _: Void? = try wait { done in call { done(nil, $0) } }
}

final class DriveFolder {
    private let account: AccountFolder
    private let domain: NSFileProviderDomain
    private let service: Service
    private let watching = Progress(totalUnitCount: 1)
    private let freeing = DispatchQueue(label: "freeing")
    private var freeingPlanned = false
    private var observer: NSObjectProtocol?

    init(_ account: AccountFolder, label: String) {
        self.account = account
        domain = NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier(account.id), displayName: label)
        service = Service(path: account.socket.path)
    }

    private var manager: NSFileProviderManager? { NSFileProviderManager(for: domain) }

    func start() {
        let t = Thread { [self] in
            while !watching.isCancelled {
                watch()
                Thread.sleep(forTimeInterval: 1)
            }
        }
        t.name = "watch \(account.id)"
        t.start()
        observer = NotificationCenter.default.addObserver(forName: .fileProviderMaterializedSetDidChange, object: nil, queue: nil) { [weak self] _ in
            self?.planFreeing(after: 10)
        }
        planFreeing(after: 60)
    }

    func stop() {
        watching.cancel()
        observer.map(NotificationCenter.default.removeObserver)
    }

    /// Listens to the service until it stops.
    private func watch() {
        var last: Event?
        do {
            let _: Nothing = try service.call("fp.watch", Nothing(), progress: watching) { [self] now in
                guard let anchor = now.anchor else { return }
                if last == nil { declare(generation: anchor.split(separator: ".").first.map(String.init) ?? "") }
                if last == nil || (now.online == true && last?.online == false) { tellReachable() }
                if last?.anchor != anchor { tellChanged() }
                last = now
            }
        } catch {
            if last != nil { logger.error("\(self.account.id, privacy: .public): service lost: \(String(describing: error), privacy: .public)") }
        }
    }

    /// The items are known by their number in the database: with another database, the folder starts over.
    private func declare(generation: String) {
        let mark = account.root.appending(path: "generation")
        do {
            let known = try? String(contentsOf: mark, encoding: .utf8)
            let domains: [NSFileProviderDomain] = try wait(NSFileProviderManager.getDomainsWithCompletionHandler) ?? []
            if domains.contains(where: { $0.identifier == domain.identifier }) && known != generation {
                logger.notice("\(self.account.id, privacy: .public): another database, the folder is declared again")
                try Self.remove(domain)
            }
            for attempt in 1... {
                do {
                    try wait { NSFileProviderManager.add(domain, completionHandler: $0) }
                    break
                } catch {
                    // Just after an installation, macOS does not know the extension yet.
                    if attempt == 10 { throw error }
                    Thread.sleep(forTimeInterval: 3)
                }
            }
            try generation.write(to: mark, atomically: true, encoding: .utf8)
            logger.notice("\(self.account.id, privacy: .public): folder declared")
        } catch {
            logger.error("\(self.account.id, privacy: .public): folder not declared: \(error, privacy: .public)")
        }
    }

    /// What was not sent to Twake stays on the Mac, in a folder that macOS names.
    static func remove(_ domain: NSFileProviderDomain) throws {
        let kept: URL? = try wait { NSFileProviderManager.remove(domain, mode: .preserveDirtyUserData, completionHandler: $0) }
        logger.notice("\(domain.identifier.rawValue, privacy: .public): folder removed, unsent files \(kept == nil ? "none" : "kept", privacy: .public)")
    }

    private func tellReachable() {
        manager?.signalErrorResolved(NSFileProviderError(.serverUnreachable)) { e in
            if let e { logger.error("signalErrorResolved: \(e, privacy: .public)") }
        }
    }

    private func tellChanged() {
        manager?.signalEnumerator(for: .workingSet) { e in
            if let e { logger.error("signalEnumerator: \(e, privacy: .public)") }
        }
    }

    // MARK: limit of the Preferences

    private struct Downloaded: Encodable { let id: UInt64, size: Int64, used: Double? }
    private struct Evictable: Encodable { let items: [Downloaded] }
    private struct Evict: Decodable { let evict: [UInt64] }

    /// Every ten minutes, and soon after macOS downloaded something.
    private func planFreeing(after seconds: TimeInterval) {
        freeing.async { [self] in
            guard !freeingPlanned || seconds >= 60, !watching.isCancelled else { return }
            freeingPlanned = true
            freeing.asyncAfter(deadline: .now() + seconds) { [weak self] in
                guard let self else { return }
                freeingPlanned = false
                free()
                if seconds >= 60 { planFreeing(after: 600) }
            }
        }
    }

    /// The service chooses, macOS frees.
    func free() {
        guard let manager else { return }
        do {
            let files = try Downloads.list(manager)
            let ask = Evictable(items: files.compactMap { i in
                UInt64(i.itemIdentifier.rawValue).map {
                    Downloaded(id: $0, size: (i.documentSize ?? nil)?.int64Value ?? 0, used: (i.lastUsedDate ?? nil)?.timeIntervalSince1970)
                }
            })
            let answer: Evict = try service.call("fp.evictable", ask)
            for id in answer.evict {
                manager.evictItem(identifier: NSFileProviderItemIdentifier(String(id))) { e in
                    if let e { logger.error("item \(id) not freed: \(e, privacy: .public)") }
                }
            }
            if !answer.evict.isEmpty { logger.notice("\(self.account.id, privacy: .public): \(answer.evict.count) files to free out of \(files.count)") }
        } catch {
            logger.error("\(self.account.id, privacy: .public): freeing: \(String(describing: error), privacy: .public)")
        }
    }
}

/// The files macOS has downloaded.
private final class Downloads: NSObject, NSFileProviderEnumerationObserver {
    private var items: [NSFileProviderItem] = []
    private var next: NSFileProviderPage?
    private var failure: Error?
    private let done = DispatchSemaphore(value: 0)

    static func list(_ manager: NSFileProviderManager) throws -> [NSFileProviderItem] {
        let enumerator = manager.enumeratorForMaterializedItems()
        defer { enumerator.invalidate() }
        var page: NSFileProviderPage? = NSFileProviderPage(Data()), all: [NSFileProviderItem] = []
        while let p = page {
            let observer = Downloads()
            enumerator.enumerateItems(for: observer, startingAt: p)
            guard observer.done.wait(timeout: .now() + 60) == .success else { throw CocoaError(.xpcConnectionInterrupted) }
            if let e = observer.failure { throw e }
            all += observer.items
            page = observer.next
        }
        return all.filter { $0.contentType.map { !$0.conforms(to: .directory) } ?? true }
    }

    func didEnumerate(_ updated: [NSFileProviderItem]) { items += updated }
    func finishEnumerating(upTo page: NSFileProviderPage?) { next = page; done.signal() }
    func finishEnumeratingWithError(_ error: Error) { failure = error; done.signal() }
}
