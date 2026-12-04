import Foundation
import HostCore
import IOKit
import IOKit.hid

/// Owns every IOKit object. Everything here runs on the main thread: the manager and the open devices are
/// scheduled on the main run loop, and requests from the stdin thread are hopped onto it.
@MainActor
final class HIDHost {
    private let output: StdoutWriter
    private var manager: IOHIDManager?
    private var devices: [String: Device] = [:]

    init(output: StdoutWriter) {
        self.output = output
    }

    // MARK: Enumeration

    func start() {
        let manager = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
        IOHIDManagerSetDeviceMatching(manager, nil)
        let context = Unmanaged.passUnretained(self).toOpaque()
        IOHIDManagerRegisterDeviceMatchingCallback(manager, { context, _, _, hid in
            guard let context else { return }
            let host = Unmanaged<HIDHost>.fromOpaque(context).takeUnretainedValue()
            MainActor.assumeIsolated { host.attach(hid, announce: true) }
        }, context)
        IOHIDManagerRegisterDeviceRemovalCallback(manager, { context, _, _, hid in
            guard let context else { return }
            let host = Unmanaged<HIDHost>.fromOpaque(context).takeUnretainedValue()
            MainActor.assumeIsolated { host.detach(hid) }
        }, context)
        IOHIDManagerScheduleWithRunLoop(manager, CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue)
        self.manager = manager

        // The matching callback reports devices already present on the first run loop turn, which a `list`
        // already queued behind us would beat. Seeding now makes that `list` complete.
        for hid in (IOHIDManagerCopyDevices(manager) as? Set<IOHIDDevice>) ?? [] {
            attach(hid, announce: false)
        }
    }

    func shutdown() {
        for device in devices.values { close(device) }
        if let manager {
            IOHIDManagerUnscheduleFromRunLoop(manager, CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue)
        }
    }

    /// Devices present at startup are not announced: the worker learns them from its first `list`.
    private func attach(_ hid: IOHIDDevice, announce: Bool) {
        guard let entryID = Self.registryEntryID(of: hid) else { return }
        let id = String(entryID, radix: 16)
        guard devices[id] == nil,
              let descriptor = Self.property(hid, kIOHIDReportDescriptorKey) as Data?,
              let profile = try? DeviceProfile(descriptor: Array(descriptor)),
              profile.isListable
        else { return }

        let info = DeviceInfo(
            id: id,
            vendorId: Self.property(hid, kIOHIDVendorIDKey) as Int? ?? 0,
            productId: Self.property(hid, kIOHIDProductIDKey) as Int? ?? 0,
            productName: Self.property(hid, kIOHIDProductKey) as String? ?? "",
            serialNumber: Self.property(hid, kIOHIDSerialNumberKey) as String? ?? "",
            collections: profile.collections)
        devices[id] = Device(entryID: entryID, hid: hid, info: info, profile: profile, output: output)
        if announce { output.send(.added(info)) }
    }

    private func detach(_ hid: IOHIDDevice) {
        guard let device = devices.values.first(where: { $0.hid === hid }) else { return }
        close(device)
        devices[device.info.id] = nil
        output.send(.removed(device: device.info.id))
    }

    // MARK: Requests

    func handle(_ payload: Data) {
        switch Incoming.decode(payload) {
        case .invalid(let id, let reason):
            if let id { output.send(.failure(id: id, HIDFailure(.network, "malformed request: \(reason)"))) }
        case .request(let request):
            do {
                output.send(try run(request))
            } catch let failure as HIDFailure {
                output.send(.failure(id: request.id, failure))
            } catch {
                output.send(.failure(id: request.id, HIDFailure(.network, "\(error)")))
            }
        }
    }

    private func run(_ request: Request) throws -> Outgoing {
        let id = request.id
        switch request.command {
        case .list:
            return .devices(id: id, devices.values.sorted { $0.entryID < $1.entryID }.map(\.info))
        case .open(let deviceID):
            try open(try device(deviceID))
            return .ok(id: id)
        case .close(let deviceID):
            close(try device(deviceID))
            return .ok(id: id)
        case .send(let deviceID, let kind, let reportId, let data):
            try send(try device(deviceID), kind: kind, reportId: reportId, data: data)
            return .ok(id: id)
        case .receive(let deviceID, let reportId):
            return .report(id: id, try receiveFeature(try device(deviceID), reportId: reportId))
        }
    }

    private func device(_ id: String) throws -> Device {
        guard let device = devices[id] else { throw HIDFailure(.notFound, "no HID device \(id)") }
        return device
    }

    private func open(_ device: Device) throws {
        guard device.input == nil else { return }
        let result = IOHIDDeviceOpen(device.hid, IOOptionBits(kIOHIDOptionsTypeNone))
        guard result == kIOReturnSuccess else { throw Self.failure(result, "open") }

        // With report ids the callback buffer starts with the id byte.
        let buffer = InputBuffer(capacity: device.profile.maxReportBytes(.input) + (device.profile.usesReportIds ? 1 : 0))
        IOHIDDeviceRegisterInputReportCallback(device.hid, buffer.pointer, buffer.capacity, { context, _, _, _, _, report, length in
            guard let context else { return }
            let device = Unmanaged<Device>.fromOpaque(context).takeUnretainedValue()
            let bytes = Data(bytes: report, count: length)
            MainActor.assumeIsolated { device.deliverInput(bytes) }
        }, Unmanaged.passUnretained(device).toOpaque())
        IOHIDDeviceScheduleWithRunLoop(device.hid, CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue)
        device.input = buffer
    }

    private func close(_ device: Device) {
        guard let buffer = device.input else { return }
        IOHIDDeviceRegisterInputReportCallback(device.hid, buffer.pointer, buffer.capacity, nil, nil)
        IOHIDDeviceUnscheduleFromRunLoop(device.hid, CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue)
        IOHIDDeviceClose(device.hid, IOOptionBits(kIOHIDOptionsTypeNone))
        device.input = nil
    }

    private func send(_ device: Device, kind: ReportKind, reportId: UInt8, data: Data) throws {
        guard device.input != nil else { throw HIDFailure(.invalidState, "device is not open") }
        guard device.profile.permits(kind, reportId) else { throw HIDFailure(.notAllowed, "report \(reportId) is not available") }
        let type = kind == .feature ? kIOHIDReportTypeFeature : kIOHIDReportTypeOutput

        // macOS wants the report id in front of the payload unless it is 0.
        var bytes = reportId != 0 ? [reportId] + data : [UInt8](data)
        let count = bytes.count
        bytes.append(0) // keeps the pointer valid for an empty report
        let result = bytes.withUnsafeBufferPointer {
            IOHIDDeviceSetReport(device.hid, type, CFIndex(reportId), $0.baseAddress!, count)
        }
        guard result == kIOReturnSuccess else { throw Self.failure(result, "send") }
    }

    private func receiveFeature(_ device: Device, reportId: UInt8) throws -> Data {
        guard device.input != nil else { throw HIDFailure(.invalidState, "device is not open") }
        guard device.profile.permits(.feature, reportId) else { throw HIDFailure(.notAllowed, "report \(reportId) is not available") }

        var buffer = [UInt8](repeating: 0, count: device.profile.maxReportBytes(.feature) + 1)
        // Report id 0 comes back without an id byte; give it room in front and put the 0 there.
        let skip = reportId == 0 ? 1 : 0
        var length = buffer.count - skip
        let result = buffer.withUnsafeMutableBufferPointer {
            IOHIDDeviceGetReport(device.hid, kIOHIDReportTypeFeature, CFIndex(reportId), $0.baseAddress! + skip, &length)
        }
        guard result == kIOReturnSuccess else { throw Self.failure(result, "receive") }
        return Data(buffer[0..<skip + length])
    }

    // MARK: IOKit helpers

    private static func property<T>(_ hid: IOHIDDevice, _ key: String) -> T? {
        IOHIDDeviceGetProperty(hid, key as CFString) as? T
    }

    private static func registryEntryID(of hid: IOHIDDevice) -> UInt64? {
        let service = IOHIDDeviceGetService(hid)
        var entryID: UInt64 = 0
        guard service != 0, IORegistryEntryGetRegistryEntryID(service, &entryID) == KERN_SUCCESS else { return nil }
        return entryID
    }

    private static func failure(_ result: IOReturn, _ action: String) -> HIDFailure {
        // Input Monitoring not granted to the browser shows up as one of these two.
        let refused = UInt32(bitPattern: result) == 0xE000_02E2 || UInt32(bitPattern: result) == 0xE000_02C1
        let detail = "\(action) failed (IOKit 0x\(String(UInt32(bitPattern: result), radix: 16)))"
        return refused
            ? HIDFailure(.notAllowed, "macOS refused access (Input Monitoring?): \(detail)")
            : HIDFailure(.network, detail)
    }
}

/// One listed HID interface. `input` is non-nil exactly while the device is open.
@MainActor
final class Device {
    let entryID: UInt64
    let hid: IOHIDDevice
    let info: DeviceInfo
    let profile: DeviceProfile
    var input: InputBuffer?
    private let output: StdoutWriter

    init(entryID: UInt64, hid: IOHIDDevice, info: DeviceInfo, profile: DeviceProfile, output: StdoutWriter) {
        self.entryID = entryID
        self.hid = hid
        self.info = info
        self.profile = profile
        self.output = output
    }

    func deliverInput(_ report: Data) {
        guard input != nil else { return }
        let reportId: UInt8
        let payload: Data
        if profile.usesReportIds {
            guard let first = report.first else { return }
            reportId = first
            payload = report.dropFirst()
        } else {
            reportId = 0
            payload = report
        }
        guard profile.permits(.input, reportId) else { return }
        output.send(.input(device: info.id, reportId: reportId, data: payload))
    }
}

/// The memory IOKit writes input reports into while a device is open.
final class InputBuffer {
    let pointer: UnsafeMutablePointer<UInt8>
    let capacity: Int

    init(capacity: Int) {
        self.capacity = max(capacity, 1)
        pointer = .allocate(capacity: self.capacity)
        pointer.initialize(repeating: 0, count: self.capacity)
    }

    deinit {
        pointer.deallocate()
    }
}
