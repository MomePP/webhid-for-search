"use strict";

const HOST_NAME = "dev.momepp.webhid_for_search";
const INSTALL_COMMAND = "brew install --cask momepp/tap/webhid-for-search";
const HOST_IDLE_MS = 30_000;
const RESTART_FIRST_MS = 1_000;
const RESTART_MAX_MS = 60_000;

class Failure extends Error {
  constructor(name, message) {
    super(message);
    this.name = name;
  }
}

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
      post(frame.port, { event: "revoked", device: info.id });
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

const describe = ({ id, vendorId, productId, productName, collections }) => ({ id, vendorId, productId, productName, collections });

/** @type {Map<string, object>} device id -> DeviceInfo as the host reported it */
const devices = new Map();
/** @type {Map<string, object>} device id -> DeviceInfo of a device that left, so forget() can still find its grant */
const departed = new Map();
/** @type {Map<string, {frames: Set<object>, opening: Promise<unknown>}>} device id -> the host's open of it and the frames holding it */
const openers = new Map();
/** @type {Set<{port: chrome.runtime.Port, origin: string, opened: Set<string>, choosing: object|null}>} */
const frames = new Set();

let host = null;
let idleTimer;
let restartTimer;
let restartDelay = 0;
/** @type {Set<object>|null} frames told that a crashed host's devices disconnected, owed a connect when they return */
let owedConnect = null;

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
  const connection = { port, pending: new Map(), nextId: 1, listed: false, ready: null, started: Date.now() };
  host = connection;
  port.onMessage.addListener((message) => onHostMessage(connection, message));
  port.onDisconnect.addListener(() => onHostGone(connection, chrome.runtime.lastError?.message));
  connection.ready = hostRequest(connection, { op: "list" }).then(async ({ devices: listed }) => {
    connection.listed = true;
    devices.clear();
    for (const info of listed) devices.set(info.id, info);
    await loaded;
    const owed = owedConnect;
    owedConnect = null;
    for (const frame of owed ?? []) {
      if (!frames.has(frame)) continue;
      for (const info of listed) if (isGranted(frame.origin, info)) post(frame.port, { event: "connect", device: describe(info) });
    }
    await dropSessionGrants((deviceId) => !devices.has(deviceId));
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
      for (const frame of openers.get(message.device)?.frames ?? []) {
        post(frame.port, { event: "input", device: message.device, reportId: message.reportId, data: message.data });
      }
      break;
  }
}

async function deviceAdded(info) {
  await loaded;
  devices.set(info.id, info);
  for (const frame of frames) {
    if (isGranted(frame.origin, info)) post(frame.port, { event: "connect", device: describe(info) });
  }
  updateChoosers();
}

async function deviceRemoved(id) {
  await loaded;
  if (!devices.has(id)) return;
  detach(id);
  updateChoosers();
  await dropSessionGrants((deviceId) => deviceId === id);
}

/** Grants without a serial number last one attachment; drop those whose device is gone. */
async function dropSessionGrants(isGone) {
  let changed = false;
  for (const [origin, list] of grants) {
    const kept = list.filter((grant) => grant.serialNumber || !isGone(grant.deviceId));
    if (kept.length === list.length) continue;
    changed = true;
    if (kept.length > 0) grants.set(origin, kept);
    else grants.delete(origin);
  }
  if (changed) await persistGrants();
}

function detach(id) {
  const info = devices.get(id);
  devices.delete(id);
  departed.set(id, info);
  openers.delete(id);
  for (const frame of frames) {
    frame.opened.delete(id);
    if (isGranted(frame.origin, info)) post(frame.port, { event: "disconnect", device: id });
  }
}

function updateChoosers() {
  for (const frame of frames) {
    if (frame.choosing) {
      const candidates = [...devices.values()].filter((info) => matchesChoice(frame.choosing, info)).map(describe);
      post(frame.port, { event: "candidates", devices: candidates });
    }
  }
}

function onHostGone(connection, reason) {
  if (host !== connection) return;
  host = null;
  const failure = connection.listed
    ? new Failure("NetworkError", `The WebHID for Search host stopped${reason ? `: ${reason}` : ""}.`)
    : hostMissing(reason);
  for (const waiter of connection.pending.values()) waiter.reject(failure);
  connection.pending.clear();
  for (const id of [...devices.keys()]) detach(id);
  if (connection.listed) owedConnect = new Set([...(owedConnect ?? []), ...frames]);
  if (owedConnect && frames.size > 0) scheduleRestart(connection);
}

function scheduleRestart(connection) {
  const quickCrash = restartDelay > 0 && Date.now() - connection.started < RESTART_MAX_MS;
  restartDelay = quickCrash ? Math.min(restartDelay * 2, RESTART_MAX_MS) : RESTART_FIRST_MS;
  restartTimer = setTimeout(() => ensureHost().catch(() => {}), restartDelay);
}

function disconnectHost() {
  if (!host) return;
  const connection = host;
  host = null;
  connection.port.disconnect();
  devices.clear();
  openers.clear();
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "webhid") return;
  const origin = topLevelOrigin(port.sender);
  if (!origin) {
    port.onMessage.addListener((message) =>
      post(port, { id: message?.id, ok: false, error: { name: "SecurityError", message: "WebHID is disabled in this frame." } }),
    );
    return;
  }
  const frame = { port, origin, opened: new Set(), choosing: null };
  frames.add(frame);
  clearTimeout(idleTimer);
  port.onMessage.addListener((message) => onFrameMessage(frame, message));
  port.onDisconnect.addListener(() => {
    for (const id of [...frame.opened]) release(frame, id).catch(() => {});
    frames.delete(frame);
    if (frames.size > 0) return;
    clearTimeout(restartTimer);
    owedConnect = null;
    idleTimer = setTimeout(disconnectHost, HOST_IDLE_MS);
  });
});

/**
 * The frame's origin when it matches the top-level page's, as the `hid` permissions policy's default `'self'`
 * allows; otherwise null. Grants are keyed by it.
 */
function topLevelOrigin(sender) {
  const origin = sender?.origin;
  if (!origin || origin === "null" || !sender.tab?.url) return null;
  return origin === new URL(sender.tab.url).origin ? origin : null;
}

const operations = {
  async watch() {
    await loaded;
    await ensureHost();
  },

  async getDevices(frame) {
    await loaded;
    try {
      await ensureHost();
    } catch {
      return [];
    }
    return [...devices.values()].filter((info) => isGranted(frame.origin, info)).map(describe);
  },

  async choose(frame, { filters, exclusionFilters }) {
    await loaded;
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
    let opener = openers.get(info.id);
    if (!opener) openers.set(info.id, (opener = { frames: new Set(), opening: hostCall({ op: "open", device: info.id }) }));
    opener.frames.add(frame);
    frame.opened.add(info.id);
    try {
      await opener.opening;
    } catch (failure) {
      await release(frame, info.id);
      throw failure;
    }
    // While the host opened it, the frame may have gone, the device left, or the grant been revoked.
    if (!frames.has(frame) || !devices.has(info.id) || !isGranted(frame.origin, info) || !frame.opened.has(info.id)) {
      await release(frame, info.id);
      throw new Failure("NotFoundError", "No such device.");
    }
  },

  async close(frame, { device }) {
    const info = await grantedDevice(frame, device);
    await release(frame, info.id);
  },

  async forget(frame, { device }) {
    await loaded;
    const info = devices.get(device) ?? departed.get(device);
    const grant = info && (grants.get(frame.origin) ?? []).find((candidate) => grantCovers(candidate, info));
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

async function grantedDevice(frame, id) {
  await loaded;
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

async function release(frame, id) {
  if (!frame.opened.delete(id)) return;
  const opener = openers.get(id);
  opener?.frames.delete(frame);
  if (opener?.frames.size === 0) {
    openers.delete(id);
    if (host) await hostCall({ op: "close", device: id }).catch(() => {});
  }
}

// A port whose page has gone throws until its onDisconnect runs, and that frame is dropped then anyway.
function post(port, message) {
  try {
    port.postMessage(message);
  } catch {}
}

async function onFrameMessage(frame, message) {
  try {
    if (!Object.hasOwn(operations, message?.op)) throw new Failure("TypeError", "unknown operation");
    const value = await operations[message.op](frame, message);
    post(frame.port, { id: message.id, ok: true, value });
  } catch (failure) {
    post(frame.port, { id: message?.id, ok: false, error: { name: failure.name, message: failure.message } });
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== chrome.runtime.getURL("popup.html")) return;
  if (message?.type === "grants") {
    loaded.then(() => respond(listGrants()));
    return true;
  }
  if (message?.type === "revoke") {
    loaded.then(() => revoke(message.origin, message.key)).then(() => respond(listGrants()));
    return true;
  }
});
