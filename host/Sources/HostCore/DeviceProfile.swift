import Foundation

/// What the host lets pages see and do with one HID interface, derived from its report descriptor.
///
/// Collections Chromium protects (FIDO, and the Generic Desktop pointer, mouse, keyboard, keypad and
/// system control usages) vanish from `collections`, and their report ids are never permitted.
public struct DeviceProfile: Sendable, Equatable {
    /// Unprotected top-level collections, as pages see them.
    public let collections: [HIDCollectionInfo]
    public let usesReportIds: Bool
    private let permitted: Set<ReportKey>
    private let reportBits: [ReportKey: Int]

    public init(descriptor: [UInt8]) throws {
        let parsed = try ParsedDescriptor(descriptor)
        let (protected, open) = parsed.collections.partitioned(by: Self.isProtected)

        func keys(_ collections: [HIDCollectionInfo]) -> Set<ReportKey> {
            var keys: Set<ReportKey> = []
            for collection in collections {
                for kind in [ReportKind.input, .output, .feature] {
                    for report in collection.reports(kind) {
                        keys.insert(ReportKey(kind, UInt8(truncatingIfNeeded: report.reportId)))
                    }
                }
            }
            return keys
        }

        collections = open
        usesReportIds = parsed.usesReportIds
        permitted = keys(open).subtracting(keys(protected))
        reportBits = parsed.reportBits
    }

    /// A device with nothing left to talk to is not offered to pages at all.
    public var isListable: Bool { !permitted.isEmpty }

    /// Only report ids declared by an unprotected collection may be sent, requested, or delivered.
    public func permits(_ kind: ReportKind, _ reportId: UInt8) -> Bool {
        permitted.contains(ReportKey(kind, reportId))
    }

    /// Size in bytes of the largest report of `kind`, protected ones included, without the report id byte.
    public func maxReportBytes(_ kind: ReportKind) -> Int {
        reportBits.lazy.filter { $0.key.kind == kind }.map { ($0.value + 7) / 8 }.max() ?? 0
    }

    private static func isProtected(_ collection: HIDCollectionInfo) -> Bool {
        switch collection.usagePage {
        case 0xF1D0: true
        case 0x01: [0x01, 0x02, 0x06, 0x07, 0x80].contains(collection.usage)
        default: false
        }
    }
}

private extension Array {
    func partitioned(by predicate: (Element) -> Bool) -> (matching: [Element], rest: [Element]) {
        (filter(predicate), filter { !predicate($0) })
    }
}
