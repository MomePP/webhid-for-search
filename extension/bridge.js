// ISOLATED world: the only code that both talks to the page and holds chrome.* access.
// It never forwards a page's claim that the user agreed to anything: a grant is only requested after the
// user pressed Connect in the chooser below, and the chooser only reacts to trusted input.
(() => {
  "use strict";

  const TAG = "webhid-for-search";
  const KEEPALIVE_MS = 20_000;

  class RemoteError extends Error {
    constructor(name, message) {
      super(message);
      this.name = name;
    }
  }

  // ---- page side ----

  let pagePort = null;

  window.addEventListener("message", (event) => {
    if (pagePort || event.source !== window || !event.data || event.data[TAG] !== "connect" || !event.ports[0]) return;
    pagePort = event.ports[0];
    pagePort.onmessage = onPageMessage;
  });

  const octet = (value) => {
    if (!Number.isInteger(value) || value < 0 || value > 255) throw new RemoteError("TypeError", "reportId must be 0 to 255.");
    return value;
  };

  const handlers = {
    getDevices: () => call("getDevices"),
    requestDevice: ({ filters, exclusionFilters }) => requestDevice(filters, exclusionFilters),
    open: ({ device }) => call("open", { device: String(device) }),
    close: ({ device }) => call("close", { device: String(device) }),
    forget: ({ device }) => call("forget", { device: String(device) }),
    send: ({ device, kind, reportId, data }) => {
      if (kind !== "output" && kind !== "feature") throw new RemoteError("TypeError", "unknown report type");
      if (Object.prototype.toString.call(data) !== "[object ArrayBuffer]") throw new RemoteError("TypeError", "data must be an ArrayBuffer");
      return call("send", { device: String(device), kind, reportId: octet(reportId), data: toBase64(data) });
    },
    receive: async ({ device, reportId }) =>
      fromBase64(await call("receive", { device: String(device), reportId: octet(reportId) })),
  };

  async function onPageMessage({ data: request }) {
    const id = request?.id;
    try {
      if (!Object.hasOwn(handlers, request.op)) throw new RemoteError("TypeError", `unknown operation ${request.op}`);
      const value = await handlers[request.op](request);
      pagePort.postMessage({ id, ok: true, value }, value instanceof ArrayBuffer ? [value] : []);
    } catch (failure) {
      pagePort.postMessage({ id, ok: false, name: failure.name, message: failure.message });
    }
  }

  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let start = 0; start < bytes.length; start += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
    }
    return btoa(binary);
  }

  function fromBase64(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes.buffer;
  }

  // ---- worker side, connected on first use ----

  let worker = null;

  function workerConnection() {
    if (worker) return worker;
    const port = chrome.runtime.connect({ name: "webhid" });
    const connection = {
      port,
      pending: new Map(),
      nextId: 1,
      // A port message resets the worker's idle timer; without it an open but quiet device would lose its worker.
      keepalive: setInterval(() => port.postMessage({ ping: true }), KEEPALIVE_MS),
    };
    worker = connection;
    port.onMessage.addListener((message) => onWorkerMessage(connection, message));
    port.onDisconnect.addListener(() => {
      clearInterval(connection.keepalive);
      if (worker === connection) worker = null;
      for (const waiter of connection.pending.values()) {
        waiter.reject(new RemoteError("NetworkError", "The WebHID for Search extension stopped."));
      }
      connection.pending.clear();
      pagePort?.postMessage({ event: "reset" });
      chooser?.finish([]);
    });
    return connection;
  }

  function call(op, fields = {}) {
    const connection = workerConnection();
    return new Promise((resolve, reject) => {
      const id = connection.nextId++;
      connection.pending.set(id, { resolve, reject });
      connection.port.postMessage({ id, op, ...fields });
    });
  }

  function onWorkerMessage(connection, message) {
    if (message.id !== undefined) {
      const waiter = connection.pending.get(message.id);
      connection.pending.delete(message.id);
      if (!waiter) return;
      if (message.ok) waiter.resolve(message.value);
      else waiter.reject(new RemoteError(message.error.name, message.error.message));
      return;
    }
    switch (message.event) {
      case "input": {
        const data = fromBase64(message.data);
        pagePort?.postMessage({ event: "input", device: message.device, reportId: message.reportId, data }, [data]);
        break;
      }
      case "connect":
      case "disconnect":
      case "revoked":
        pagePort?.postMessage(message);
        break;
      case "candidates":
        chooser?.update(message.devices);
        break;
    }
  }

  // ---- requestDevice ----

  let choosing = false;
  let chooser = null;

  async function requestDevice(filters, exclusionFilters) {
    if (!navigator.userActivation?.isActive) {
      throw new RemoteError("SecurityError", "Must be handling a user gesture to show a permission request.");
    }
    if (choosing) throw new RemoteError("InvalidStateError", "A device chooser is already open.");
    choosing = true;
    try {
      const candidates = await call("choose", { filters, exclusionFilters });
      chooser = new Chooser(candidates);
      const picked = await chooser.result;
      if (picked.length === 0) {
        if (worker) call("cancelChoose").catch(() => {});
        throw new RemoteError("NotFoundError", "No device selected.");
      }
      return await call("grant", { devices: picked });
    } finally {
      chooser = null;
      choosing = false;
    }
  }

  const css = `
    :host { all: initial; }
    .backdrop {
      position: fixed; inset: 0; display: flex; justify-content: center; align-items: flex-start;
      padding-top: 12vh; background: rgba(0, 0, 0, 0.25);
      font: 13px/1.4 -apple-system, system-ui, sans-serif; color-scheme: light dark;
      --bg: #fff; --fg: #1d1d1f; --muted: #6e6e73; --line: #d2d2d7; --hover: #f2f2f7; --accent: #0a60ff; --accent-fg: #fff;
    }
    @media (prefers-color-scheme: dark) {
      .backdrop { --bg: #2c2c2e; --fg: #f5f5f7; --muted: #98989d; --line: #48484a; --hover: #3a3a3c; --accent: #0a84ff; }
    }
    .dialog {
      box-sizing: border-box; width: min(420px, calc(100vw - 32px)); padding: 16px; border-radius: 12px;
      background: var(--bg); color: var(--fg); box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35), 0 0 0 1px var(--line); outline: none;
    }
    h2 { margin: 0 0 12px; font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
    ul { margin: 0 0 12px; padding: 0; list-style: none; max-height: 260px; overflow: auto; border: 1px solid var(--line); border-radius: 8px; }
    li + li { border-top: 1px solid var(--line); }
    label { display: flex; gap: 8px; align-items: baseline; padding: 8px 10px; cursor: default; }
    label:hover { background: var(--hover); }
    .ids { margin-left: auto; color: var(--muted); font-variant-numeric: tabular-nums; }
    .empty { margin: 0 0 12px; padding: 14px 10px; text-align: center; color: var(--muted); border: 1px dashed var(--line); border-radius: 8px; }
    .actions { display: flex; justify-content: flex-end; gap: 8px; }
    button {
      font: inherit; padding: 5px 14px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg);
    }
    button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
    button:disabled { opacity: 0.45; }
    button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  `;

  function h(tag, attributes = {}, ...children) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    element.append(...children);
    return element;
  }

  const hex4 = (number) => number.toString(16).padStart(4, "0");

  /** A modal device list in a closed shadow root. Only trusted events count. */
  class Chooser {
    #selected = new Set();
    #devices;
    #list = h("ul", { role: "listbox", "aria-multiselectable": "true", "aria-label": "HID devices" });
    #empty = h("p", { class: "empty" }, "No compatible devices found.");
    #connect = h("button", { class: "primary", disabled: "" }, "Connect");
    #host = h("div");
    #previousFocus = document.activeElement;
    #onKey = (event) => {
      if (event.isTrusted && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.finish([]);
      }
    };
    #resolve;
    result = new Promise((resolve) => (this.#resolve = resolve));

    constructor(devices) {
      const cancel = h("button", {}, "Cancel");
      const dialog = h(
        "div",
        { class: "dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "title", tabindex: "-1" },
        h("h2", { id: "title" }, `${location.origin} wants to connect to a HID device`),
        this.#list,
        this.#empty,
        h("div", { class: "actions" }, cancel, this.#connect),
      );
      const backdrop = h("div", { class: "backdrop" }, dialog);

      backdrop.addEventListener("mousedown", (event) => {
        if (event.isTrusted && event.target === backdrop) this.finish([]);
      });
      cancel.addEventListener("click", (event) => event.isTrusted && this.finish([]));
      this.#connect.addEventListener("click", (event) => {
        if (event.isTrusted && this.#selected.size > 0) this.finish([...this.#selected]);
      });

      this.#host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483647;";
      const root = this.#host.attachShadow({ mode: "closed" });
      root.append(h("style", {}, css), backdrop);
      document.documentElement.append(this.#host);
      window.addEventListener("keydown", this.#onKey, true);

      this.update(devices);
      dialog.focus();
    }

    update(devices) {
      this.#devices = devices;
      const ids = new Set(devices.map((device) => device.id));
      for (const id of this.#selected) if (!ids.has(id)) this.#selected.delete(id);

      this.#list.replaceChildren(
        ...devices.map((device) => {
          const checkbox = h("input", { type: "checkbox" });
          checkbox.checked = this.#selected.has(device.id);
          checkbox.addEventListener("change", (event) => {
            if (!event.isTrusted) return;
            if (checkbox.checked) this.#selected.add(device.id);
            else this.#selected.delete(device.id);
            this.#refresh();
          });
          const name = device.productName || "Unknown HID device";
          return h(
            "li",
            { role: "option" },
            h("label", {}, checkbox, h("span", {}, name), h("span", { class: "ids" }, `${hex4(device.vendorId)}:${hex4(device.productId)}`)),
          );
        }),
      );
      this.#refresh();
    }

    #refresh() {
      this.#list.hidden = this.#devices.length === 0;
      this.#empty.hidden = this.#devices.length > 0;
      this.#connect.toggleAttribute("disabled", this.#selected.size === 0);
    }

    finish(ids) {
      window.removeEventListener("keydown", this.#onKey, true);
      this.#host.remove();
      this.#previousFocus?.focus?.();
      this.#resolve(ids);
    }
  }
})();
