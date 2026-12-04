#!/usr/bin/env node
import fs from "node:fs";
const all = JSON.parse(fs.readFileSync(new URL("./gogo-devices.json", import.meta.url)));
const serialless = { ...all[0], id: "fake3", productName: "Serial-less Board", serialNumber: "" };
const attached = new Map([...all, serialless].map((d) => [d.id, d]));
const gone = new Map();
const open = new Set();
let openDelay = 0;

process.stdout.on("error", () => process.exit(0));

function emit(message) {
  const body = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([head, body]));
}
const fail = (id, name, message) => emit({ id, ok: false, error: { name, message } });

let counter = 0;
setInterval(() => {
  for (const device of open) {
    const data = Buffer.alloc(63, counter++ & 0xff);
    emit({ event: "input", device, reportId: 0, data: data.toString("base64") });
  }
}, 40);

async function handle(request) {
  const { id, op, device } = request;
  switch (op) {
    case "list": return emit({ id, ok: true, devices: [...attached.values()] });
    case "open":
      if (!attached.has(device)) return fail(id, "NotFoundError", "no device");
      if (openDelay) await new Promise((r) => setTimeout(r, openDelay));
      open.add(device);
      return emit({ id, ok: true });
    case "close":
      if (!attached.has(device)) return fail(id, "NotFoundError", "no device");
      open.delete(device);
      return emit({ id, ok: true });
    case "send":
      if (!open.has(device)) return fail(id, "InvalidStateError", "not open");
      if (request.reportId !== 0) return fail(id, "NotAllowedError", "protected");
      emit({ id, ok: true });
      return emit({ event: "input", device, reportId: request.reportId, data: request.data });
    case "receive":
      if (!open.has(device)) return fail(id, "InvalidStateError", "not open");
      return emit({ id, ok: true, data: Buffer.from([request.reportId, 9, 8, 7]).toString("base64") });
    case "__slow":
      openDelay = request.ms;
      return emit({ id, ok: true });
    case "__opened":
      return emit({ id, ok: true, devices: [...open] });
    case "__unplug": {
      const d = attached.get(device);
      attached.delete(device); open.delete(device); gone.set(device, d);
      emit({ id, ok: true });
      return emit({ event: "removed", device });
    }
    case "__plug": {
      const d = gone.get(device);
      attached.set(device, d);
      emit({ id, ok: true });
      return emit({ event: "added", device: d });
    }
  }
  fail(id, "NetworkError", "unknown op");
}

let buffer = Buffer.alloc(0);
let queue = Promise.resolve();
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
    const n = buffer.readUInt32LE(0);
    const request = JSON.parse(buffer.subarray(4, 4 + n).toString());
    buffer = buffer.subarray(4 + n);
    queue = queue.then(() => handle(request));
  }
});
process.stdin.on("end", () => process.exit(0));
