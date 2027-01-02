// The application this program belongs to: an update replaces it, the user throws it away.
import Foundation

final class Installation {
    enum State { case unchanged, replaced, thrownAway }

    private let program: String
    /// The outermost application around the program: the one the user sees.
    private let bundle: String
    private let version: [Int]?
    /// Goes along with the application wherever it is moved.
    private let descriptor: Int32
    private var watcher: DispatchSourceFileSystemObject?

    init?(program: String) {
        guard let end = program.range(of: ".app/") else { return nil }
        self.program = program
        bundle = program[..<end.lowerBound] + ".app"
        version = Self.version(program)
        descriptor = open(bundle, O_EVTONLY | O_CLOEXEC)
    }

    deinit { close(descriptor) }

    /// Calls `body` on the main queue as soon as the application leaves its place.
    func whenMoved(_ body: @escaping () -> Void) {
        watcher = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: [.rename, .delete], queue: .main)
        watcher?.setEventHandler(handler: body)
        watcher?.resume()
    }

    var state: State {
        if let now = Self.version(program) { return now == version ? .unchanged : .replaced }
        if Self.version(bundle) != nil { return .unchanged } // an update is being copied
        var place = [CChar](repeating: 0, count: Int(PATH_MAX))
        guard fcntl(descriptor, F_GETPATH, &place) == 0, case let now = String(cString: place), Self.version(now) != nil else { return .thrownAway }
        // Moved elsewhere: nothing to do until the application is opened from its new place.
        return now.split(separator: "/").contains { $0 == ".Trash" || $0 == ".Trashes" } ? .thrownAway : .unchanged
    }

    /// What tells one installation from another; nil when there is nothing at `path`.
    private static func version(_ path: String) -> [Int]? {
        var s = stat()
        return stat(path, &s) == 0 ? [Int(s.st_dev), Int(s.st_ino), s.st_mtimespec.tv_sec] : nil
    }
}
