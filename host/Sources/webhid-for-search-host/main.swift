import Foundation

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
