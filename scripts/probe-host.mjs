#!/usr/bin/env node
// Talks native messaging to a built webhid-for-search-host, the way the extension's worker does.
//
//   node scripts/probe-host.mjs <host-binary>
//       prints the device list as JSON
//   node scripts/probe-host.mjs <host-binary> --open <id> [--send <reportId> <hex>] [--wait <ms>]
//       opens the device, sends one output report, then prints each input report received
//       for <ms> (default 1000) as {"reportId": n, "hex": "..."} lines
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const binary = args.shift();
if (!binary) fail("usage: probe-host.mjs <host-binary> [--open <id> [--send <reportId> <hex>] [--wait <ms>]]");

const options = { wait: 1000 };
while (args.length) {
  const flag = args.shift();
  if (flag === "--open") options.open = args.shift();
  else if (flag === "--send") options.send = { reportId: Number(args.shift()), data: Buffer.from((args.shift() ?? "").replace(/\s+/g, ""), "hex") };
  else if (flag === "--wait") options.wait = Number(args.shift());
  else fail(`unknown argument ${flag}`);
}
if (options.send && options.open === undefined) fail("--send needs --open");

const host = spawn(binary, ["chrome-extension://probe/"], { stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();
const inputs = [];
let nextId = 1;
let buffered = Buffer.alloc(0);

host.stdout.on("data", (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
    const length = buffered.readUInt32LE(0);
    const message = JSON.parse(buffered.subarray(4, 4 + length).toString("utf8"));
    buffered = buffered.subarray(4 + length);
    dispatch(message);
  }
});

function dispatch(message) {
  if (message.id !== undefined) {
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    if (message.ok) waiter.resolve(message);
    else waiter.reject(new Error(`${message.error.name}: ${message.error.message}`));
  } else if (message.event === "input" && message.device === options.open) {
    inputs.push({ reportId: message.reportId, hex: Buffer.from(message.data, "base64").toString("hex") });
  }
}

function request(fields) {
  const id = nextId++;
  const frame = Buffer.from(JSON.stringify({ id, ...fields }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(frame.length);
  host.stdin.write(Buffer.concat([header, frame]));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${fields.op} timed out`));
    }, 5000);
    pending.set(id, { resolve, reject, timer });
  });
}

const exited = new Promise((resolve) => host.on("exit", (code, signal) => resolve({ code, signal })));

try {
  if (options.open === undefined) {
    const { devices } = await request({ op: "list" });
    console.log(JSON.stringify(devices, null, 2));
  } else {
    await request({ op: "open", device: options.open });
    try {
      if (options.send) {
        await request({ op: "send", device: options.open, type: "output", reportId: options.send.reportId, data: options.send.data.toString("base64") });
      }
      await new Promise((resolve) => setTimeout(resolve, options.wait));
      for (const input of inputs) console.log(JSON.stringify(input));
    } finally {
      await request({ op: "close", device: options.open });
    }
  }
} catch (error) {
  host.stdin.end();
  await exited;
  fail(error.message);
}

host.stdin.end();
const { code, signal } = await exited;
if (code !== 0) fail(`host exited with ${code ?? signal}`);

function fail(message) {
  console.error(message);
  process.exit(1);
}
