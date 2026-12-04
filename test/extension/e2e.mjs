import vm from "node:vm";
import fs from "node:fs";
import { spawn } from "node:child_process";

const ROOT = new URL("../..", import.meta.url).pathname;
export const ORIGIN = "https://code-coach.gogoboard.org";
const read = (f) => fs.readFileSync(`${ROOT}/extension/${f}`, "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakePort {
  msgL = []; discL = []; peer = null; closed = false;
  constructor(name) {
    this.name = name;
    this.onMessage = { addListener: (f) => this.msgL.push(f) };
    this.onDisconnect = { addListener: (f) => this.discL.push(f) };
  }
  postMessage(m) {
    if (this.closed) throw new Error("port closed");
    const copy = JSON.parse(JSON.stringify(m));
    setImmediate(() => this.peer.msgL.forEach((f) => f(copy)));
  }
  disconnect() {
    this.closed = true;
    const peer = this.peer;
    setImmediate(() => { peer.closed = true; peer.discL.forEach((f) => f()); });
  }
}

function nativePort(hostPath, chrome) {
  const port = new FakePort("native");
  const child = spawn(hostPath, ["chrome-extension://test/"], { stdio: ["pipe", "pipe", "inherit"] });
  let buffer = Buffer.alloc(0);
  const gone = (message) => { chrome.runtime.lastError = message && { message }; port.discL.forEach((f) => f()); chrome.runtime.lastError = undefined; };
  child.on("error", () => gone("Specified native messaging host not found."));
  child.on("exit", (code) => { port.exitCode = code; if (!port.closed) gone(`host exited ${code}`); });
  child.stdin.on("error", () => {}); // a write racing the host's exit; Chrome reports that as the disconnect above
  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
      const n = buffer.readUInt32LE(0);
      const message = JSON.parse(buffer.subarray(4, 4 + n).toString());
      buffer = buffer.subarray(4 + n);
      port.msgL.forEach((f) => f(message));
    }
  });
  port.postMessage = (m) => {
    const body = Buffer.from(JSON.stringify(m));
    const head = Buffer.alloc(4); head.writeUInt32LE(body.length);
    child.stdin.write(Buffer.concat([head, body]));
  };
  port.disconnect = () => { port.closed = true; child.stdin.end(); };
  port.child = child;
  return port;
}

export function makeWorker(hostPath, { timeScale = 1, session = {} } = {}) {
  const listeners = { connect: [], message: [] };
  const store = { local: {}, session: structuredClone(session) };
  const area = (o) => ({
    get: async (k) => (k in o ? { [k]: structuredClone(o[k]) } : {}),
    set: async (v) => { Object.assign(o, structuredClone(v)); },
  });
  const natives = [];
  const chrome = {
    runtime: {
      id: "ext", lastError: undefined, getURL: (path) => `chrome-extension://ext/${path}`,
      onConnect: { addListener: (f) => listeners.connect.push(f) },
      onMessage: { addListener: (f) => listeners.message.push(f) },
      connectNative: () => { const p = nativePort(hostPath, chrome); natives.push(p); return p; },
    },
    storage: { local: area(store.local), session: area(store.session) },
  };
  const ctx = vm.createContext({ chrome, setTimeout: (f, ms) => setTimeout(f, ms / timeScale), clearTimeout, URL, console, structuredClone });
  vm.runInContext(read("background.js"), ctx, { filename: "background.js" });
  return {
    store, natives, listeners,
    popup: (message) => new Promise((resolve) => listeners.message.forEach((f) => f(message, { id: "ext", url: "chrome-extension://ext/popup.html" }, resolve))),
    stop: () => natives.forEach((p) => p.child.kill()),
  };
}

class FakeElement {
  constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {}; this.style = {}; this.hidden = false; this.checked = false; this.removed = false; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  removeAttribute(k) { delete this.attributes[k]; }
  getAttributeNames() { return Object.keys(this.attributes); }
  get isConnected() { return !this.removed; }
  showPopover() { this.popoverOpen = true; }
  hidePopover() { this.popoverOpen = false; }
  matches(selector) { return selector === ":popover-open" && Boolean(this.popoverOpen); }
  toggleAttribute(k, on) { if (on) this.attributes[k] = ""; else delete this.attributes[k]; }
  #wrap(n) { if (typeof n !== "string") return n; const t = new FakeElement("#text"); t.text = n; return t; }
  append(...nodes) { this.children.push(...nodes.map((n) => this.#wrap(n))); }
  replaceChildren(...nodes) { this.children = nodes.map((n) => this.#wrap(n)); }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  attachShadow() { return (this.shadow = new FakeElement("#shadow")); }
  remove() { this.removed = true; }
  focus() {}
  fire(type, event = {}) { (this.listeners[type] ?? []).forEach((f) => f({ isTrusted: true, target: this, ...event })); }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
  get label() { return this.all().filter((e) => e.tagName === "#text").map((e) => e.text).join(" "); }
}

export function makeFrame(worker, { active = true, origin = ORIGIN, top = origin } = {}) {
  const listeners = {};
  const documentElement = new FakeElement("html");
  let clock = 0;
  const sandbox = {
    console, setInterval, clearInterval, setTimeout, btoa, atob, MessageChannel, Event, EventTarget, DOMException,
    isSecureContext: true, location: { origin },
    document: { documentElement, createElement: (t) => new FakeElement(t), activeElement: null },
    performance: { now: () => clock },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    addEventListener: (t, f) => (listeners[t] ??= []).push(f),
    removeEventListener: (t, f) => (listeners[t] = (listeners[t] ?? []).filter((g) => g !== f)),
    postMessage(data, _origin, ports) { setImmediate(() => (listeners.message ?? []).forEach((f) => f({ source: self, data, ports }))); },
    dispatchWindow: (type, event) => (listeners[type] ?? []).forEach((f) => f(event)),
  };
  let self;
  sandbox.window = sandbox;
  class Navigator {}
  sandbox.Navigator = Navigator;
  sandbox.navigator = Object.assign(new Navigator(), { userActivation: { isActive: active } });
  const ports = [];
  sandbox.chrome = {
    runtime: {
      connect: ({ name }) => {
        const mine = new FakePort(name), theirs = new FakePort(name);
        mine.peer = theirs; theirs.peer = mine;
        theirs.sender = { origin, url: `${origin}/x`, tab: { url: `${top}/` } };
        ports.push(mine);
        const target = worker;
        setImmediate(() => target.listeners.connect.forEach((f) => f(theirs)));
        return mine;
      },
    },
  };
  const ctx = vm.createContext(sandbox);
  self = vm.runInContext("globalThis", ctx);
  vm.runInContext(read("bridge.js"), ctx, { filename: "bridge.js" });
  vm.runInContext(read("page.js"), ctx, { filename: "page.js" });
  return {
    window: sandbox, navigator: sandbox.navigator, ports, activation: (on) => (sandbox.navigator.userActivation.isActive = on),
    chooser: () => documentElement.children.filter((c) => !c.removed).at(-1)?.shadow,
    /** The worker's end of every port goes away, as when the service worker stops; later connections reach `next`. */
    workerStopped(next = worker) { worker = next; ports.filter((p) => !p.closed).forEach((p) => p.peer.disconnect()); },
    async untilChooser() { for (let i = 0; i < 200; i++) { const c = this.chooser(); if (c) return c; await sleep(10); } throw new Error("no chooser"); },
    /** A trusted pointer press on the page, outside any chooser. */
    gesture: () => sandbox.dispatchWindow("pointerdown", { isTrusted: true }),
    /** Moves the page's clock, which the chooser's click guard reads. */
    skip: (ms) => (clock += ms),
  };
}
