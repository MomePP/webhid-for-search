import Foundation
import HostCore

signal(SIGPIPE, SIG_IGN)

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

if CommandLine.arguments.count > 1, ["--register", "--unregister"].contains(CommandLine.arguments[1]) {
    // Homebrew runs cask steps with HOME inside its sandbox; the account's real home is in the user database.
    guard let account = getpwuid(getuid()), let dir = account.pointee.pw_dir else { fail("cannot find the home folder") }
    let home = String(cString: dir)
    do {
        if CommandLine.arguments[1] == "--register" {
            guard let hostPath = Registration.invocationPathKeepingSymlinks(
                argv0: CommandLine.arguments[0],
                cwd: FileManager.default.currentDirectoryPath,
                searchPath: ProcessInfo.processInfo.environment["PATH"] ?? "")
            else { fail("cannot work out the host's own path from \(CommandLine.arguments[0])") }
            let done = try Registration.register(home: home, hostPath: hostPath)
            print("Wrote \(done.manifestPath)\n  extension id \(done.extensionID)\n  host path \(hostPath)")
        } else if try Registration.unregister(home: home) {
            print("Removed \(Registration.manifestPath(home: home))")
        }
    } catch {
        fail("\(error)")
    }
    exit(0)
}

let output = StdoutWriter()
let host = HIDHost(output: output)
host.start()

Stdin.readFrames(
    onFrame: { frame in
        DispatchQueue.main.async { MainActor.assumeIsolated { host.handle(frame) } }
    },
    onEnd: {
        DispatchQueue.main.async {
            MainActor.assumeIsolated { host.shutdown() }
            output.flush()
            exit(0)
        }
    })

CFRunLoopRun()
