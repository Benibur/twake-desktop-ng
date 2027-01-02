// The Twake Drive folder of one account, on the side of macOS: declares it, says when something changed, frees space.
import FileProvider
import Foundation

final class DriveFolder {
    /// Folders are declared and removed one at a time, in the order the accounts come and go.
    static let list = DispatchQueue(label: "folders")

    private let account: AccountFolder
    private let domain: NSFileProviderDomain
    private let service: Service
    private let watching = Progress(totalUnitCount: 1)
    private let freeing = DispatchQueue(label: "freeing")
    private var freeingPlanned = false
    private var regularFreeing: DispatchSourceTimer?
    private let placing = DispatchQueue(label: "place")
    private var askingAgain: DispatchWorkItem?
    /// The folder that macOS did not take, and why.
    private var refused: (generation: String, reason: String)?
    private var observers: [NSObjectProtocol] = []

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
        for (name, react) in [(Notification.Name.fileProviderMaterializedSetDidChange, { [weak self] in self?.freeSoon(after: 10) }),
                              (.fileProviderDomainDidChange, { [weak self] in self?.tellPlace() })] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { _ in react() })
        }
        // The free space of the disk and the age of the files change on their own.
        let timer = DispatchSource.makeTimerSource(queue: freeing)
        timer.schedule(deadline: .now() + 60, repeating: 600, leeway: .seconds(30))
        timer.setEventHandler { [weak self] in self?.free() }
        timer.resume()
        regularFreeing = timer
    }

    func stop() {
        watching.cancel()
        regularFreeing?.cancel()
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    /// Listens to the service until it stops.
    private func watch() {
        var last: Event?
        do {
            let _: Nothing = try service.call("fp.watch", Nothing(), progress: watching) { [self] now in
                guard let anchor = now.anchor else { return }
                if last == nil {
                    let generation = anchor.split(separator: ".").first.map(String.init) ?? ""
                    placing.sync { declare(generation: generation) }
                    tellPlace()
                }
                if last == nil || (now.online == true && last?.online == false) { tellReachable() }
                if last?.anchor != anchor { tellChanged() }
                if let last, last.limits != now.limits { freeSoon(after: 0) }
                last = now
            }
        } catch {
            if last != nil && !watching.isCancelled { logger.error("\(self.account.id, privacy: .public): service lost: \(brief(error), privacy: .public)") }
        }
    }

    /// The items are known by their number in the database: with another database, the folder starts over.
    private func declare(generation: String) {
        refused = nil
        Self.list.sync {
            if watching.isCancelled { return } // account removed, or renamed
            let mark = account.root.appending(path: "generation")
            do {
                let known = try? String(contentsOf: mark, encoding: .utf8)
                if try Self.declared().contains(where: { $0.identifier == domain.identifier }) && known != generation {
                    logger.notice("\(self.account.id, privacy: .public): another database, the folder is declared again")
                    try Self.remove(domain)
                }
                try wait { NSFileProviderManager.add(domain, completionHandler: $0) }
                try generation.write(to: mark, atomically: true, encoding: .utf8)
                logger.notice("\(self.account.id, privacy: .public): folder declared")
            } catch {
                refused = (generation, brief(error))
                logger.error("\(self.account.id, privacy: .public): folder not declared: \(brief(error), privacy: .public)")
            }
        }
    }

    private struct Place: Encodable {
        var path: String?
        var enabled = false
        var error: String?
    }

    /// Tells the service where macOS put the folder, and whether the user allows it (System Settings): the application asks for
    /// it. As long as the user does not, looks again after `pause` seconds, then later and later: macOS may not say it. A folder
    /// that macOS did not take is declared again.
    private func tellPlace(pause: TimeInterval = 1) {
        placing.async { [self] in
            askingAgain?.cancel()
            guard !watching.isCancelled else { return }
            if pause > 1, let refused { declare(generation: refused.generation) }
            var place = Place(error: refused?.reason)
            do {
                if let d = try Self.declared().first(where: { $0.identifier == domain.identifier }), let manager {
                    place.enabled = d.userEnabled
                    let url: URL? = try wait { manager.getUserVisibleURL(for: .rootContainer, completionHandler: $0) }
                    place.path = url?.path
                    if let url, d.userEnabled { enter(url) }
                }
            } catch { place.error = brief(error) }
            do { let _: Nothing = try service.call("fp.folder", place) } catch { return } // told again when the service is back
            if place.enabled { return }
            let longest: TimeInterval = place.error == nil ? 10 : 300
            let again = DispatchWorkItem { [weak self] in self?.tellPlace(pause: min(pause * 2, longest)) }
            askingAgain = again
            placing.asyncAfter(deadline: .now() + pause, execute: again)
        }
    }

    /// macOS asks the user before any program opens the folder, even one of ours, until one of ours has used the address that it
    /// gives: it then notes on the folder that they may enter. The service has the Finder open the folder (`fp.show`).
    private func enter(_ url: URL) {
        guard url.startAccessingSecurityScopedResource() else {
            return logger.error("\(self.account.id, privacy: .public): no right to enter the folder, macOS will ask the user")
        }
        url.stopAccessingSecurityScopedResource()
    }

    static func declared() throws -> [NSFileProviderDomain] {
        try onceKnown { try wait(NSFileProviderManager.getDomainsWithCompletionHandler) ?? [] }
    }

    /// What was not sent to Twake stays on the Mac, in a folder beside, that macOS names with the date.
    static func remove(_ domain: NSFileProviderDomain) throws {
        let place: URL? = try wait { NSFileProviderManager.remove(domain, mode: .preserveDirtyUserData, completionHandler: $0) }
        // macOS gives the place even when it kept nothing there.
        let kept = place.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
        logger.notice("\(domain.identifier.rawValue, privacy: .public): folder removed, \(kept ? "unsent files kept beside" : "nothing left", privacy: .public)")
    }

    /// After one of these errors, macOS leaves the item alone until told. Signing in again starts the service afresh.
    private func tellReachable() {
        for code in [NSFileProviderError.serverUnreachable, .notAuthenticated, .cannotSynchronize] {
            manager?.signalErrorResolved(NSFileProviderError(code)) { e in
                if let e { logger.error("signalErrorResolved: \(brief(e), privacy: .public)") }
            }
        }
    }

    private func tellChanged() {
        manager?.signalEnumerator(for: .workingSet) { e in
            if let e { logger.error("signalEnumerator: \(brief(e), privacy: .public)") }
        }
    }

    // MARK: limit of the Preferences

    private struct Evictable: Encodable { let items: [UInt64] }
    private struct Evict: Decodable { let evict: [UInt64] }

    /// Files come one after the other: once for all those of the next seconds.
    private func freeSoon(after seconds: TimeInterval) {
        freeing.async { [self] in
            if freeingPlanned { return }
            freeingPlanned = true
            freeing.asyncAfter(deadline: .now() + seconds) { [weak self] in
                self?.freeingPlanned = false
                self?.free()
            }
        }
    }

    /// The service chooses, macOS frees.
    private func free() {
        guard let manager, !watching.isCancelled else { return }
        do {
            let files = try onceUnlocked { try Downloads.list(manager) }
            let answer: Evict = try service.call("fp.evictable", Evictable(items: files))
            for id in answer.evict {
                evictOnceAllowed { manager.evictItem(identifier: NSFileProviderItemIdentifier(String(id)), completionHandler: $0) } done: { e in
                    if let e { logger.error("item \(id) not freed: \(brief(e), privacy: .public)") }
                }
            }
            logger.info("\(self.account.id, privacy: .public): \(files.count) files on this Mac, \(answer.evict.count) to free")
        } catch {
            logger.error("\(self.account.id, privacy: .public): freeing: \(brief(error), privacy: .public)")
        }
    }
}

/// Has macOS free a file. It refuses as long as it has not heard that the folder is no longer kept on this Mac: asked again, for
/// a minute.
func evictOnceAllowed(pause: TimeInterval = 1,
                      after: @escaping (TimeInterval, @escaping () -> Void) -> Void = { DispatchQueue.global().asyncAfter(deadline: .now() + $0, execute: $1) },
                      evict: @escaping (@escaping (Error?) -> Void) -> Void, done: @escaping (Error?) -> Void) {
    evict { e in
        guard (e as? NSFileProviderError)?.code == .nonEvictable, pause < 60 else { return done(e) }
        after(pause) { evictOnceAllowed(pause: pause * 2, after: after, evict: evict, done: done) }
    }
}

/// The files macOS has downloaded: it only gives their names and identifiers, neither size nor date.
private final class Downloads: NSObject, NSFileProviderEnumerationObserver {
    private var items: [NSFileProviderItem] = []
    private var next: NSFileProviderPage?
    private var failure: Error?
    private let done = DispatchSemaphore(value: 0)

    static func list(_ manager: NSFileProviderManager) throws -> [UInt64] {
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
        return all.compactMap { UInt64($0.itemIdentifier.rawValue) }
    }

    func didEnumerate(_ updated: [NSFileProviderItem]) { items += updated }
    func finishEnumerating(upTo page: NSFileProviderPage?) { next = page; done.signal() }
    func finishEnumeratingWithError(_ error: Error) { failure = error; done.signal() }
}
