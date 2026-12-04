import Foundation

/// Chrome native messaging framing: a 4-byte little-endian length, then that many bytes of UTF-8 JSON.
public enum NativeMessaging {
    /// Chrome caps host-to-browser messages at 1 MiB; requests are tiny, so a larger prefix means a corrupt stream.
    public static let maxIncomingBytes = 1 << 20

    public static func frame(_ payload: Data) -> Data {
        var length = UInt32(payload.count).littleEndian
        var framed = Data(bytes: &length, count: 4)
        framed.append(payload)
        return framed
    }
}

public struct FramingError: Error, Equatable {
    public let announcedLength: Int
}

/// Incremental decoder: feed it whatever `read(2)` returned, take frames out.
public struct FrameDecoder: Sendable {
    private var buffer: [UInt8] = []

    public init() {}

    public mutating func append(_ bytes: some Sequence<UInt8>) {
        buffer.append(contentsOf: bytes)
    }

    public mutating func nextFrame() throws -> Data? {
        guard buffer.count >= 4 else { return nil }
        let length = Int(UInt32(buffer[0]) | UInt32(buffer[1]) << 8 | UInt32(buffer[2]) << 16 | UInt32(buffer[3]) << 24)
        guard length <= NativeMessaging.maxIncomingBytes else { throw FramingError(announcedLength: length) }
        guard buffer.count >= 4 + length else { return nil }
        let payload = Data(buffer[4..<4 + length])
        buffer.removeFirst(4 + length)
        return payload
    }
}
