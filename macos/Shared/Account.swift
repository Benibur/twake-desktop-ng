// Where the accounts of this Mac keep their things: the container of the app group, which macOS closes to other programs.
import CryptoKit
import Foundation

/// An account, as the application records it in `accounts/<id>/account.json`.
struct Account: Codable, Equatable {
    /// Host of the space, `:port` written `_port` (`accountIdOf`, app/src/main/accounts.ts): also the domain identifier.
    let id: String
    var url: String
    var label: String
}

struct AccountFolder: Equatable {
    /// Container of the app group.
    let group: URL
    let id: String

    var root: URL { group.appending(path: "accounts/\(id)", directoryHint: .isDirectory) }
    /// Database, sending queue and exchange folder: `--data-dir` of the service.
    var data: URL { root.appending(path: "data", directoryHint: .isDirectory) }
    /// Contents given by one side to the other.
    var exchange: URL { data.appending(path: "exchange", directoryHint: .isDirectory) }
    var settings: URL { root.appending(path: "account.json") }
    /// Development only: the tokens belong in the Keychain (ADR 015).
    var token: URL { root.appending(path: "token.json") }
    var log: URL { group.appending(path: "logs/\(id).log") }
    /// Short whatever the account: 104 bytes at most for the whole path.
    var socket: URL {
        let digest = SHA256.hash(data: Data(id.utf8)).prefix(4).map { String(format: "%02x", $0) }.joined()
        return group.appending(path: "s/\(digest)")
    }

    func account() throws -> Account { try JSONDecoder().decode(Account.self, from: Data(contentsOf: settings)) }

    /// The accounts recorded in `group`. Fails when the list cannot be read: no conclusion to draw from that.
    static func all(in group: URL) throws -> [AccountFolder] {
        let folder = group.appending(path: "accounts", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted()
            .map { AccountFolder(group: group, id: $0) }
            .filter { FileManager.default.fileExists(atPath: $0.settings.path) }
    }
}

/// Container of the app group named in the Info.plist of the program.
func groupContainer() -> URL? {
    guard let id = Bundle.main.object(forInfoDictionaryKey: "TwakeGroup") as? String, !id.isEmpty else { return nil }
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id)
}
