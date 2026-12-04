import Foundation
import HostCore

final class StdoutWriter: Sendable {
    private let queue = DispatchQueue(label: "webhid.stdout")

    func send(_ message: Outgoing) {
        queue.async {
            guard let payload = try? message.encoded() else { return }
            Self.writeAll(NativeMessaging.frame(payload))
        }
    }

    func flush() {
        queue.sync {}
    }

    private static func writeAll(_ data: Data) {
        data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count {
                let written = write(STDOUT_FILENO, bytes.baseAddress! + offset, bytes.count - offset)
                if written < 0 {
                    if errno == EINTR { continue }
                    exit(0)
                }
                offset += written
            }
        }
    }
}

enum Stdin {
    static func readFrames(onFrame: @escaping @Sendable (Data) -> Void, onEnd: @escaping @Sendable () -> Void) {
        let thread = Thread {
            var decoder = FrameDecoder()
            var buffer = [UInt8](repeating: 0, count: 64 * 1024)
            reading: while true {
                let count = buffer.withUnsafeMutableBytes { read(STDIN_FILENO, $0.baseAddress, $0.count) }
                if count < 0 {
                    if errno == EINTR { continue }
                    break
                }
                if count == 0 { break }
                decoder.append(buffer[0..<count])
                do {
                    while let frame = try decoder.nextFrame() { onFrame(frame) }
                } catch {
                    break reading
                }
            }
            onEnd()
        }
        thread.name = "webhid.stdin"
        thread.start()
    }
}
