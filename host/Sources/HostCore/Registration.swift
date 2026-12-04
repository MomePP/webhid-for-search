import CryptoKit
import Foundation

/// What `--register` and `--unregister` do: tell Search's native messaging where the host is and which
/// extension may talk to it. Everything takes the home folder as a parameter so tests never touch the real one.
public enum Registration {
    public static let hostName = "dev.momepp.webhid_for_search"

    public enum Failure: Error, CustomStringConvertible {
        case extensionFolderMissing(String)

        public var description: String {
            switch self {
            case .extensionFolderMissing(let path):
                return "extension folder not found: \(path)"
            }
        }
    }

    public static func extensionFolder(home: String) -> String {
        home + "/Library/Application Support/WebHID for Search/extension"
    }

    public static func manifestPath(home: String) -> String {
        chromiumFolder(home: home) + "/NativeMessagingHosts/\(hostName).json"
    }

    /// Search reads `Chromium/NativeMessagingHosts` as well as Chrome's folder. Homebrew's cask sandbox cannot
    /// create `Google/Chrome`, and this leaves Chrome's own folder untouched.
    static func chromiumFolder(home: String) -> String {
        home + "/Library/Application Support/Chromium"
    }

    /// Search's id for an unpacked extension: SHA-256 of the folder's real path, first 16 bytes, each byte as
    /// two nibbles (high first), each nibble `n` as the letter `a`+n.
    public static func extensionID(forRealPath path: String) -> String {
        let letters = Array("abcdefghijklmnop".utf8)
        var id: [UInt8] = []
        for byte in SHA256.hash(data: Data(path.utf8)).prefix(16) {
            id.append(letters[Int(byte >> 4)])
            id.append(letters[Int(byte & 0x0F)])
        }
        return String(decoding: id, as: UTF8.self)
    }

    /// `realpath(3)`: every symlink resolved. Nil when the path does not exist.
    public static func realPath(_ path: String) -> String? {
        guard let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    public static func manifest(hostPath: String, extensionID: String) throws -> Data {
        let manifest: [String: Any] = [
            "name": hostName,
            "description": "WebHID for Search",
            "path": hostPath,
            "type": "stdio",
            "allowed_origins": ["chrome-extension://\(extensionID)/"],
        ]
        return try JSONSerialization.data(
            withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    }

    /// Writes the manifest for the extension installed under `home`. `hostPath` is recorded as given.
    @discardableResult
    public static func register(home: String, hostPath: String) throws -> (manifestPath: String, extensionID: String) {
        let folder = extensionFolder(home: home)
        guard let real = realPath(folder) else { throw Failure.extensionFolderMissing(folder) }
        let id = extensionID(forRealPath: real)
        let path = manifestPath(home: home)
        try FileManager.default.createDirectory(
            atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try manifest(hostPath: hostPath, extensionID: id).write(to: URL(fileURLWithPath: path), options: .atomic)
        return (path, id)
    }

    /// Removes the manifest, then `NativeMessagingHosts` and `Chromium` if each is left empty.
    /// Returns whether there was a manifest.
    @discardableResult
    public static func unregister(home: String) throws -> Bool {
        let path = manifestPath(home: home)
        guard FileManager.default.fileExists(atPath: path) else { return false }
        try FileManager.default.removeItem(atPath: path)
        let hosts = (path as NSString).deletingLastPathComponent
        if rmdir(hosts) == 0 { rmdir(chromiumFolder(home: home)) }
        return true
    }

    /// The program's own path as invoked, made absolute without resolving symlinks, so a Homebrew
    /// `bin/` link is recorded rather than the Caskroom version folder it points into.
    public static func invocationPath(argv0: String, cwd: String, searchPath: String) -> String? {
        if argv0.hasPrefix("/") { return argv0 }
        if argv0.contains("/") {
            let parts = (cwd + "/" + argv0).split(separator: "/").filter { $0 != "." }
            return "/" + parts.joined(separator: "/")
        }
        for dir in searchPath.split(separator: ":") {
            let candidate = (dir.hasPrefix("/") ? String(dir) : cwd + "/" + dir) + "/" + argv0
            if FileManager.default.isExecutableFile(atPath: candidate) { return candidate }
        }
        return nil
    }
}
