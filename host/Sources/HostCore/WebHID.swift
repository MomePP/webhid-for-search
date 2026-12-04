import Foundation

public enum ReportKind: String, Codable, Sendable, Hashable {
    case input, output, feature
}

public enum HIDUnitSystem: String, Codable, Sendable {
    case none
    case siLinear = "si-linear"
    case siRotation = "si-rotation"
    case englishLinear = "english-linear"
    case englishRotation = "english-rotation"
    case vendorDefined = "vendor-defined"
    case reserved
}

/// WebHID `HIDReportItem`, field for field. `strings` stays empty: resolving string indices needs USB string descriptors.
public struct HIDReportItem: Codable, Sendable, Equatable {
    public var isAbsolute = false
    public var isArray = false
    public var isBufferedBytes = false
    public var isConstant = false
    public var isLinear = false
    public var isRange = false
    public var isVolatile = false
    public var hasNull = false
    public var hasPreferredState = false
    public var wrap = false
    public var usages: [UInt32] = []
    public var usageMinimum: UInt32 = 0
    public var usageMaximum: UInt32 = 0
    public var reportSize = 0
    public var reportCount = 0
    public var unitExponent = 0
    public var unitSystem = HIDUnitSystem.none
    public var unitFactorLengthExponent = 0
    public var unitFactorMassExponent = 0
    public var unitFactorTimeExponent = 0
    public var unitFactorTemperatureExponent = 0
    public var unitFactorCurrentExponent = 0
    public var unitFactorLuminousIntensityExponent = 0
    public var logicalMinimum = 0
    public var logicalMaximum = 0
    public var physicalMinimum = 0
    public var physicalMaximum = 0
    public var strings: [String] = []

    public init() {}
}

public struct HIDReportInfo: Codable, Sendable, Equatable {
    public var reportId: Int
    public var items: [HIDReportItem]

    public init(reportId: Int, items: [HIDReportItem] = []) {
        self.reportId = reportId
        self.items = items
    }
}

public struct HIDCollectionInfo: Codable, Sendable, Equatable {
    public var usagePage: Int
    public var usage: Int
    public var type: Int
    public var children: [HIDCollectionInfo] = []
    public var inputReports: [HIDReportInfo] = []
    public var outputReports: [HIDReportInfo] = []
    public var featureReports: [HIDReportInfo] = []

    public init(usagePage: Int, usage: Int, type: Int) {
        self.usagePage = usagePage
        self.usage = usage
        self.type = type
    }

    public func reports(_ kind: ReportKind) -> [HIDReportInfo] {
        switch kind {
        case .input: inputReports
        case .output: outputReports
        case .feature: featureReports
        }
    }

    mutating func append(_ item: HIDReportItem, kind: ReportKind, reportId: Int) {
        switch kind {
        case .input: Self.append(item, reportId: reportId, to: &inputReports)
        case .output: Self.append(item, reportId: reportId, to: &outputReports)
        case .feature: Self.append(item, reportId: reportId, to: &featureReports)
        }
    }

    private static func append(_ item: HIDReportItem, reportId: Int, to reports: inout [HIDReportInfo]) {
        if let index = reports.firstIndex(where: { $0.reportId == reportId }) {
            reports[index].items.append(item)
        } else {
            reports.append(HIDReportInfo(reportId: reportId, items: [item]))
        }
    }
}

/// A device as the worker sees it. `serialNumber` identifies remembered grants and never reaches pages.
public struct DeviceInfo: Codable, Sendable, Equatable {
    public var id: String
    public var vendorId: Int
    public var productId: Int
    public var productName: String
    public var serialNumber: String
    public var collections: [HIDCollectionInfo]

    public init(id: String, vendorId: Int, productId: Int, productName: String, serialNumber: String, collections: [HIDCollectionInfo]) {
        self.id = id
        self.vendorId = vendorId
        self.productId = productId
        self.productName = productName
        self.serialNumber = serialNumber
        self.collections = collections
    }
}
