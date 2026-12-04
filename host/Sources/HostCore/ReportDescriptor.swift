import Foundation

public struct ReportKey: Hashable, Sendable {
    public let kind: ReportKind
    public let id: UInt8

    public init(_ kind: ReportKind, _ id: UInt8) {
        self.kind = kind
        self.id = id
    }
}

public enum DescriptorError: Error, Equatable {
    case truncatedItem(offset: Int)
}

/// A HID report descriptor parsed the way https://wicg.github.io/webhid/ (parse the report descriptor) describes.
public struct ParsedDescriptor: Sendable, Equatable {
    /// Top-level collections. A report belongs to every collection it is nested in.
    public let collections: [HIDCollectionInfo]
    public let usesReportIds: Bool
    /// Total payload bits per report, for sizing buffers.
    public let reportBits: [ReportKey: Int]

    public init(_ bytes: [UInt8]) throws {
        var parser = Parser()
        for item in try ShortItem.items(in: bytes) {
            parser.consume(item)
        }
        (collections, usesReportIds, reportBits) = parser.finish()
    }
}

private struct ShortItem {
    enum Kind: UInt8 { case main = 0, global, local, reserved }

    let kind: Kind
    let tag: UInt8
    let size: Int
    let data: UInt32

    var signed: Int {
        switch size {
        case 1: Int(Int8(truncatingIfNeeded: data))
        case 2: Int(Int16(truncatingIfNeeded: data))
        case 4: Int(Int32(bitPattern: data))
        default: 0
        }
    }

    static func items(in bytes: [UInt8]) throws -> [ShortItem] {
        var items: [ShortItem] = []
        var offset = 0
        while offset < bytes.count {
            let prefix = bytes[offset]
            if prefix == 0xFE {
                // Long items have no defined tags; skip them.
                guard offset + 2 < bytes.count, offset + 3 + Int(bytes[offset + 1]) <= bytes.count else {
                    throw DescriptorError.truncatedItem(offset: offset)
                }
                offset += 3 + Int(bytes[offset + 1])
                continue
            }
            let size = prefix & 0b11 == 3 ? 4 : Int(prefix & 0b11)
            guard offset + 1 + size <= bytes.count else { throw DescriptorError.truncatedItem(offset: offset) }
            var data: UInt32 = 0
            for index in 0..<size {
                data |= UInt32(bytes[offset + 1 + index]) << (8 * UInt32(index))
            }
            items.append(ShortItem(kind: Kind(rawValue: prefix >> 2 & 0b11)!, tag: prefix >> 4, size: size, data: data))
            offset += 1 + size
        }
        return items
    }
}

private struct UnitState {
    var system = HIDUnitSystem.none
    var length = 0, mass = 0, time = 0, temperature = 0, current = 0, luminousIntensity = 0

    init() {}

    init(data: UInt32) {
        func nibble(_ index: UInt32) -> Int {
            let value = Int(data >> (4 * index) & 0xF)
            return value >= 8 ? value - 16 : value
        }
        switch nibble(0) {
        case 0: system = .none
        case 1: system = .siLinear
        case 2: system = .siRotation
        case 3: system = .englishLinear
        case 4: system = .englishRotation
        case -1: system = .vendorDefined
        default: system = .reserved
        }
        (length, mass, time, temperature, current, luminousIntensity) = (nibble(1), nibble(2), nibble(3), nibble(4), nibble(5), nibble(6))
    }
}

/// What Push and Pop save and restore. The report id is deliberately not in here: Push/Pop leave it alone.
private struct GlobalState {
    var usagePage: UInt32 = 0
    var logicalMinimum = 0
    var logicalMaximum = 0
    var physicalMinimum = 0
    var physicalMaximum = 0
    var unitExponent = 0
    var unit = UnitState()
    var reportSize = 0
    var reportCount = 0
}

/// Cleared after every main item.
private struct LocalState {
    var usages: [UInt32] = []
    var usageMinimum: UInt32?
    var usageMaximum: UInt32?
}

private struct Parser {
    private var globals = [GlobalState()]
    private var reportId: UInt8 = 0
    private var usesReportIds = false
    private var local = LocalState()
    private var ancestors: [HIDCollectionInfo] = []
    private var topLevel: [HIDCollectionInfo] = []
    private var reportBits: [ReportKey: Int] = [:]

    private var global: GlobalState {
        get { globals[globals.count - 1] }
        set { globals[globals.count - 1] = newValue }
    }

    mutating func consume(_ item: ShortItem) {
        switch item.kind {
        case .main:
            consumeMain(item)
            local = LocalState()
        case .global:
            consumeGlobal(item)
        case .local:
            consumeLocal(item)
        case .reserved:
            break
        }
    }

    mutating func finish() -> ([HIDCollectionInfo], Bool, [ReportKey: Int]) {
        while !ancestors.isEmpty { closeCollection() }
        return (topLevel, usesReportIds, reportBits)
    }

    private mutating func consumeMain(_ item: ShortItem) {
        switch item.tag {
        case 0x8: addReportItem(item, kind: .input)
        case 0x9: addReportItem(item, kind: .output)
        case 0xB: addReportItem(item, kind: .feature)
        case 0xA: openCollection(type: Int(item.data & 0xFF))
        case 0xC: closeCollection()
        default: break
        }
    }

    private mutating func consumeGlobal(_ item: ShortItem) {
        switch item.tag {
        case 0x0: global.usagePage = item.data & 0xFFFF
        case 0x1: global.logicalMinimum = item.signed
        case 0x2:
            // A maximum above a non-negative minimum is unsigned: `25 FF` after `15 00` is 255.
            global.logicalMaximum = global.logicalMinimum >= 0 ? Int(item.data) : item.signed
        case 0x3: global.physicalMinimum = item.signed
        case 0x4: global.physicalMaximum = global.physicalMinimum >= 0 ? Int(item.data) : item.signed
        case 0x5:
            let exponent = Int(item.data & 0xF)
            global.unitExponent = exponent >= 8 ? exponent - 16 : exponent
        case 0x6: global.unit = UnitState(data: item.data)
        case 0x7: global.reportSize = Int(item.data)
        case 0x8:
            reportId = UInt8(truncatingIfNeeded: item.data)
            usesReportIds = true
        case 0x9: global.reportCount = Int(item.data)
        case 0xA: globals.append(global)
        case 0xB: if globals.count > 1 { globals.removeLast() }
        default: break
        }
    }

    private mutating func consumeLocal(_ item: ShortItem) {
        // One- and two-byte usages take the usage page in force now; four-byte ones carry their own.
        let usage = item.size == 4 ? item.data : global.usagePage << 16 | item.data & 0xFFFF
        switch item.tag {
        case 0x0: local.usages.append(usage)
        case 0x1: local.usageMinimum = usage
        case 0x2: local.usageMaximum = usage
        default: break
        }
    }

    private mutating func openCollection(type: Int) {
        let usage = local.usages.first
        ancestors.append(HIDCollectionInfo(
            usagePage: Int(usage.map { $0 >> 16 } ?? global.usagePage),
            usage: Int((usage ?? 0) & 0xFFFF),
            type: type))
    }

    private mutating func closeCollection() {
        guard let closed = ancestors.popLast() else { return }
        if ancestors.isEmpty {
            topLevel.append(closed)
        } else {
            ancestors[ancestors.count - 1].children.append(closed)
        }
    }

    private mutating func addReportItem(_ item: ShortItem, kind: ReportKind) {
        let reportItem = makeReportItem(flags: item.data)
        for index in ancestors.indices {
            ancestors[index].append(reportItem, kind: kind, reportId: Int(reportId))
        }
        reportBits[ReportKey(kind, reportId), default: 0] += global.reportSize * global.reportCount
    }

    private func makeReportItem(flags: UInt32) -> HIDReportItem {
        func bit(_ index: UInt32) -> Bool { flags >> index & 1 == 1 }
        var item = HIDReportItem()
        item.isConstant = bit(0)
        item.isArray = !bit(1)
        item.isAbsolute = !bit(2)
        item.wrap = bit(3)
        item.isLinear = !bit(4)
        item.hasPreferredState = !bit(5)
        item.hasNull = bit(6)
        item.isVolatile = bit(7)
        item.isBufferedBytes = bit(8)
        item.usages = local.usages
        item.reportSize = global.reportSize
        item.reportCount = global.reportCount
        item.unitExponent = global.unitExponent
        item.unitSystem = global.unit.system
        item.unitFactorLengthExponent = global.unit.length
        item.unitFactorMassExponent = global.unit.mass
        item.unitFactorTimeExponent = global.unit.time
        item.unitFactorTemperatureExponent = global.unit.temperature
        item.unitFactorCurrentExponent = global.unit.current
        item.unitFactorLuminousIntensityExponent = global.unit.luminousIntensity
        item.logicalMinimum = global.logicalMinimum
        item.logicalMaximum = global.logicalMaximum
        item.physicalMinimum = global.physicalMinimum
        item.physicalMaximum = global.physicalMaximum
        if let minimum = local.usageMinimum, let maximum = local.usageMaximum, minimum <= maximum {
            item.isRange = true
            item.usageMinimum = minimum
            item.usageMaximum = maximum
        }
        return item
    }
}
