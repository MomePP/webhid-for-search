import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeWorker, makeFrame, ORIGIN } from "./e2e.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-host.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rejection = async (promise) => { try { await promise; } catch (e) { return e; } assert.fail("expected rejection"); };
const log = (...a) => console.log("ok -", ...a);
const escape = (frame) => frame.window.dispatchWindow("keydown", { isTrusted: true, key: "Escape", preventDefault() {}, stopPropagation() {} });
const nextEvent = (target, type, timeout = 2000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no ${type}`)), timeout);
  target.addEventListener(type, (e) => { clearTimeout(timer); resolve(e); }, { once: true });
});
let askId = 1_000_000;
const ask = (native, fields) => new Promise((resolve) => {
  const id = askId++;
  native.msgL.push((m) => m.id === id && resolve(m));
  native.postMessage({ id, ...fields });
});
const hostOpened = async (worker) => (await ask(worker.natives.at(-1), { op: "__opened" })).devices;

async function pick(frame, filters, label) {
  frame.gesture();
  const pending = frame.navigator.hid.requestDevice({ filters });
  const root = await frame.untilChooser();
  frame.skip(500);
  const rows = root.all().filter((e) => e.tagName === "label");
  const row = rows.find((r) => r.label.includes(label));
  assert.ok(row, `row ${label} in ${rows.map((r) => r.label)}`);
  const checkbox = row.all().find((e) => e.tagName === "input");
  checkbox.checked = true;
  checkbox.fire("change");
  root.all().find((e) => e.tagName === "button" && e.label === "Connect").fire("click");
  return pending;
}

const worker = makeWorker(FAKE, { timeScale: 1000 });
const frame = makeFrame(worker);
const hid = frame.navigator.hid;
const TEST_FILTER = [{ vendorId: 0x1209, usagePage: 0xff00 }];

assert.deepEqual(await hid.getDevices(), []);

frame.activation(false);
assert.equal((await rejection(hid.requestDevice({ filters: TEST_FILTER }))).name, "SecurityError");
frame.activation(true);
for (const bad of [undefined, {}, { filters: [{}] }, { filters: [{ productId: 1 }] }, { filters: [{ usage: 1 }] }, { filters: [], exclusionFilters: [] }, { filters: 5 }]) {
  assert.equal((await rejection(hid.requestDevice(bad))).name, "TypeError", JSON.stringify(bad));
}
log("SecurityError without activation; TypeError for invalid options");

let pending = hid.requestDevice({ filters: TEST_FILTER });
let root = await frame.untilChooser();
assert.equal((await rejection(hid.requestDevice({ filters: TEST_FILTER }))).name, "InvalidStateError", "second chooser refused");
assert.equal(root.all().filter((e) => e.tagName === "input").length, 3);
frame.window.dispatchWindow("keydown", { isTrusted: false, key: "Escape", preventDefault() {}, stopPropagation() {} });
await sleep(30);
assert.equal(frame.chooser(), root, "untrusted Escape ignored");
escape(frame);
assert.deepEqual(await pending, []);
log("only one chooser at a time; trusted Escape -> [], untrusted ignored");

assert.equal((await rejection(hid.requestDevice({ filters: TEST_FILTER }))).name, "SecurityError", "closing a chooser spends the gesture");
frame.window.dispatchWindow("keydown", { isTrusted: true, key: "a", repeat: true });
frame.window.dispatchWindow("pointerdown", { isTrusted: false });
assert.equal((await rejection(hid.requestDevice({ filters: TEST_FILTER }))).name, "SecurityError", "a held key or a synthetic press is no new gesture");
frame.gesture();
pending = hid.requestDevice({ filters: [{ vendorId: 0x1209 }], exclusionFilters: [{ vendorId: 0x1209 }] });
root = await frame.untilChooser();
assert.equal(root.all().filter((e) => e.tagName === "input").length, 0);
assert.ok(root.all().some((e) => e.label.includes("No compatible devices")));
escape(frame);
assert.deepEqual(await pending, []);
log("another chooser needs a trusted press or key after the last one closed");

frame.gesture();
pending = hid.requestDevice({ filters: [{ vendorId: 0x1209, productId: 0x0001, usagePage: 0xff00, usage: 2 }] });
root = await frame.untilChooser();
assert.equal(root.all().filter((e) => e.tagName === "input").length, 0, "usage filter must match a top-level collection usage");
escape(frame);
assert.deepEqual(await pending, []);
log("exclusionFilters and usage filters narrow the list");

frame.gesture();
pending = hid.requestDevice({ filters: TEST_FILTER });
root = await frame.untilChooser();
const rowCount = () => frame.chooser().all().filter((e) => e.tagName === "label").length;
assert.equal(rowCount(), 3);
worker.natives[0].postMessage({ id: 9001, op: "__unplug", device: "fake3" });
for (let i = 0; i < 50 && rowCount() !== 2; i++) await sleep(10);
assert.equal(rowCount(), 2, "unplugged device leaves the open chooser");
worker.natives[0].postMessage({ id: 9002, op: "__plug", device: "fake3" });
for (let i = 0; i < 50 && rowCount() !== 3; i++) await sleep(10);
assert.equal(rowCount(), 3, "plugged device joins the open chooser");
escape(frame);
assert.deepEqual(await pending, []);
log("chooser follows hot-plug");

frame.gesture();
pending = hid.requestDevice({ filters: TEST_FILTER });
await frame.untilChooser();
const firstBox = () => frame.chooser().all().find((e) => e.tagName === "input");
firstBox().checked = true;
firstBox().fire("change");
assert.equal(firstBox().checked, false, "a click in the chooser's first 500 ms selects nothing");
frame.skip(500);
firstBox().checked = true;
firstBox().fire("change");
frame.window.dispatchWindow("toggle", { target: {}, newState: "open" });
frame.chooser().all().find((e) => e.tagName === "button" && e.label === "Connect").fire("click");
await sleep(30);
assert.ok(frame.chooser(), "Connect right after the chooser is raised over a page popover is ignored");
escape(frame);
assert.deepEqual(await pending, []);
log("the chooser ignores clicks for 500 ms after it appears or is raised again");

frame.gesture();
pending = hid.requestDevice({ filters: TEST_FILTER });
await frame.untilChooser();
frame.window.document.fullscreenElement = {};
frame.window.dispatchWindow("fullscreenchange", {});
assert.deepEqual(await pending, []);
frame.window.document.fullscreenElement = null;
assert.equal(frame.chooser(), undefined);
log("a page going fullscreen closes the chooser");

const hostile = makeFrame(worker);
hostile.window.addEventListener("beforetoggle", (event) => event.newState === "open" && event.preventDefault(), true);
hostile.gesture();
assert.deepEqual(await hostile.navigator.hid.requestDevice({ filters: TEST_FILTER }), [], "a page that cancels the chooser's popover gets no chooser and no devices");
assert.equal(hostile.chooser(), undefined);
log("a chooser whose popover cannot open closes instead of showing unprotected");

const [device] = await pick(frame, TEST_FILTER, "Test Board");
assert.ok(device instanceof frame.window.HIDDevice);
assert.equal(device.vendorId, 0x1209);
assert.equal(device.productName, "Test Board");
assert.equal(device.collections[0].usagePage, 0xff00);
assert.equal(Object.isFrozen(device.collections[0]), true);
assert.equal("serialNumber" in device, false);
assert.strictEqual((await hid.getDevices())[0], device);
assert.equal((await rejection(device.sendReport(0, new Uint8Array(1)))).name, "InvalidStateError");
await device.open();
await device.open();
assert.equal(device.opened, true);

const seenOn = [], seenListener = [];
device.oninputreport = (e) => seenOn.push(e);
device.addEventListener("inputreport", (e) => seenListener.push(e));
for (let i = 0; i < 100 && (!seenOn.length || !seenListener.length); i++) await sleep(20);
const event = seenOn[0];
assert.ok(event instanceof frame.window.HIDInputReportEvent);
assert.strictEqual(event.device, device);
assert.equal(event.reportId, 0);
assert.equal(event.data.byteLength, 63);
assert.equal(event.data.byteOffset, 0);
assert.equal(event.data.buffer.byteLength, 63);
assert.ok(seenListener.length > 0);
log("grant, same object, open() twice ok, inputreport -> oninputreport and listeners with 63-byte DataView");

const bytes = (e) => [...new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength)];
const waitEcho = async (send, expected) => {
  const got = [];
  const handler = (e) => got.push(bytes(e));
  device.addEventListener("inputreport", handler);
  await send();
  for (let i = 0; i < 50 && !got.some((g) => JSON.stringify(g) === JSON.stringify(expected)); i++) await sleep(10);
  device.removeEventListener("inputreport", handler);
  assert.ok(got.some((g) => JSON.stringify(g) === JSON.stringify(expected)), `echo of ${expected}`);
};
await waitEcho(() => device.sendReport(0, new Uint8Array([1, 2, 3])), [1, 2, 3]);
await waitEcho(() => device.sendReport(0, new Uint8Array([9, 8, 7, 6]).buffer), [9, 8, 7, 6]);
await waitEcho(() => device.sendReport(0, new DataView(new Uint8Array([0, 5, 6, 7]).buffer, 1, 2)), [5, 6]);
await waitEcho(() => device.sendReport(0, new Uint16Array([0x0201, 0x0403])), [1, 2, 3, 4]);
await waitEcho(() => device.sendFeatureReport(0, new Uint8Array([4, 4])), [4, 4]);
const fresh = new Uint8Array([7, 7]);
const sending = device.sendReport(0, fresh);
fresh[0] = 99;
await sending;
const feature = await device.receiveFeatureReport(0);
assert.equal(Object.prototype.toString.call(feature), "[object DataView]");
assert.deepEqual([...new Uint8Array(feature.buffer, feature.byteOffset, feature.byteLength)], [0, 9, 8, 7]);
log("sendReport accepts ArrayBuffer, DataView, typed arrays; feature reports round trip");

for (const [args, name] of [[[300, new Uint8Array(1)], "TypeError"], [[-1, new Uint8Array(1)], "TypeError"], [[1, new Uint8Array(1)], "TypeError"], [[0, "text"], "TypeError"], [[0, {}], "TypeError"]]) {
  assert.equal((await rejection(device.sendReport(...args))).name, name, JSON.stringify(args));
}
assert.equal((await rejection(device.receiveFeatureReport(5))).name, "TypeError");
log("sendReport argument errors");

let list = await worker.popup({ type: "grants" });
assert.equal(list.length, 1);
assert.equal(list[0].devices[0].remembered, true);
assert.equal(Object.keys(worker.store.local.grants ?? {}).length, 1);
assert.deepEqual(worker.store.session.sessionGrants ?? {}, {});
log("popup lists the remembered grant; storage.local holds it, storage.session does not");

const fromContentScript = { id: "ext", url: `${ORIGIN}/x`, tab: { url: `${ORIGIN}/` } };
const revokeFromPage = { type: "revoke", origin: list[0].origin, key: list[0].devices[0].key };
assert.ok(worker.listeners.message.every((f) => f(revokeFromPage, fromContentScript, () => {}) === undefined));
assert.equal((await worker.popup({ type: "grants" })).length, 1);
log("popup messages from a content script are ignored");

const second = makeFrame(worker);
const [device2] = await second.navigator.hid.getDevices();
await device2.open();
const seen2 = [];
device2.oninputreport = (e) => seen2.push(e);
await device.close();
assert.equal(device.opened, false);
await sleep(100);
const frozen = seenOn.length;
await sleep(200);
assert.equal(seenOn.length, frozen, "closed frame gets no input");
assert.ok(seen2.length > 0, "other frame keeps its input");
log("closing in one frame leaves the other open and receiving; the closed frame gets nothing");

const other = makeFrame(worker, { origin: "https://example.org" });
assert.deepEqual(await other.navigator.hid.getDevices(), []);
log("another origin has no grant");

const embedded = makeFrame(worker, { top: "https://evil.example" });
const thirdParty = makeFrame(worker, { origin: "https://ads.example", top: ORIGIN });
for (const f of [embedded, thirdParty]) {
  assert.equal((await rejection(f.navigator.hid.getDevices())).name, "SecurityError");
  assert.equal((await rejection(f.navigator.hid.requestDevice({ filters: TEST_FILTER }))).name, "SecurityError");
  assert.equal(f.chooser(), undefined);
}
const leaked = [];
embedded.navigator.hid.addEventListener("connect", (e) => leaked.push(e));
embedded.navigator.hid.addEventListener("disconnect", (e) => leaked.push(e));

await device.open();
const gotDisconnect = nextEvent(hid, "disconnect");
const openedInListener = [];
hid.addEventListener("disconnect", (e) => openedInListener.push(e.device.opened));
let closedInListener;
hid.addEventListener("disconnect", (e) => {
  closedInListener = e.device.close().then(() => "resolved", (err) => err.name);
});
const gotDisconnect2 = nextEvent(second.navigator.hid, "disconnect");
worker.natives[0].postMessage({ id: 9003, op: "__unplug", device: "100016009" });
const dEvent = await gotDisconnect;
await gotDisconnect2;
assert.ok(dEvent instanceof frame.window.HIDConnectionEvent);
assert.strictEqual(dEvent.device, device, "disconnect carries the same object");
assert.deepEqual(openedInListener, [true], "opened is still true inside the disconnect listener, as in Chrome");
assert.equal(await closedInListener, "resolved", "close() inside a disconnect listener resolves");
assert.equal(device.opened, false);
assert.equal(device2.opened, false);
assert.deepEqual(await hid.getDevices(), []);
const gotConnect = nextEvent(hid, "connect");
worker.natives[0].postMessage({ id: 9004, op: "__plug", device: "100016009" });
const cEvent = await gotConnect;
assert.strictEqual(cEvent.device, device, "connect carries the same object after replug (same id)");
assert.strictEqual((await hid.getDevices())[0], device);
log("unplug -> disconnect (opened=false in every frame); replug -> connect; remembered grant survives");
assert.equal(leaked.length, 0, "a granted origin embedded under another site hears nothing");
log("frames not same-origin with the top-level page get SecurityError and no events");

const byListener = makeFrame(worker);
const byHandler = makeFrame(worker);
const heardByListener = nextEvent(byListener.navigator.hid, "connect");
const heardByHandler = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("no onconnect")), 2000);
  byHandler.navigator.hid.onconnect = (e) => { clearTimeout(timer); resolve(e); };
});
await sleep(50);
let viaAttr = null;
hid.ondisconnect = (e) => (viaAttr = e);
worker.natives[0].postMessage({ id: 9005, op: "__unplug", device: "100016009" });
for (let i = 0; i < 50 && !viaAttr; i++) await sleep(10);
assert.ok(viaAttr, "ondisconnect fires");
worker.natives[0].postMessage({ id: 9006, op: "__plug", device: "100016009" });
assert.equal((await heardByListener).device.productName, "Test Board");
assert.equal((await heardByHandler).device.productName, "Test Board");
await sleep(50);
log("a page that only listens for connect, by listener or by onconnect, hears the replug");

const [bare] = await pick(frame, TEST_FILTER, "Serial-less");
assert.equal((await worker.popup({ type: "grants" }))[0].devices.find((d) => d.name === "Serial-less Board").remembered, false);
assert.ok(JSON.stringify(worker.store.session).includes("fake3"));
worker.natives[0].postMessage({ id: 9007, op: "__unplug", device: "fake3" });
await sleep(100);
assert.ok(!JSON.stringify(worker.store.session).includes("fake3"), "session grant dropped on unplug");
worker.natives[0].postMessage({ id: 9008, op: "__plug", device: "fake3" });
await sleep(100);
assert.ok(!(await hid.getDevices()).includes(bare), "serial-less device needs a new grant after replug");
log("serial-less grants live in storage.session and end with the attachment");

await device.open();
await device2.open();
assert.equal(device2.opened, true);
await device.forget();
assert.equal(device.opened, false);
assert.ok(!(await hid.getDevices()).includes(device));
await sleep(50);
assert.equal(device2.opened, false, "forget closes the device in sibling frames of the origin");
log("forget() revokes the grant everywhere");

const [unpluggedBoard] = await pick(frame, TEST_FILTER, "Test Board");
const leaving = nextEvent(hid, "disconnect");
worker.natives[0].postMessage({ id: 9009, op: "__unplug", device: "100016009" });
await leaving;
await unpluggedBoard.forget();
assert.ok(!(await worker.popup({ type: "grants" })).some((site) => site.devices.some((d) => d.name === "Test Board")));
worker.natives[0].postMessage({ id: 9010, op: "__plug", device: "100016009" });
await sleep(100);
assert.ok(!(await hid.getDevices()).includes(unpluggedBoard), "the forgotten device stays forgotten after replug");
log("forget() on an unplugged device resolves and removes the grant");

const [again] = await pick(frame, TEST_FILTER, "Test Board");
assert.strictEqual(again, device);
await again.open();
list = await worker.popup({ type: "grants" });
const entry = list[0].devices.find((d) => d.name === "Test Board");
await worker.popup({ type: "revoke", origin: list[0].origin, key: entry.key });
await sleep(50);
assert.equal(again.opened, false);
assert.ok(!(await hid.getDevices()).includes(again));
log("popup Remove revokes, closes, and the page notices");

const [crashing] = await pick(frame, TEST_FILTER, "Test Board");
await crashing.open();
const crashed = nextEvent(hid, "disconnect");
const restored = nextEvent(hid, "connect");
worker.natives[0].child.kill("SIGKILL");
const ce = await crashed;
assert.strictEqual(ce.device, crashing);
assert.equal(crashing.opened, false);
assert.equal((await rejection(crashing.sendReport(0, new Uint8Array(1)))).name, "InvalidStateError");
log("host crash -> disconnect and opened=false");
assert.strictEqual((await restored).device, crashing, "the restarted host brings the device back as connect");
assert.equal(worker.natives.length, 2, "the worker restarted the host without a page call");
assert.ok((await hid.getDevices()).includes(crashing), "grant intact");
await crashing.open();
await nextEvent(crashing, "inputreport");
await crashing.close();
log("the worker restarts a crashed host on its own and the page gets connect, then reopens");

const BOARD = "100016009";
const grantKeyOf = async (name) => {
  const [site] = await worker.popup({ type: "grants" });
  return { origin: site.origin, key: site.devices.find((d) => d.name === name).key };
};
await ask(worker.natives.at(-1), { op: "__slow", ms: 150 });
const revokedOpen = crashing.open();
await sleep(50);
await worker.popup({ type: "revoke", ...(await grantKeyOf("Test Board")) });
assert.equal((await rejection(revokedOpen)).name, "NotFoundError", "a grant revoked during open() fails the open");
assert.equal(crashing.opened, false);
await sleep(50);
assert.ok(!(await hostOpened(worker)).includes(BOARD), "the host closes the device nobody holds");
log("revoking while open() waits for the host rejects the open and closes the device");

await pick(frame, TEST_FILTER, "Test Board");
const doomed = makeFrame(worker);
const [doomedDevice] = await doomed.navigator.hid.getDevices();
doomedDevice.open();
await sleep(50);
doomed.ports.forEach((p) => p.disconnect());
await sleep(200);
await ask(worker.natives.at(-1), { op: "__slow", ms: 0 });
assert.ok(!(await hostOpened(worker)).includes(BOARD), "a frame gone during open() leaves the device closed");
const reloaded = makeFrame(worker);
const [reloadedDevice] = await reloaded.navigator.hid.getDevices();
await reloadedDevice.open();
await nextEvent(reloadedDevice, "inputreport");
await reloadedDevice.close();
log("a frame torn down during open() holds nothing; the next page opens and gets input");

for (const f of [frame, second, other, reloaded, byListener, byHandler, hostile]) f.ports.forEach((p) => p.disconnect());
await sleep(200);
const last = worker.natives.at(-1);
assert.equal(last.exitCode, 0, "host exits cleanly once the last frame is gone");
log("host disconnected after the last frame left; exit code 0");

worker.stop();

const unplugged = { vendorId: 0x1209, productId: 0x0001, productName: "Unplugged Board", serialNumber: "", deviceId: "gone1" };
const stale = makeWorker(FAKE, { timeScale: 1000, session: { sessionGrants: { [ORIGIN]: [unplugged] } } });
assert.equal((await stale.popup({ type: "grants" }))[0].devices[0].name, "Unplugged Board");
await makeFrame(stale).navigator.hid.getDevices();
assert.equal((await stale.popup({ type: "grants" })).length, 0, "the host's fresh list ends the stale grant");
stale.stop();
log("a session grant for a device unplugged while the host was stopped ends when the host starts");

const w8 = makeWorker(FAKE, { timeScale: 1000 });
const page8 = makeFrame(w8);
const [kept] = await pick(page8, TEST_FILTER, "Test Board");
await kept.open();
page8.workerStopped();
await sleep(100);
assert.equal(kept.opened, true, "the page reopened the device on the new worker connection");
await nextEvent(kept, "inputreport");
await kept.sendReport(0, new Uint8Array([1]));
log("a worker restart reopens the page's open devices; input and sendReport carry on");
const ungranted = makeWorker(FAKE, { timeScale: 1000 });
const lost = nextEvent(page8.navigator.hid, "disconnect");
const openedInLost = [];
page8.navigator.hid.addEventListener("disconnect", (e) => openedInLost.push(e.device.opened));
page8.workerStopped(ungranted);
assert.strictEqual((await lost).device, kept);
assert.deepEqual(openedInLost, [true], "opened is still true inside the disconnect listener");
assert.equal(kept.opened, false);
w8.stop();
ungranted.stop();
log("a device the restarted worker cannot reopen gets disconnect and opened=false");

const w9 = makeWorker(FAKE, { timeScale: 1000 });
const page9 = makeFrame(w9);
const [remembered] = await pick(page9, TEST_FILTER, "Test Board");
assert.equal(Object.keys(w9.store.local.grants ?? {}).length, 1);
const restarted = makeWorker(FAKE, { timeScale: 1000, local: w9.store.local });
page9.workerStopped(restarted);
await sleep(100);
await remembered.forget();
assert.equal((await restarted.popup({ type: "grants" })).length, 0, "forget removed the remembered grant");
w9.stop();
restarted.stop();
log("forget() on a freshly restarted worker still removes the remembered grant");

const lonely = makeWorker("/nonexistent/webhid-for-search-host");
const f = makeFrame(lonely);
assert.deepEqual(await f.navigator.hid.getDevices(), []);
const missing = await rejection(f.navigator.hid.requestDevice({ filters: TEST_FILTER }));
assert.equal(missing.name, "NotFoundError");
assert.match(missing.message, /brew install --cask momepp\/tap\/webhid-for-search/);
log("host missing: getDevices() -> [], requestDevice() -> NotFoundError with the install command");

console.log("ALL OK");
process.exit(0);
