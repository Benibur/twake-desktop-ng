// What the removed accounts kept on this Mac.
import Foundation

extension AccountFolder {
    /// Erases what the accounts removed by the application kept on this Mac: it only takes their `account.json` away. To be
    /// called once their folders have left the Finder.
    static func eraseRemoved(in group: URL) throws {
        let files = FileManager.default, place = group.appending(path: "accounts", directoryHint: .isDirectory)
        for a in try folders(in: group) where !a.recorded {
            let doomed = AccountFolder(group: group, id: ".erased-\(UUID().uuidString)")
            try files.moveItem(at: a.root, to: doomed.root)
            if doomed.recorded { // added again meanwhile
                try files.moveItem(at: doomed.root, to: a.root)
                continue
            }
            for f in [a.log, a.log.appendingPathExtension("old"), a.socket] { try? files.removeItem(at: f) }
        }
        for name in try files.contentsOfDirectory(atPath: place.path) where name.hasPrefix(".erased-") {
            try files.removeItem(at: place.appending(path: name))
        }
    }
}
