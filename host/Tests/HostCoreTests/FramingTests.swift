import Foundation
import Testing
@testable import HostCore

@Suite struct FramingTests {
    @Test func framesRoundTripWhateverTheReadSizes() throws {
        let payloads = [
            Data(#"{"id":1,"op":"list"}"#.utf8),
            Data(),
            Data(repeating: 0x61, count: 300),
        ]
        let stream = payloads.reduce(into: Data()) { $0.append(NativeMessaging.frame($1)) }

        for chunk in [1, 3, 7, stream.count] {
            var decoder = FrameDecoder()
            var decoded: [Data] = []
            for start in stride(from: 0, to: stream.count, by: chunk) {
                decoder.append(stream[start..<min(start + chunk, stream.count)])
                while let frame = try decoder.nextFrame() { decoded.append(frame) }
            }
            #expect(decoded == payloads, "chunk size \(chunk)")
        }
    }

    @Test func lengthPrefixIsLittleEndian() {
        let framed = NativeMessaging.frame(Data(repeating: 0, count: 0x012C))
        #expect(Array(framed.prefix(4)) == [0x2C, 0x01, 0x00, 0x00])
    }

    @Test func absurdLengthIsRejectedInsteadOfBuffered() {
        var decoder = FrameDecoder()
        decoder.append([0xFF, 0xFF, 0xFF, 0x7F])
        #expect(throws: FramingError.self) { try decoder.nextFrame() }
    }
}

@Suite struct ProtocolTests {
    @Test func decodesASendRequest() {
        let json = #"{"id":7,"op":"send","device":"1a2b","type":"output","reportId":0,"data":"AQID"}"#
        #expect(Incoming.decode(Data(json.utf8)) == .request(Request(
            id: 7,
            command: .send(device: "1a2b", kind: .output, reportId: 0, data: Data([1, 2, 3])))))
    }

    @Test func malformedRequestsKeepTheirIdSoTheyCanBeAnswered() {
        let noDevice = #"{"id":9,"op":"open"}"#
        let badReportId = #"{"id":10,"op":"receive","device":"x","reportId":300}"#
        let badOp = #"{"id":11,"op":"reboot"}"#
        for (json, id) in [(noDevice, 9), (badReportId, 10), (badOp, 11)] {
            guard case .invalid(let found, _) = Incoming.decode(Data(json.utf8)) else {
                Issue.record("\(json) decoded as a request")
                continue
            }
            #expect(found == id)
        }
        guard case .invalid(let found, _) = Incoming.decode(Data("not json".utf8)) else {
            Issue.record("garbage decoded as a request")
            return
        }
        #expect(found == nil)
    }

    @Test func repliesAndEventsHaveTheDocumentedShape() throws {
        func json(_ message: Outgoing) throws -> NSDictionary {
            try JSONSerialization.jsonObject(with: message.encoded()) as! NSDictionary
        }
        #expect(try json(.ok(id: 1)) == ["id": 1, "ok": true])
        #expect(try json(.report(id: 2, Data([0, 5, 6]))) == ["id": 2, "ok": true, "data": "AAUG"])
        #expect(try json(.failure(id: 3, HIDFailure(.notAllowed, "protected"))) == [
            "id": 3, "ok": false, "error": ["name": "NotAllowedError", "message": "protected"],
        ])
        #expect(try json(.removed(device: "1a")) == ["event": "removed", "device": "1a"])
        #expect(try json(.input(device: "1a", reportId: 4, data: Data([9]))) == [
            "event": "input", "device": "1a", "reportId": 4, "data": "CQ==",
        ])
    }
}
