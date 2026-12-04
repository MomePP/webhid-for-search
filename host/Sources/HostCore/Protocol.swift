import Foundation

/// DOMException names the worker maps one to one onto rejections.
public struct HIDFailure: Error, Sendable, Equatable, Encodable {
    public enum Name: String, Sendable, Encodable {
        case notFound = "NotFoundError"
        case invalidState = "InvalidStateError"
        case notAllowed = "NotAllowedError"
        case network = "NetworkError"
    }

    public let name: Name
    public let message: String

    public init(_ name: Name, _ message: String) {
        self.name = name
        self.message = message
    }
}

public enum Command: Sendable, Equatable {
    case list
    case open(device: String)
    case close(device: String)
    case send(device: String, kind: ReportKind, reportId: UInt8, data: Data)
    case receive(device: String, reportId: UInt8)
}

public struct Request: Sendable, Equatable {
    public let id: Int
    public let command: Command
}

public enum Incoming: Sendable, Equatable {
    case request(Request)
    /// `id` is nil when not even that could be read; there is nobody to answer then.
    case invalid(id: Int?, reason: String)

    public static func decode(_ payload: Data) -> Incoming {
        let decoder = JSONDecoder()
        guard let wire = try? decoder.decode(Wire.self, from: payload) else {
            let id = (try? decoder.decode(IdOnly.self, from: payload))?.id
            return .invalid(id: id, reason: "unreadable request")
        }
        do {
            return .request(Request(id: wire.id, command: try wire.command()))
        } catch let error as Malformed {
            return .invalid(id: wire.id, reason: error.reason)
        } catch {
            return .invalid(id: wire.id, reason: "\(error)")
        }
    }

    private struct IdOnly: Decodable { let id: Int }

    private struct Malformed: Error { let reason: String }

    private struct Wire: Decodable {
        let id: Int
        let op: String
        let device: String?
        let type: String?
        let reportId: Int?
        let data: Data?

        func command() throws -> Command {
            switch op {
            case "list":
                return .list
            case "open":
                return .open(device: try need(device, "device"))
            case "close":
                return .close(device: try need(device, "device"))
            case "send":
                let kind: ReportKind
                switch type {
                case "output": kind = .output
                case "feature": kind = .feature
                default: throw Malformed(reason: "send needs type output or feature")
                }
                return .send(device: try need(device, "device"), kind: kind, reportId: try reportIdByte(), data: try need(data, "data"))
            case "receive":
                return .receive(device: try need(device, "device"), reportId: try reportIdByte())
            default:
                throw Malformed(reason: "unknown op \(op)")
            }
        }

        private func need<T>(_ value: T?, _ field: String) throws -> T {
            guard let value else { throw Malformed(reason: "\(op) needs \(field)") }
            return value
        }

        private func reportIdByte() throws -> UInt8 {
            guard let reportId, let byte = UInt8(exactly: reportId) else { throw Malformed(reason: "\(op) needs reportId 0...255") }
            return byte
        }
    }
}

/// Everything the host writes to stdout: replies carry the request id, events do not.
public enum Outgoing: Sendable, Equatable, Encodable {
    case ok(id: Int)
    case devices(id: Int, [DeviceInfo])
    case report(id: Int, Data)
    case failure(id: Int, HIDFailure)
    case added(DeviceInfo)
    case removed(device: String)
    case input(device: String, reportId: UInt8, data: Data)

    private enum Keys: String, CodingKey {
        case id, ok, event, devices, device, reportId, data, error
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .ok(let id):
            try c.encode(id, forKey: .id)
            try c.encode(true, forKey: .ok)
        case .devices(let id, let devices):
            try c.encode(id, forKey: .id)
            try c.encode(true, forKey: .ok)
            try c.encode(devices, forKey: .devices)
        case .report(let id, let data):
            try c.encode(id, forKey: .id)
            try c.encode(true, forKey: .ok)
            try c.encode(data, forKey: .data)
        case .failure(let id, let failure):
            try c.encode(id, forKey: .id)
            try c.encode(false, forKey: .ok)
            try c.encode(failure, forKey: .error)
        case .added(let device):
            try c.encode("added", forKey: .event)
            try c.encode(device, forKey: .device)
        case .removed(let device):
            try c.encode("removed", forKey: .event)
            try c.encode(device, forKey: .device)
        case .input(let device, let reportId, let data):
            try c.encode("input", forKey: .event)
            try c.encode(device, forKey: .device)
            try c.encode(reportId, forKey: .reportId)
            try c.encode(data, forKey: .data)
        }
    }

    public func encoded() throws -> Data {
        try JSONEncoder().encode(self)
    }
}
