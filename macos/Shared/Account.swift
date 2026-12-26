// Where the accounts of this Mac keep their things: the container of the app group, which macOS closes to other programs.
import CryptoKit
import Foundation

/// What the application records of an account in `accounts/<id>/account.json`. Its tokens are in the Keychain (ADR 015).
struct Account: Codable, Equatable {
    var label: String
    /// Address of the Twake space.
    var url: String
}

struct AccountFolder: Equatable {
    /// Container of the app group.
    let group: URL
    /// Host of the space, `:port` written `_port` (`accountIdOf`, app/src/main/accounts.ts): also the domain identifier.
    let id: String

    var root: URL { group.appending(path: "accounts/\(id)", directoryHint: .isDirectory) }
    /// Database, sending queue and exchange folder: `--data-dir` of the service.
    var data: URL { root.appending(path: "data", directoryHint: .isDirectory) }
    /// Contents given by one side to the other.
    var exchange: URL { data.appending(path: "exchange", directoryHint: .isDirectory) }
    var settings: URL { root.appending(path: "account.json") }
    var log: URL { group.appending(path: "logs/\(id).log") }
    /// Short whatever the account: 104 bytes at most for the whole path.
    var socket: URL {
        let digest = SHA256.hash(data: Data(id.utf8)).prefix(4).map { String(format: "%02x", $0) }.joined()
        return group.appending(path: "s/\(digest)")
    }

    func account() throws -> Account { try JSONDecoder().decode(Account.self, from: Data(contentsOf: settings)) }

    var recorded: Bool { FileManager.default.fileExists(atPath: settings.path) }

    /// The accounts recorded in `group`. Fails when the list cannot be read: no conclusion to draw from that.
    static func all(in group: URL) throws -> [AccountFolder] { try folders(in: group).filter(\.recorded) }

    /// Recorded or not. Names with a dot first are no accounts: a record the application is writing (`.<id>.json`), a folder
    /// being erased.
    static func folders(in group: URL) throws -> [AccountFolder] {
        let place = group.appending(path: "accounts", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: place, withIntermediateDirectories: true)
        return try FileManager.default.contentsOfDirectory(atPath: place.path).sorted()
            .filter { !$0.hasPrefix(".") }
            .map { AccountFolder(group: group, id: $0) }
    }
}

/// Container of the app group named in the Info.plist of the program.
func groupContainer() -> URL? {
    guard let id = Bundle.main.object(forInfoDictionaryKey: "TwakeGroup") as? String, !id.isEmpty else { return nil }
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id)
}
