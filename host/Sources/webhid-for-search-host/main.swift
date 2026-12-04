import Foundation

// Search starts the host with the caller origin as argv[1]; the extension id is already enforced by the manifest.
signal(SIGPIPE, SIG_IGN)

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
