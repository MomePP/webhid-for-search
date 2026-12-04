import Testing
@testable import HostCore

// Byte-for-byte what the GoGo Board 7 firmware sends: TUD_HID_REPORT_DESC_GENERIC_INOUT(63) and
// TUD_HID_REPORT_DESC_KEYBOARD() from gogo-firmware/src/usb/gogo-usb-composite.cpp, expanded with TinyUSB's macros.
private let goGoRawHID: [UInt8] = [
    0x06, 0x00, 0xFF, 0x09, 0x01, 0xA1, 0x01,
    0x09, 0x02, 0x15, 0x00, 0x26, 0xFF, 0x00, 0x75, 0x08, 0x95, 0x3F, 0x81, 0x02,
    0x09, 0x03, 0x15, 0x00, 0x26, 0xFF, 0x00, 0x75, 0x08, 0x95, 0x3F, 0x91, 0x02,
    0xC0,
]

private let bootKeyboard: [UInt8] = [
    0x05, 0x01, 0x09, 0x06, 0xA1, 0x01,
    0x05, 0x07, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0x00, 0x25, 0x01, 0x95, 0x08, 0x75, 0x01, 0x81, 0x02,
    0x95, 0x01, 0x75, 0x08, 0x81, 0x01,
    0x05, 0x08, 0x19, 0x01, 0x29, 0x05, 0x95, 0x05, 0x75, 0x01, 0x91, 0x02,
    0x95, 0x01, 0x75, 0x03, 0x91, 0x01,
    0x05, 0x07, 0x19, 0x00, 0x2A, 0xFF, 0x00, 0x15, 0x00, 0x26, 0xFF, 0x00, 0x95, 0x06, 0x75, 0x08, 0x81, 0x00,
    0xC0,
]

private let keyboardPlusVendor: [UInt8] = {
    var keyboard = bootKeyboard
    keyboard.insert(contentsOf: [0x85, 0x01], at: 6)
    var vendor = goGoRawHID
    vendor.insert(contentsOf: [0x85, 0x02], at: 7)
    return keyboard + vendor
}()

@Suite struct DescriptorTests {
    @Test func goGoRawHIDIsOneVendorCollectionWithSixtyThreeByteReports() throws {
        let profile = try DeviceProfile(descriptor: goGoRawHID)

        #expect(profile.isListable)
        #expect(!profile.usesReportIds)
        let collection = try #require(profile.collections.first)
        #expect(profile.collections.count == 1)
        #expect(collection.usagePage == 0xFF00)
        #expect(collection.usage == 1)
        #expect(collection.type == 1)

        let input = try #require(collection.inputReports.first?.items.first)
        #expect(collection.inputReports.map(\.reportId) == [0])
        #expect(input.usages == [0xFF00_0002])
        #expect(input.reportSize == 8)
        #expect(input.reportCount == 63)
        #expect(input.logicalMinimum == 0 && input.logicalMaximum == 255)
        #expect(!input.isArray && input.isAbsolute && !input.isConstant)

        let output = try #require(collection.outputReports.first?.items.first)
        #expect(collection.outputReports.map(\.reportId) == [0])
        #expect(output.usages == [0xFF00_0003])
        #expect(output.reportSize == 8 && output.reportCount == 63)
        #expect(collection.featureReports.isEmpty)

        #expect(profile.maxPayloadBytes(.input) == 63)
        #expect(profile.maxPayloadBytes(.output) == 63)
        #expect(profile.maxPayloadBytes(.feature) == 0)
        #expect(profile.permits(.input, 0) && profile.permits(.output, 0))
        #expect(!profile.permits(.output, 1), "this device declares no report id 1")
        #expect(!profile.permits(.feature, 0))
    }

    @Test func keyboardPlusVendorKeepsOnlyTheVendorCollectionAndProtectsTheKeyboardReports() throws {
        let profile = try DeviceProfile(descriptor: keyboardPlusVendor)

        #expect(profile.isListable)
        #expect(profile.usesReportIds)
        #expect(profile.collections.map(\.usagePage) == [0xFF00])
        #expect(profile.collections.first?.inputReports.map(\.reportId) == [2])

        #expect(!profile.permits(.input, 1), "keyboard input")
        #expect(!profile.permits(.output, 1), "keyboard LEDs")
        #expect(profile.permits(.input, 2))
        #expect(profile.permits(.output, 2))
        #expect(!profile.permits(.output, 0), "report id 0 names no report once ids are in use")
        #expect(profile.maxPayloadBytes(.input) == 63)
    }

    @Test func aKeyboardAloneIsNotListable() throws {
        let profile = try DeviceProfile(descriptor: bootKeyboard)
        #expect(!profile.isListable)
        #expect(profile.collections.isEmpty)
        #expect(!profile.permits(.input, 0))
        #expect(!profile.permits(.output, 0))
    }

    @Test func mouseAndFIDOCollectionsAreProtectedToo() throws {
        let mouse: [UInt8] = [0x05, 0x01, 0x09, 0x02, 0xA1, 0x01, 0x75, 0x08, 0x95, 0x03, 0x81, 0x02, 0xC0]
        let fido: [UInt8] = [0x06, 0xD0, 0xF1, 0x09, 0x01, 0xA1, 0x01, 0x75, 0x08, 0x95, 0x40, 0x81, 0x02, 0xC0]
        let gamepad: [UInt8] = [0x05, 0x01, 0x09, 0x05, 0xA1, 0x01, 0x75, 0x08, 0x95, 0x02, 0x81, 0x02, 0xC0]
        #expect(try !DeviceProfile(descriptor: mouse).isListable)
        #expect(try !DeviceProfile(descriptor: fido).isListable)
        #expect(try DeviceProfile(descriptor: gamepad).isListable)
    }

    @Test func reportItemsCarryTheWebHIDFlagsAndRanges() throws {
        let keyboard = try ParsedDescriptor(bootKeyboard).collections[0]
        let inputs = try #require(keyboard.inputReports.first).items
        #expect(inputs.count == 3)

        let modifiers = inputs[0]
        #expect(modifiers.isRange)
        #expect(modifiers.usageMinimum == 0x0007_00E0 && modifiers.usageMaximum == 0x0007_00E7)
        #expect(modifiers.usages.isEmpty)
        #expect(modifiers.reportSize == 1 && modifiers.reportCount == 8)
        #expect(!modifiers.isArray && modifiers.isAbsolute)

        #expect(inputs[1].isConstant)
        #expect(inputs[2].isArray)
        #expect(inputs[2].logicalMaximum == 255)
        #expect(keyboard.outputReports.first?.items.count == 2)
    }

    @Test func pushAndPopRestoreTheGlobalState() throws {
        let descriptor: [UInt8] = [
            0x06, 0x00, 0xFF, 0x09, 0x01, 0xA1, 0x01,
            0x75, 0x08, 0x95, 0x02, 0xA4,
            0x75, 0x10, 0x95, 0x01, 0x09, 0x02, 0x81, 0x02,
            0xB4,
            0x09, 0x03, 0x81, 0x02,
            0xC0,
        ]
        let items = try #require(ParsedDescriptor(descriptor).collections.first?.inputReports.first).items
        #expect(items.map(\.reportSize) == [16, 8])
        #expect(items.map(\.reportCount) == [1, 2])
    }

    @Test func reportIdIsRestoredByPop() throws {
        let descriptor: [UInt8] = [
            0x06, 0x00, 0xFF, 0x09, 0x01, 0xA1, 0x01,
            0x75, 0x08, 0x95, 0x01,
            0x85, 0x01, 0xA4,
            0x85, 0x02, 0x09, 0x02, 0x81, 0x02,
            0xB4,
            0x09, 0x03, 0x81, 0x02,
            0xC0,
        ]
        let reports = try #require(ParsedDescriptor(descriptor).collections.first).inputReports
        let usagesById = Dictionary(uniqueKeysWithValues: reports.map { ($0.reportId, $0.items.flatMap(\.usages)) })
        #expect(usagesById == [2: [0xFF00_0002], 1: [0xFF00_0003]])
    }

    @Test func reportsAreVisibleFromEveryEnclosingCollectionAndNegativeLimitsAreSigned() throws {
        let descriptor: [UInt8] = [
            0x06, 0x00, 0xFF, 0x09, 0x01, 0xA1, 0x01,
            0x09, 0x02, 0xA1, 0x00,
            0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x01, 0x09, 0x03, 0x81, 0x02,
            0xC0,
            0xC0,
        ]
        let outer = try #require(ParsedDescriptor(descriptor).collections.first)
        let inner = try #require(outer.children.first)
        #expect(inner.usage == 2 && inner.type == 0)
        #expect(outer.inputReports == inner.inputReports)
        let item = try #require(inner.inputReports.first?.items.first)
        #expect(item.logicalMinimum == -127 && item.logicalMaximum == 127)
    }

    @Test func oversizeReportsAreCappedInsteadOfTrapping() throws {
        let descriptor: [UInt8] = [
            0x06, 0x00, 0xFF, 0x09, 0x01, 0xA1, 0x01,
            0x77, 0xFF, 0xFF, 0xFF, 0xFF, 0x97, 0xFF, 0xFF, 0xFF, 0xFF,
            0x09, 0x02, 0x81, 0x02, 0x81, 0x02,
            0x75, 0x08, 0x97, 0xA0, 0x86, 0x01, 0x00, 0x09, 0x03, 0x91, 0x02,
            0xC0,
        ]
        let profile = try DeviceProfile(descriptor: descriptor)
        #expect(profile.maxPayloadBytes(.input) == ParsedDescriptor.maxReportBytes, "2^32-1 bits times 2^32-1, twice")
        #expect(profile.maxPayloadBytes(.output) == ParsedDescriptor.maxReportBytes, "100000 bytes")
    }

    @Test func truncatedDescriptorIsRejected() {
        #expect(throws: DescriptorError.self) { try ParsedDescriptor([0x06, 0x00]) }
    }
}
