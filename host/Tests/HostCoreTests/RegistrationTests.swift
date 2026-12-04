import Foundation
import Testing
@testable import HostCore

@Suite struct RegistrationTests {
    @Test func extensionIDMatchesTheOneSearchAssigned() {
        let id = Registration.extensionID(forRealPath: "/Users/momeppkt/Developer/webhid-for-search-wt/extension")
        #expect(id == "bgladmogeehiafnobckalbgflgmedlhh")
    }

    @Test func manifestNamesTheHostAndAllowsOnlyTheExtension() throws {
        let data = try Registration.manifest(hostPath: "/opt/homebrew/bin/webhid-for-search-host", extensionID: "abc")
        let json = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(json["name"] as? String == "dev.momepp.webhid_for_search")
        #expect(json["description"] as? String == "WebHID for Search")
        #expect(json["path"] as? String == "/opt/homebrew/bin/webhid-for-search-host")
        #expect(json["type"] as? String == "stdio")
        #expect(json["allowed_origins"] as? [String] == ["chrome-extension://abc/"])
        #expect(json.count == 5)
    }

    @Test func registerDerivesTheIDFromTheRealPathBehindASymlink() throws {
        let sandbox = try makeSandbox()
        defer { try? FileManager.default.removeItem(atPath: sandbox) }
        let real = sandbox + "/elsewhere/extension"
        let home = sandbox + "/home"
        let link = Registration.extensionFolder(home: home)
        let fm = FileManager.default
        try fm.createDirectory(atPath: real, withIntermediateDirectories: true)
        try fm.createDirectory(atPath: (link as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try fm.createSymbolicLink(atPath: link, withDestinationPath: real)

        let done = try Registration.register(home: home, hostPath: "/opt/homebrew/bin/webhid-for-search-host")

        let expected = Registration.extensionID(forRealPath: real)
        #expect(done.extensionID == expected)
        #expect(done.extensionID != Registration.extensionID(forRealPath: link))
        #expect(done.manifestPath == home + "/Library/Application Support/Chromium/NativeMessagingHosts/dev.momepp.webhid_for_search.json")
        let json = try #require(
            JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: done.manifestPath))) as? [String: Any])
        #expect(json["allowed_origins"] as? [String] == ["chrome-extension://\(expected)/"])
        #expect(json["path"] as? String == "/opt/homebrew/bin/webhid-for-search-host")
    }

    @Test func registerFailsWithoutTheExtensionFolderAndWritesNothing() throws {
        let sandbox = try makeSandbox()
        defer { try? FileManager.default.removeItem(atPath: sandbox) }
        #expect(throws: Registration.Failure.self) {
            try Registration.register(home: sandbox, hostPath: "/x")
        }
        #expect(!FileManager.default.fileExists(atPath: Registration.manifestPath(home: sandbox)))
    }

    @Test func unregisterRemovesTheManifestAndToleratesNone() throws {
        let sandbox = try makeSandbox()
        defer { try? FileManager.default.removeItem(atPath: sandbox) }
        try FileManager.default.createDirectory(
            atPath: Registration.extensionFolder(home: sandbox), withIntermediateDirectories: true)
        try Registration.register(home: sandbox, hostPath: "/x")

        #expect(try Registration.unregister(home: sandbox))
        #expect(!FileManager.default.fileExists(atPath: Registration.manifestPath(home: sandbox)))
        #expect(try !Registration.unregister(home: sandbox))
    }

    @Test func unregisterRemovesTheFoldersItCreated() throws {
        let sandbox = try makeSandbox()
        defer { try? FileManager.default.removeItem(atPath: sandbox) }
        try FileManager.default.createDirectory(
            atPath: Registration.extensionFolder(home: sandbox), withIntermediateDirectories: true)
        try Registration.register(home: sandbox, hostPath: "/x")

        try Registration.unregister(home: sandbox)
        #expect(!FileManager.default.fileExists(atPath: sandbox + "/Library/Application Support/Chromium"))
    }

    @Test func unregisterKeepsChromiumWhenItHoldsAnotherEntry() throws {
        let sandbox = try makeSandbox()
        defer { try? FileManager.default.removeItem(atPath: sandbox) }
        let fm = FileManager.default
        try fm.createDirectory(atPath: Registration.extensionFolder(home: sandbox), withIntermediateDirectories: true)
        try Registration.register(home: sandbox, hostPath: "/x")
        let chromium = sandbox + "/Library/Application Support/Chromium"
        try fm.createDirectory(atPath: chromium + "/Crashpad", withIntermediateDirectories: true)

        try Registration.unregister(home: sandbox)
        #expect(!fm.fileExists(atPath: chromium + "/NativeMessagingHosts"))
        #expect(fm.fileExists(atPath: chromium + "/Crashpad"))
    }

    @Test func invocationPathKeepsSymlinksAndMakesRelativePathsAbsolute() {
        #expect(Registration.invocationPath(argv0: "/opt/homebrew/bin/h", cwd: "/w", searchPath: "") == "/opt/homebrew/bin/h")
        #expect(Registration.invocationPath(argv0: "./bin/h", cwd: "/w/x", searchPath: "") == "/w/x/bin/h")
        #expect(Registration.invocationPath(argv0: "definitely-not-a-program", cwd: "/w", searchPath: "/usr/bin:/bin") == nil)
        #expect(Registration.invocationPath(argv0: "ls", cwd: "/w", searchPath: "/nope:/bin") == "/bin/ls")
    }

    /// A temp folder given by its real path, so expected ids do not depend on `/var` being a link.
    private func makeSandbox() throws -> String {
        let made = NSTemporaryDirectory() + "webhid-reg-" + UUID().uuidString
        try FileManager.default.createDirectory(atPath: made, withIntermediateDirectories: true)
        return try #require(Registration.realPath(made))
    }
}
