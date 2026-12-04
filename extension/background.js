// Service worker: who may use which device, which frame opened what, and the lifetime of the native host.
// The origin of a request always comes from the content script's port (`port.sender`), never from a message.
"use strict";

const HOST_NAME = "dev.momepp.webhid_for_search";
const INSTALL_COMMAND = "brew install --cask momepp/tap/webhid-for-search";
const HOST_IDLE_MS = 30_000;

class Failure extends Error {
  constructor(name, message) {
    super(message);
    this.name = name;
  }
}

// ---- grants ----
//
// A device with a serial number is remembered across attachments (chrome.storage.local) by vendor id,
// product id and serial. One without is granted for this attachment only (chrome.storage.session), by device id.

/** @type {Map<string, Array<{vendorId: number, productId: number, productName: string, serialNumber: string, deviceId: string}>>} */
const grants = new Map();

const loaded = (async () => {
  const [{ grants: remembered = {} }, { sessionGrants = {} } = {}] = await Promise.all([
    chrome.storage.local.get("grants"),
    chrome.storage.session?.get("sessionGrants") ?? {},
  ]);
  for (const stored of [remembered, sessionGrants]) {
    for (const [origin, list] of Object.entries(stored)) grants.set(origin, [...(grants.get(origin) ?? []), ...list]);
  }
})();

function persistGrants() {
  const remembered = {};
  const session = {};
  for (const [origin, list] of grants) {
    for (const grant of list) ((grant.serialNumber ? remembered : session)[origin] ??= []).push(grant);
  }
  return Promise.all([
    chrome.storage.local.set({ grants: remembered }),
    chrome.storage.session?.set({ sessionGrants: session }),
  ]);
}

const grantKey = (grant) =>
  grant.serialNumber ? `serial:${grant.vendorId}:${grant.productId}:${grant.serialNumber}` : `device:${grant.deviceId}`;

const grantCovers = (grant, info) =>
  grant.serialNumber
    ? grant.vendorId === info.vendorId && grant.productId === info.productId && grant.serialNumber === info.serialNumber
    : grant.deviceId === info.id;

const isGranted = (origin, info) => (grants.get(origin) ?? []).some((grant) => grantCovers(grant, info));

function addGrant(origin, info) {
  const grant = {
    vendorId: info.vendorId,
    productId: info.productId,
    productName: info.productName,
    serialNumber: info.serialNumber,
    deviceId: info.id,
  };
  const others = (grants.get(origin) ?? []).filter((existing) => !grantCovers(existing, info));
  grants.set(origin, [...others, grant]);
}

async function revoke(origin, key) {
  const list = grants.get(origin) ?? [];
  const revoked = list.filter((grant) => grantKey(grant) === key);
  if (revoked.length === 0) return;
  const rest = list.filter((grant) => grantKey(grant) !== key);
  if (rest.length > 0) grants.set(origin, rest);
  else grants.delete(origin);
  await persistGrants();

  for (const info of devices.values()) {
    if (!revoked.some((grant) => grantCovers(grant, info))) continue;
    for (const frame of frames) {
      if (frame.origin !== origin) continue;
      release(frame, info.id);
      frame.port.postMessage({ event: "revoked", device: info.id });
    }
  }
}

function listGrants() {
  return [...grants].map(([origin, list]) => ({
    origin,
    devices: list.map((grant) => ({
      key: grantKey(grant),
      name: grant.productName || "Unknown HID device",
      vendorId: grant.vendorId,
      productId: grant.productId,
      remembered: Boolean(grant.serialNumber),
    })),
  }));
}

// ---- filters (https://wicg.github.io/webhid/#matches-any-filter) ----

function cleanFilters(list) {
  if (!Array.isArray(list)) throw new Failure("TypeError", "filters must be a list");
  return list.map((raw) => {
    const filter = {};
    for (const key of ["vendorId", "productId", "usagePage", "usage"]) {
      if (raw?.[key] === undefined) continue;
      if (!Number.isInteger(raw[key]) || raw[key] < 0 || raw[key] > 0xffff) throw new Failure("TypeError", `bad ${key}`);
      filter[key] = raw[key];
    }
    return filter;
  });
}

function filterMatches(filter, info) {
  if (filter.vendorId !== undefined) {
    if (filter.vendorId !== info.vendorId) return false;
    if (filter.productId !== undefined && filter.productId !== info.productId) return false;
  }
  if (filter.usagePage === undefined) return true;
  return info.collections.some(
    (collection) =>
      collection.usagePage === filter.usagePage && (filter.usage === undefined || collection.usage === filter.usage),
  );
}

function matchesChoice({ filters, exclusionFilters }, info) {
  const included = filters.length === 0 || filters.some((filter) => filterMatches(filter, info));
  return included && !exclusionFilters.some((filter) => filterMatches(filter, info));
}

/** What a page may know about a device. No serial number, no registry id beyond the handle. */
const describe = ({ id, vendorId, productId, productName, collections }) => ({ id, vendorId, productId, productName, collections });

// ---- the native host, connected while any frame uses WebHID ----

/** @type {Map<string, object>} device id -> DeviceInfo as the host reported it */
const devices = new Map();
/** @type {Map<string, Set<object>>} device id -> frames that have it open */
const openers = new Map();
/** @type {Set<{port: chrome.runtime.Port, origin: string|null, opened: Set<string>, choosing: object|null}>} */
const frames = new Set();

let host = null;
let idleTimer;

const hostMissing = (reason) =>
  new Failure(
    "NotFoundError",
    `The WebHID for Search host is not available${reason ? ` (${reason})` : ""}. Install it with: ${INSTALL_COMMAND}`,
  );

function ensureHost() {
  if (host) return host.ready;
  let port;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (failure) {
    return Promise.reject(hostMissing(failure.message));
  }
  const connection = { port, pending: new Map(), nextId: 1, listed: false, ready: null };
  host = connection;
  port.onMessage.addListener((message) => onHostMessage(connection, message));
  port.onDisconnect.addListener(() => onHostGone(connection, chrome.runtime.lastError?.message));
  connection.ready = hostRequest(connection, { op: "list" }).then(({ devices: listed }) => {
    connection.listed = true;
    devices.clear();
    for (const info of listed) devices.set(info.id, info);
  });
  connection.ready.catch(() => {});
  return connection.ready;
}

function hostRequest(connection, fields) {
  return new Promise((resolve, reject) => {
    const id = connection.nextId++;
    connection.pending.set(id, { resolve, reject });
    connection.port.postMessage({ id, ...fields });
  });
}

/** A request to the connected host; the host may have gone since the caller last looked. */
function hostCall(fields) {
  if (!host) throw new Failure("NetworkError", "The WebHID for Search host is not running.");
  return hostRequest(host, fields);
}

function onHostMessage(connection, message) {
  if (message.id !== undefined) {
    const waiter = connection.pending.get(message.id);
    connection.pending.delete(message.id);
    if (!waiter) return;
    if (message.ok) waiter.resolve(message);
    else waiter.reject(new Failure(message.error.name, message.error.message));
    return;
  }
  switch (message.event) {
    case "added":
      deviceAdded(message.device);
      break;
    case "removed":
      deviceRemoved(message.device);
      break;
    case "input":
      for (const frame of openers.get(message.device) ?? []) {
        frame.port.postMessage({ event: "input", device: message.device, reportId: message.reportId, data: message.data });
      }
      break;
  }
}

async function deviceAdded(info) {
  await loaded;
  devices.set(info.id, info);
  for (const frame of frames) {
    if (frame.origin && isGranted(frame.origin, info)) frame.port.postMessage({ event: "connect", device: describe(info) });
  }
  updateChoosers();
}

async function deviceRemoved(id) {
  await loaded;
  const info = devices.get(id);
  if (!info) return;
  devices.delete(id);
  openers.delete(id);
  for (const frame of frames) {
    frame.opened.delete(id);
    if (frame.origin && isGranted(frame.origin, info)) frame.port.postMessage({ event: "disconnect", device: id });
  }
  updateChoosers();

  // A grant without a serial number only ever covered this attachment.
  let changed = false;
  for (const [origin, list] of grants) {
    const kept = list.filter((grant) => grant.serialNumber || grant.deviceId !== id);
    if (kept.length === list.length) continue;
    changed = true;
    if (kept.length > 0) grants.set(origin, kept);
    else grants.delete(origin);
  }
  if (changed) await persistGrants();
}

function updateChoosers() {
  for (const frame of frames) {
    if (frame.choosing) {
      const candidates = [...devices.values()].filter((info) => matchesChoice(frame.choosing, info)).map(describe);
      frame.port.postMessage({ event: "candidates", devices: candidates });
    }
  }
}

/** The host went away on its own (or never started): fail what was waiting and forget what it knew. */
function onHostGone(connection, reason) {
  if (host !== connection) return;
  host = null;
  const failure = connection.listed
    ? new Failure("NetworkError", `The WebHID for Search host stopped${reason ? `: ${reason}` : ""}.`)
    : hostMissing(reason);
  for (const waiter of connection.pending.values()) waiter.reject(failure);
  connection.pending.clear();
  for (const id of [...devices.keys()]) deviceRemovedByCrash(id);
}

function deviceRemovedByCrash(id) {
  const info = devices.get(id);
  devices.delete(id);
  openers.delete(id);
  for (const frame of frames) {
    frame.opened.delete(id);
    if (info && frame.origin && isGranted(frame.origin, info)) frame.port.postMessage({ event: "disconnect", device: id });
  }
}

function disconnectHost() {
  if (!host) return;
  const connection = host;
  host = null;
  connection.port.disconnect();
  devices.clear();
  openers.clear();
}

// ---- frames: one runtime port per frame that uses WebHID ----

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "webhid") return;
  const frame = { port, origin: originOf(port.sender), opened: new Set(), choosing: null };
  frames.add(frame);
  clearTimeout(idleTimer);
  port.onMessage.addListener((message) => onFrameMessage(frame, message));
  port.onDisconnect.addListener(() => {
    for (const id of [...frame.opened]) release(frame, id).catch(() => {});
    frames.delete(frame);
    if (frames.size === 0) idleTimer = setTimeout(disconnectHost, HOST_IDLE_MS);
  });
});

function originOf(sender) {
  const origin = sender?.origin ?? (sender?.url ? new URL(sender.url).origin : null);
  return origin && origin !== "null" ? origin : null;
}

const operations = {
  async getDevices(frame) {
    await loaded;
    if (!frame.origin) return [];
    try {
      await ensureHost();
    } catch {
      return [];
    }
    return [...devices.values()].filter((info) => isGranted(frame.origin, info)).map(describe);
  },

  async choose(frame, { filters, exclusionFilters }) {
    await loaded;
    requireOrigin(frame);
    await ensureHost();
    frame.choosing = { filters: cleanFilters(filters), exclusionFilters: cleanFilters(exclusionFilters ?? []) };
    return [...devices.values()].filter((info) => matchesChoice(frame.choosing, info)).map(describe);
  },

  async grant(frame, { devices: ids }) {
    await loaded;
    const choice = frame.choosing;
    if (!choice) throw new Failure("InvalidStateError", "No device chooser is open.");
    frame.choosing = null;
    const picked = (Array.isArray(ids) ? ids : []).map((id) => devices.get(id)).filter((info) => info && matchesChoice(choice, info));
    for (const info of picked) addGrant(frame.origin, info);
    await persistGrants();
    return picked.map(describe);
  },

  async cancelChoose(frame) {
    frame.choosing = null;
  },

  async open(frame, { device }) {
    const info = await grantedDevice(frame, device);
    if (frame.opened.has(info.id)) return;
    if (!openers.get(info.id)?.size) await hostCall({ op: "open", device: info.id });
    let set = openers.get(info.id);
    if (!set) openers.set(info.id, (set = new Set()));
    set.add(frame);
    frame.opened.add(info.id);
  },

  async close(frame, { device }) {
    const info = await grantedDevice(frame, device);
    await release(frame, info.id);
  },

  async forget(frame, { device }) {
    const info = await grantedDevice(frame, device);
    const grant = (grants.get(frame.origin) ?? []).find((candidate) => grantCovers(candidate, info));
    if (grant) await revoke(frame.origin, grantKey(grant));
  },

  async send(frame, { device, kind, reportId, data }) {
    const info = openDevice(frame, device);
    await hostCall({ op: "send", device: info.id, type: kind, reportId, data });
  },

  async receive(frame, { device, reportId }) {
    const info = openDevice(frame, device);
    return (await hostCall({ op: "receive", device: info.id, reportId })).data;
  },
};

function requireOrigin(frame) {
  if (!frame.origin) throw new Failure("SecurityError", "WebHID is not available to opaque origins.");
}

/** The device, if this frame's origin may use it and it is attached. */
async function grantedDevice(frame, id) {
  await loaded;
  requireOrigin(frame);
  await ensureHost();
  const info = devices.get(id);
  if (!info || !isGranted(frame.origin, info)) throw new Failure("NotFoundError", "No such device.");
  return info;
}

function openDevice(frame, id) {
  const info = devices.get(id);
  if (!host || !info || !frame.opened.has(id)) throw new Failure("InvalidStateError", "The device must be opened first.");
  return info;
}

/** Drops this frame's claim on a device; the host closes it once nobody holds it. */
async function release(frame, id) {
  if (!frame.opened.delete(id)) return;
  const holders = openers.get(id);
  holders?.delete(frame);
  if (holders?.size === 0) {
    openers.delete(id);
    if (host) await hostCall({ op: "close", device: id }).catch(() => {});
  }
}

async function onFrameMessage(frame, message) {
  if (message?.ping) return;
  try {
    if (!Object.hasOwn(operations, message?.op)) throw new Failure("TypeError", "unknown operation");
    const value = await operations[message.op](frame, message);
    frame.port.postMessage({ id: message.id, ok: true, value });
  } catch (failure) {
    frame.port.postMessage({ id: message?.id, ok: false, error: { name: failure.name, message: failure.message } });
  }
}

// ---- toolbar popup ----

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === "grants") {
    loaded.then(() => respond(listGrants()));
    return true;
  }
  if (message?.type === "revoke") {
    loaded.then(() => revoke(message.origin, message.key)).then(() => respond(listGrants()));
    return true;
  }
});
