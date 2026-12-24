// Host app of the trial: registers the domain, then exercises the real folder in ~/Library/CloudStorage.
import AppKit
import FileProvider
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
let args = CommandLine.arguments, command = args.count > 1 ? args[1] : "help", port = args.count > 2 ? args[2] : "18765"
let server = "http://127.0.0.1:\(port)"
let domain = NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("spike-\(port)"), displayName: port.hasPrefix("1876") ? "Essai" : "Essai \(port.dropFirst(3).prefix(1))")
domain.supportsSyncingTrash = false

func out(_ s: String) { print(s) }
func describe(_ e: Error) -> String { let n = e as NSError; return "\(n.domain) \(n.code) \(n.localizedDescription)" + ((n.userInfo[NSUnderlyingErrorKey] as? NSError).map { " <- \($0.domain) \($0.code)" } ?? "") }

/// Runs a blocking call with a deadline, so that a silent extension cannot hang the trial.
func within<T>(_ s: Double, _ f: @escaping () throws -> T) throws -> T {
    let done = DispatchSemaphore(value: 0); var r: Result<T, Error>?
    Thread.detachNewThread { r = Result { try f() }; done.signal() }
    guard done.wait(timeout: .now() + s) == .success, let r else { throw NSError(domain: "deadline", code: Int(s), userInfo: [NSLocalizedDescriptionKey: "no answer after \(Int(s)) s"]) }
    return try r.get()
}
func step(_ label: String, limit: Double = 60, _ f: @escaping () throws -> String) {
    let t = Date(); var r: String
    do { r = try within(limit, f) } catch { r = "FAILED: " + describe(error) }
    out(label.padding(toLength: 46, withPad: " ", startingAt: 0) + String(format: "%8.3f s  ", Date().timeIntervalSince(t)) + r)
}
@discardableResult func http(_ method: String, _ path: String) throws -> Data {
    var q = URLRequest(url: URL(string: server + path)!); q.httpMethod = method; q.timeoutInterval = 10; q.setValue("Bearer probe-token", forHTTPHeaderField: "Authorization")
    let done = DispatchSemaphore(value: 0); var d: Data?, e: Error?
    URLSession.shared.dataTask(with: q) { d = $0; e = $2; done.signal() }.resume(); done.wait()
    if let e { throw e }; return d ?? Data()
}
func find(_ name: String) throws -> [[String: Any]] {
    let q = name.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
    return try JSONSerialization.jsonObject(with: http("GET", "/_probe/find?name=\(q)")) as? [[String: Any]] ?? []
}
func wait(_ s: Double, _ cond: () throws -> Bool) throws -> Double {
    let t = Date()
    while Date().timeIntervalSince(t) < s { if try cond() { return Date().timeIntervalSince(t) }; usleep(20_000) }
    throw NSError(domain: "deadline", code: Int(s), userInfo: [NSLocalizedDescriptionKey: "not seen after \(Int(s)) s"])
}
let fm = FileManager.default
func ls(_ u: URL) throws -> [String] { try fm.contentsOfDirectory(atPath: u.path) }
func dataless(_ u: URL) -> Bool { var s = stat(); return lstat(u.path, &s) == 0 && s.st_flags & 0x4000_0000 != 0 }
func exists(_ u: URL) -> Bool { var s = stat(); return lstat(u.path, &s) == 0 }
func signal(_ m: NSFileProviderManager) throws { let d = DispatchSemaphore(value: 0); var e: Error?; m.signalEnumerator(for: .workingSet) { e = $0; d.signal() }; d.wait(); if let e { throw e } }

/// Changes in a small folder, before anything big was opened: macOS records a listing entry by entry, and changes wait for that.
func small(_ root: URL, _ m: NSFileProviderManager) {
    let d = root.appendingPathComponent("Dossier 3")
    step("list the root, then a small folder") { "\(try ls(root).count) then \(try ls(d).count) items" }
    for k in [5003, 10003, 15003] {
        step("server renames a file in it (\(k))") { try http("POST", "/_probe/mutate/\(k)/1/0"); try signal(m)
            return String(format: "visible after %.2f s", try wait(50) { exists(d.appendingPathComponent("Renommé \(k).txt")) }) }
    }
    for k in [20003, 25003, 30003] {
        let u = d.appendingPathComponent("Résumé \(k).txt")
        step("open a file in it (\(k))") { let was = dataless(u); return "\(try Data(contentsOf: u).count) bytes, \(was ? "placeholder" : "content") before" }
    }
}

func reads(_ root: URL, _ m: NSFileProviderManager) {
    let big = root.appendingPathComponent("10000 fichiers"), small = big.appendingPathComponent("Résumé 85000.txt"), huge = root.appendingPathComponent("Gros fichier.bin")
    step("list the root") { "\(try ls(root).count) items" }
    step("list a folder of 10,000 files") { let n = try ls(big); return "\(n.count) items, accents kept as sent: \(n.contains { Array($0.unicodeScalars) == Array("Résumé 85000.txt".unicodeScalars) })" }
    step("small file before opening") { "on disk: \(dataless(small) ? "placeholder" : "content"), size shown \(try fm.attributesOfItem(atPath: small.path)[.size]!)" }
    step("open the small file") { let d = try Data(contentsOf: small); return "\(d.count) bytes, \(String(decoding: d.prefix(17), as: UTF8.self).replacingOccurrences(of: "\n", with: " ")), now \(dataless(small) ? "placeholder" : "content")" }
    step("open it again") { "\(try Data(contentsOf: small).count) bytes" }
    step("read the 300 MB file") { let h = try FileHandle(forReadingFrom: huge); var n = 0; while let d = try h.read(upToCount: 1 << 20), !d.isEmpty { n += d.count }; return "\(n) bytes" }
    step("downloads seen by the server") { String(decoding: try http("GET", "/_probe/stats"), as: UTF8.self) }
    step("evict the small file") { let d = DispatchSemaphore(value: 0); var e: Error?
        NSFileProviderManager.getIdentifierForUserVisibleFile(at: small) { id, _, x in if let id { m.evictItem(identifier: id) { e = $0; d.signal() } } else { e = x; d.signal() } }
        d.wait(); if let e { throw e }; return "now \(dataless(small) ? "placeholder" : "content")" }
    step("open it after eviction") { "\(try Data(contentsOf: small).count) bytes" }
}

func changes(_ root: URL, _ m: NSFileProviderManager) {
    let big = root.appendingPathComponent("10000 fichiers")
    for k in 86000..<86005 {
        step("server renames a file (\(k))") { try http("POST", "/_probe/mutate/\(k)/1/0"); try signal(m)
            return String(format: "visible after %.2f s", try wait(30) { exists(big.appendingPathComponent("Renommé \(k).txt")) }) }
    }
    step("1,000 server changes", limit: 90) { try http("POST", "/_probe/mutate/87000/900/100"); try signal(m)
        let s = try wait(80) { exists(big.appendingPathComponent("Renommé 87899.txt")) && !exists(big.appendingPathComponent("Résumé 87999.txt")) && !exists(big.appendingPathComponent("Résumé 87000.txt")) }
        var n = [String](); let t = try wait(20) { n = try ls(big); return n.count == 9900 && n.filter { $0.hasPrefix("Renommé") }.count == 905 }
        return String(format: "last ones visible after %.2f s, full list exact %.2f s later", s, t) }
    step("two names differing only by case") { for x in ["casse.txt", "CASSE.txt"] { try http("POST", "/files/d7?Type=file&Name=\(x)") }; try signal(m)
        let d = root.appendingPathComponent("Dossier 7"); _ = try wait(20) { try ls(d).filter { $0.lowercased().hasPrefix("casse") }.count == 2 }
        return "\(try ls(d).filter { $0.lowercased().hasPrefix("casse") }.sorted())" }
    let pin = root.appendingPathComponent("Épinglé.txt"), name = "Épinglé.txt".addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
    step("server adds a pinned file") { try http("POST", "/files/io.cozy.files.root-dir?Type=file&Name=\(name)"); try signal(m)
        let a = try wait(30) { exists(pin) }, b = try wait(30) { !dataless(pin) }; return String(format: "visible after %.2f s, downloaded by itself %.2f s later", a, b) }
    step("evicting the pinned file is refused") { let d = DispatchSemaphore(value: 0); var e: Error?
        NSFileProviderManager.getIdentifierForUserVisibleFile(at: pin) { id, _, x in if let id { m.evictItem(identifier: id) { e = $0; d.signal() } } else { e = x; d.signal() } }
        d.wait(); return e.map { "refused: " + describe($0) } ?? "ACCEPTED, now \(dataless(pin) ? "placeholder" : "content")" }
}

func writes(_ root: URL, _ m: NSFileProviderManager) {
    let a = root.appendingPathComponent("Créé sur le Mac.txt"), b = root.appendingPathComponent("Renommé sur le Mac.txt"), dir = root.appendingPathComponent("Dossier local")
    let inside = dir.appendingPathComponent("dedans.txt")
    step("create a file") { try Data("bonjour".utf8).write(to: a)
        let s = try wait(30) { try find("Créé sur le Mac.txt").first?["text"] as? String == "bonjour" }; return String(format: "on the server after %.2f s", s) }
    step("edit it in place") { let h = try FileHandle(forWritingTo: a); try h.seekToEnd(); try h.write(contentsOf: Data(" modifié".utf8)); try h.close()
        let s = try wait(30) { try find("Créé sur le Mac.txt").first?["text"] as? String == "bonjour modifié" }; return String(format: "on the server after %.2f s", s) }
    step("safe save (temporary file, then swap)") { try Data("version 3".utf8).write(to: a, options: .atomic)
        let s = try wait(30) { try find("Créé sur le Mac.txt").contains { $0["text"] as? String == "version 3" && $0["trashed"] as? Bool == false } }
        return String(format: "on the server after %.2f s, entries: %d", s, try find("Créé sur le Mac.txt").count) }
    step("rename it") { try fm.moveItem(at: a, to: b); let s = try wait(30) { try !find("Renommé sur le Mac.txt").isEmpty }; return String(format: "on the server after %.2f s", s) }
    step("create a folder with a file inside") { try fm.createDirectory(at: dir, withIntermediateDirectories: false); try Data("dedans".utf8).write(to: inside)
        let s = try wait(30) { try find("dedans.txt").first?["text"] as? String == "dedans" }; return String(format: "on the server after %.2f s", s) }
    step("move the first file into it") { try fm.moveItem(at: b, to: dir.appendingPathComponent(b.lastPathComponent))
        let id = try find("Dossier local").first?["id"] as? String
        let s = try wait(30) { try find("Renommé sur le Mac.txt").first?["parent"] as? String == id }; return String(format: "on the server after %.2f s", s) }
    step("delete a file") { try fm.removeItem(at: inside); let s = try wait(30) { try find("dedans.txt").first?["trashed"] as? Bool == true }; return String(format: "in the server's trash after %.2f s", s) }
}

func offline(_ root: URL, _ m: NSFileProviderManager) {
    let big = root.appendingPathComponent("10000 fichiers"), kept = big.appendingPathComponent("Résumé 85000.txt"), never = big.appendingPathComponent("Résumé 85001.txt")
    let new = root.appendingPathComponent("Écrit hors ligne.txt")
    step("server goes away for 20 s") { _ = try Data(contentsOf: kept); try http("POST", "/_probe/offline/20"); usleep(700_000); return "off" }
    step("offline: file already downloaded") { "\(try Data(contentsOf: kept).count) bytes" }
    step("offline: file never downloaded", limit: 15) { "\(try Data(contentsOf: never).count) bytes (unexpected)" }
    step("offline: create a file") { try Data("hors ligne".utf8).write(to: new); return "accepted, \(exists(new) ? "visible" : "missing")" }
    step("server back", limit: 40) { let s = try wait(35) { (try? http("GET", "/_probe/stats"))?.isEmpty == false }; let d = DispatchSemaphore(value: 0); m.signalErrorResolved(NSFileProviderError(.serverUnreachable)) { _ in d.signal() }; d.wait(); try signal(m); return String(format: "after %.1f s, macOS told", s) }
    step("server back: the file is sent", limit: 90) { let s = try wait(85) { (try? find("Écrit hors ligne.txt").first?["text"] as? String) == "hors ligne" }; return String(format: "on the server after %.1f s", s) }
    step("server back: the other file opens") { "\(try Data(contentsOf: never).count) bytes" }
}

@objc(SpikeLink) protocol SpikeLink {
    func state(reply: @escaping (String) -> Void)
    func wipe(reply: @escaping (String) -> Void)
}
var link: NSXPCConnection?
/// Erases the extension's data (only the extension may touch its own container), then removes every account.
func clean(_ root: URL, _ m: NSFileProviderManager) {
    step("erase the extension's data", limit: 60) { // retried: macOS may be reloading the extension
        for _ in 1..<4 { if let r = try? ask(m, { $0.wipe(reply: $1) }) { return r }; sleep(3) }
        return try ask(m) { $0.wipe(reply: $1) }
    }
    step("remove every account", limit: 60) { let d = DispatchSemaphore(value: 0); var e: Error?; NSFileProviderManager.removeAllDomains { e = $0; d.signal() }; d.wait(); if let e { throw e }; return "ok" }
}

func ask(_ m: NSFileProviderManager, _ f: @escaping (SpikeLink, @escaping (String) -> Void) -> Void) throws -> String {
    let d = DispatchSemaphore(value: 0); var r = "no answer", e: Error?
    m.getService(named: NSFileProviderServiceName("app.twake.desktop.ng.spike.link"), for: .rootContainer) { s, x in
        guard let s else { e = x; d.signal(); return }
        s.getFileProviderConnection { c, x in
            guard let c else { e = x; d.signal(); return }
            link = c; c.remoteObjectInterface = NSXPCInterface(with: SpikeLink.self); c.resume()
            guard let p = c.remoteObjectProxyWithErrorHandler({ e = $0; d.signal() }) as? SpikeLink else { d.signal(); return }
            f(p) { r = $0; d.signal() }
        }
    }
    d.wait(); link?.invalidate(); if let e { throw e }; return r
}

func links(_ root: URL, _ m: NSFileProviderManager) {
    for n in ["first call", "second call"] {
        step("XPC to the extension, \(n)", limit: 20) { try ask(m) { $0.state(reply: $1) } }
    }
    let group = Bundle.main.object(forInfoDictionaryKey: "SpikeGroup") as? String ?? ""
    guard !group.isEmpty, let u = fm.containerURL(forSecurityApplicationGroupIdentifier: group) else { return out("no shared container in this variant") }
    step("shared container seen by the app") { "\(try ls(u).sorted()) \(try ls(u.appendingPathComponent("spike-\(port)")).sorted())" }
    step("Unix socket in the shared container", limit: 10) {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0); var a = sockaddr_un(); a.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &a.sun_path) { $0.copyBytes(from: Array(u.appendingPathComponent("s").path.utf8.prefix(103))) }
        let ok = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        guard ok == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        var b = [UInt8](repeating: 0, count: 512); let n = read(fd, &b, 512); close(fd)
        return String(decoding: b.prefix(max(n, 0)), as: UTF8.self).trimmingCharacters(in: .newlines)
    }
}

let finished = DispatchSemaphore(value: 0)
func end() { finished.signal() }
func withRoot(_ f: @escaping (URL, NSFileProviderManager) -> Void) {
    guard let m = NSFileProviderManager(for: domain) else { out("no manager for the domain"); return end() }
    m.getUserVisibleURL(for: .rootContainer) { u, e in
        guard let u else { out("no folder: \(e.map(describe) ?? "?")"); return end() }
        Thread.detachNewThread { let ok = u.startAccessingSecurityScopedResource(); f(u, m); if ok { u.stopAccessingSecurityScopedResource() }; end() }
    }
}
switch command {
case "add": NSFileProviderManager.add(domain) { e in out("add: \(e.map(describe) ?? "ok")"); end() }
case "remove": NSFileProviderManager.remove(domain) { e in out("remove: \(e.map(describe) ?? "ok")"); end() }
case "domains": NSFileProviderManager.getDomainsWithCompletionHandler { d, e in out("domains: \(d.map { "\($0.identifier.rawValue) enabled=\($0.userEnabled) disconnected=\($0.isDisconnected)" }) \(e.map(describe) ?? "")"); end() }
case "path": withRoot { u, _ in out(u.path) }
case "signal": withRoot { _, m in do { try signal(m); out("signalled") } catch { out(describe(error)) } }
case "await":
    func poll() { NSFileProviderManager.getDomainsWithCompletionHandler { d, _ in
        if d.contains(where: { $0.identifier == domain.identifier && $0.userEnabled }) { out("enabled"); end() } else { DispatchQueue.global().asyncAfter(deadline: .now() + 2) { poll() } } } }
    poll()
case "all", "quick": // one single launch: every launch makes macOS reload the extension, and what was in progress fails
    func start(_ left: Int) {
        NSFileProviderManager.add(domain) { e in
            if let e, left > 0 { out("add: " + describe(e)); return DispatchQueue.global().asyncAfter(deadline: .now() + 3) { start(left - 1) } }
            out("add: \(e.map(describe) ?? "ok")")
            withRoot { u, m in
                if args.contains("window") { out("Finder window: \(NSWorkspace.shared.open(u))"); sleep(2) }
                let steps = command == "quick" ? [("small", small)] : [("link", links), ("small", small), ("reads", reads), ("changes", changes), ("writes", writes), ("offline", offline), ("link", links)]
                for (n, f) in steps { out("--- \(n)"); f(u, m) }
            }
        }
    }
    start(5)
case "finder": withRoot { u, _ in out("Finder: \(NSWorkspace.shared.open(u))") }
case "link": withRoot(links)
case "clean": withRoot(clean)
case "small": withRoot(small)
case "reads": withRoot(reads)
case "changes": withRoot(changes)
case "writes": withRoot(writes)
case "offline": withRoot(offline)
default: out("all | quick | add | small | reads | changes | writes | offline | link | finder | path | signal | domains | await | remove | clean  [port]"); end()
}
let deadline = command == "await" ? 7200.0 : command == "all" ? 600.0 : 240.0
if finished.wait(timeout: .now() + deadline) == .timedOut { out("host: no answer after \(Int(deadline)) s"); exit(2) }
