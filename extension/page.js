// MAIN world: defines navigator.hid and the WebHID classes (https://wicg.github.io/webhid/).
// Everything privileged happens in the bridge (bridge.js) and the worker (background.js); this file only
// validates arguments, keeps one HIDDevice object per device, and relays over a MessagePort.
(() => {
  "use strict";

  if (!window.isSecureContext || "hid" in navigator) return;

  const TAG = "webhid-for-search";
  const PRIVATE = Symbol("private");

  // ---- bridge connection, opened on first use ----

  let port = null;
  let nextId = 1;
  const pending = new Map();

  function connect() {
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => (data.event ? onEvent(data) : settle(data));
    window.postMessage({ [TAG]: "connect" }, "*", [channel.port2]);
    return channel.port1;
  }

  function request(op, fields, transfer = []) {
    port ??= connect();
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      port.postMessage({ id, op, ...fields }, transfer);
    });
  }

  function settle(reply) {
    const waiter = pending.get(reply.id);
    if (!waiter) return;
    pending.delete(reply.id);
    if (reply.ok) waiter.resolve(reply.value);
    else waiter.reject(error(reply.name, reply.message));
  }

  function error(name, message) {
    return name === "TypeError" ? new TypeError(message) : new DOMException(message, name);
  }

  // ---- WebIDL-ish helpers ----

  function octet(value) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0 || number > 255) {
      throw new TypeError("reportId must be an integer from 0 to 255.");
    }
    return number;
  }

  function unsignedShort(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    return ((Math.trunc(number) % 65536) + 65536) % 65536;
  }

  /** Copies any BufferSource into a fresh ArrayBuffer the page keeps no reference to. */
  function copyBytes(data) {
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : Object.prototype.toString.call(data) === "[object ArrayBuffer]"
        ? new Uint8Array(data)
        : null;
    if (!view) throw new TypeError("data must be an ArrayBuffer or an ArrayBufferView.");
    return view.slice().buffer;
  }

  function deepFreeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      Object.values(value).forEach(deepFreeze);
    }
    return value;
  }

  const filterKeys = ["vendorId", "productId", "usagePage", "usage"];

  function validFilter(raw) {
    if (raw === null || typeof raw !== "object") throw new TypeError("A filter must be an object.");
    const filter = {};
    for (const key of filterKeys) {
      if (raw[key] !== undefined) filter[key] = unsignedShort(raw[key]);
    }
    if (Object.keys(filter).length === 0) throw new TypeError("A filter must have at least one member.");
    if ("productId" in filter && !("vendorId" in filter)) throw new TypeError("productId needs a vendorId.");
    if ("usage" in filter && !("usagePage" in filter)) throw new TypeError("usage needs a usagePage.");
    return filter;
  }

  function filterList(value) {
    if (value === null || typeof value !== "object" || typeof value[Symbol.iterator] !== "function") {
      throw new TypeError("Filters must be a list.");
    }
    return Array.from(value, validFilter);
  }

  function validOptions(options) {
    if (options === null || typeof options !== "object" || options.filters === undefined) {
      throw new TypeError("requestDevice needs a filters list.");
    }
    const filters = filterList(options.filters);
    let exclusionFilters = [];
    if (options.exclusionFilters !== undefined) {
      exclusionFilters = filterList(options.exclusionFilters);
      if (exclusionFilters.length === 0) throw new TypeError("exclusionFilters must not be empty.");
    }
    return { filters, exclusionFilters };
  }

  // Event handler attributes (onconnect, oninputreport, ...) over addEventListener.
  const eventHandlers = new WeakMap();
  function defineEventHandler(Class, type) {
    Object.defineProperty(Class.prototype, `on${type}`, {
      configurable: true,
      enumerable: true,
      get() {
        return eventHandlers.get(this)?.[type] ?? null;
      },
      set(handler) {
        let handlers = eventHandlers.get(this);
        if (!handlers) eventHandlers.set(this, (handlers = {}));
        if (!(type in handlers)) this.addEventListener(type, (event) => handlers[type]?.call(this, event));
        handlers[type] = typeof handler === "function" ? handler : null;
      },
    });
  }

  // ---- events ----

  class HIDConnectionEvent extends Event {
    #device;
    constructor(type, init) {
      if (!init || !(init.device instanceof HIDDevice)) throw new TypeError("device must be a HIDDevice.");
      super(type, init);
      this.#device = init.device;
    }
    get device() {
      return this.#device;
    }
  }

  class HIDInputReportEvent extends Event {
    #device;
    #reportId;
    #data;
    constructor(type, init) {
      if (!init || !(init.device instanceof HIDDevice)) throw new TypeError("device must be a HIDDevice.");
      if (!(init.data instanceof DataView)) throw new TypeError("data must be a DataView.");
      super(type, init);
      this.#device = init.device;
      this.#reportId = octet(init.reportId);
      this.#data = init.data;
    }
    get device() {
      return this.#device;
    }
    get reportId() {
      return this.#reportId;
    }
    get data() {
      return this.#data;
    }
  }

  // ---- devices: one HIDDevice per device id, for the life of the page ----

  /** Per-device mutable state; the public object only exposes getters. */
  const states = new WeakMap();
  const devicesById = new Map();

  function stateOf(device) {
    const state = states.get(device);
    if (!state) throw new TypeError("Illegal invocation");
    return state;
  }

  function usesReportIds(collections) {
    return collections.some((collection) =>
      [collection.inputReports, collection.outputReports, collection.featureReports].some((reports) =>
        reports.some((report) => report.reportId !== 0),
      ),
    );
  }

  function deviceFor(descriptor) {
    let device = devicesById.get(descriptor.id);
    if (!device) {
      device = new HIDDevice(PRIVATE, descriptor);
      devicesById.set(descriptor.id, device);
    }
    return device;
  }

  /** Runs an operation that changes the opened state; only one may be in flight per device. */
  function changeState(device, operation) {
    const state = stateOf(device);
    if (state.busy) {
      return Promise.reject(new DOMException("An operation that changes the device state is in progress.", "InvalidStateError"));
    }
    state.busy = true;
    return operation(state).finally(() => (state.busy = false));
  }

  function sendTo(device, kind, reportId, data) {
    try {
      const state = stateOf(device);
      reportId = octet(reportId);
      const bytes = copyBytes(data);
      checkReport(state, reportId);
      return request("send", { device: state.id, kind, reportId, data: bytes }, [bytes]);
    } catch (failure) {
      return Promise.reject(failure);
    }
  }

  function checkReport(state, reportId) {
    if (!state.opened) throw new DOMException("The device must be opened first.", "InvalidStateError");
    if ((reportId === 0) === state.usesReportIds) {
      throw new TypeError(
        state.usesReportIds ? "This device uses report ids; 0 is reserved." : "This device does not use report ids; pass 0.",
      );
    }
  }

  class HIDDevice extends EventTarget {
    constructor(token, descriptor) {
      if (token !== PRIVATE) throw new TypeError("Illegal constructor");
      super();
      states.set(this, {
        id: descriptor.id,
        vendorId: descriptor.vendorId,
        productId: descriptor.productId,
        productName: descriptor.productName,
        collections: deepFreeze(descriptor.collections),
        usesReportIds: usesReportIds(descriptor.collections),
        opened: false,
        busy: false,
      });
    }

    get opened() {
      return stateOf(this).opened;
    }
    get vendorId() {
      return stateOf(this).vendorId;
    }
    get productId() {
      return stateOf(this).productId;
    }
    get productName() {
      return stateOf(this).productName;
    }
    get collections() {
      return stateOf(this).collections;
    }

    open() {
      try {
        if (stateOf(this).opened) return Promise.resolve();
        return changeState(this, async (state) => {
          await request("open", { device: state.id });
          state.opened = true;
        });
      } catch (failure) {
        return Promise.reject(failure);
      }
    }

    close() {
      try {
        if (!stateOf(this).opened) return Promise.resolve();
        return changeState(this, async (state) => {
          await request("close", { device: state.id });
          state.opened = false;
        });
      } catch (failure) {
        return Promise.reject(failure);
      }
    }

    forget() {
      try {
        return changeState(this, async (state) => {
          state.opened = false;
          await request("forget", { device: state.id });
        });
      } catch (failure) {
        return Promise.reject(failure);
      }
    }

    sendReport(reportId, data) {
      return sendTo(this, "output", reportId, data);
    }

    sendFeatureReport(reportId, data) {
      return sendTo(this, "feature", reportId, data);
    }

    async receiveFeatureReport(reportId) {
      const state = stateOf(this);
      reportId = octet(reportId);
      checkReport(state, reportId);
      return new DataView(await request("receive", { device: state.id, reportId }));
    }
  }
  defineEventHandler(HIDDevice, "inputreport");

  // ---- navigator.hid ----

  class HID extends EventTarget {
    constructor(token) {
      if (token !== PRIVATE) throw new TypeError("Illegal constructor");
      super();
    }

    async getDevices() {
      return (await request("getDevices")).map(deviceFor);
    }

    async requestDevice(options) {
      return (await request("requestDevice", validOptions(options))).map(deviceFor);
    }
  }
  defineEventHandler(HID, "connect");
  defineEventHandler(HID, "disconnect");

  const hid = new HID(PRIVATE);

  function onEvent(message) {
    if (message.event === "reset") {
      for (const device of devicesById.values()) states.get(device).opened = false;
      return;
    }
    if (message.event === "connect") {
      hid.dispatchEvent(new HIDConnectionEvent("connect", { device: deviceFor(message.device) }));
      return;
    }
    const device = devicesById.get(message.device);
    if (!device) return;
    const state = states.get(device);
    switch (message.event) {
      case "disconnect":
        state.opened = false;
        hid.dispatchEvent(new HIDConnectionEvent("disconnect", { device }));
        break;
      case "revoked":
        state.opened = false;
        break;
      case "input":
        if (state.opened) {
          device.dispatchEvent(
            new HIDInputReportEvent("inputreport", {
              device,
              reportId: message.reportId,
              data: new DataView(message.data),
            }),
          );
        }
        break;
    }
  }

  for (const Class of [HID, HIDDevice, HIDConnectionEvent, HIDInputReportEvent]) {
    Object.defineProperty(Class.prototype, Symbol.toStringTag, { value: Class.name, configurable: true });
    Object.defineProperty(window, Class.name, { value: Class, configurable: true, writable: true });
  }
  Object.defineProperty(Navigator.prototype, "hid", { configurable: true, enumerable: true, get: () => hid });
})();
