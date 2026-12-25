// One supervisor at a time: two would start two services for one account.
import Foundation

/// The lock goes with the process that holds it, however it ends.
final class Alone {
    private let file: Int32

    init?(in group: URL) {
        file = open(group.appending(path: "supervisor.lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        if file < 0 { return nil }
    }

    deinit { close(file) }

    /// Waits for the other supervisor to leave, if there is one.
    func wait() -> Bool {
        var whole = Self.whole
        while fcntl(file, F_SETLKW, &whole) != 0 { if errno != EINTR { return false } }
        return true
    }

    /// The process that has the lock, this one apart.
    var holder: pid_t? {
        var whole = Self.whole
        guard fcntl(file, F_GETLK, &whole) == 0, whole.l_type != Int16(F_UNLCK) else { return nil }
        return whole.l_pid
    }

    private static var whole: flock { flock(l_start: 0, l_len: 0, l_pid: 0, l_type: Int16(F_WRLCK), l_whence: Int16(SEEK_SET)) }
}
