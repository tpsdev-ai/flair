import { afterAll, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as net from "node:net";
import * as owners from "../helpers/harper-http-owner";

let nextPort = 45000;
mock.module("node:net", () => ({ ...net, createServer: () => {
  const server = new EventEmitter() as EventEmitter & {
    listen: (port: number, host: string, cb: () => void) => void;
    close: (cb: () => void) => void;
    address: () => { port: number };
  };
  let chosen = 0;
  server.listen = (port, _host, cb) => { chosen = port || nextPort++; queueMicrotask(cb); };
  server.close = cb => queueMicrotask(cb);
  server.address = () => ({ port: chosen });
  return server;
} }));

const seen: Array<{ port: number; pid: number }> = [];
let foreignAttempts = 3;
const checkOwner = owners.checkHttpPortOwner;
mock.module("../helpers/harper-http-owner", () => ({ ...owners, checkHttpPortOwner: (port: number, pid: number) => {
  if (!seen.some(item => item.pid === pid)) seen.push({ port, pid });
  return checkOwner(port, pid, () => ({
    pids: [seen.findIndex(item => item.pid === pid) < foreignAttempts ? 987654 : pid],
    available: true, detail: "stub listener", lines: [], unidentified: 0,
  }));
} }));

// The lifecycle helper reads HARPER_HTTP_URL at module load; clearing it (and
// HARPER_OPS_URL) first keeps this file on the local-spawn path even when the
// caller's shell exports them.
const savedHttpURL = process.env.HARPER_HTTP_URL;
const savedOpsURL = process.env.HARPER_OPS_URL;
delete process.env.HARPER_HTTP_URL;
delete process.env.HARPER_OPS_URL;

const { startHarper, stopHarper, HARPER_LOG_ARCHIVE_ENV } = await import("../helpers/harper-lifecycle");

afterAll(() => {
  if (savedHttpURL === undefined) delete process.env.HARPER_HTTP_URL;
  else process.env.HARPER_HTTP_URL = savedHttpURL;
  if (savedOpsURL === undefined) delete process.env.HARPER_OPS_URL;
  else process.env.HARPER_OPS_URL = savedOpsURL;
});

async function retryCase(collisions: number) {
  foreignAttempts = collisions;
  seen.length = 0;
  const root = mkdtempSync(join(tmpdir(), "flair-bind-retry-3310-"));
  const bin = join(root, "node_modules/harper/dist/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "harper.js"), `
    if (process.argv[2] === "install") process.exit(0);
    const marker = process.env.HTTP_PORT;
    process.on("SIGTERM", () => {
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      const child = require("node:child_process").spawn(process.execPath, ["-e",
        'setTimeout(() => { console.log("shutdown evidence " + process.env.HTTP_PORT); console.error("stderr evidence " + process.env.HTTP_PORT); }, 150);'
      ], { stdio: ["ignore", 1, 2], env });
      child.once("spawn", () => process.exit(0));
    });
    console.log("start " + marker);
    console.log("successfully started");
    setInterval(() => {}, 1000);
  `);
  const archiveBefore = process.env[HARPER_LOG_ARCHIVE_ENV];
  process.env[HARPER_LOG_ARCHIVE_ENV] = join(root, "archive");
  const messages: string[] = [];
  const log = console.log;
  const request = globalThis.fetch;
  console.log = (...args) => { messages.push(args.join(" ")); };
  globalThis.fetch = (async (url: string) => Response.json(String(url).endsWith("/HealthDetail")
    ? { ok: true } : { Memory: {}, Agent: {}, Relationship: {} })) as typeof fetch;
  let returned: Awaited<ReturnType<typeof startHarper>> | undefined;
  try {
    const error = await startHarper({ cwd: root, harperBinDir: root, readinessTimeoutMs: 1000 })
      .then(instance => { returned = instance; return undefined; }, err => err as Error);
    if (collisions === 3) {
      expect(error).toBeInstanceOf(owners.PortInUseError);
      expect(error?.message).toContain(`lost HTTP bind on port ${seen[2].port}`);
      expect(error?.message).toContain("pid 987654");
    } else {
      expect(error).toBeUndefined();
      expect(returned).toBeDefined();
      await stopHarper(returned!);
      returned = undefined;
    }
    expect(seen.length).toBe(collisions === 3 ? 3 : 2);
    expect(new Set(seen.map(item => item.port)).size).toBe(seen.length);
    const retries = messages.filter(message => message.includes("retrying with fresh ports"));
    expect(retries.length).toBe(collisions === 3 ? 2 : 1);
    for (const retry of retries) expect(retry).toContain("pid 987654");
    const archives = readdirSync(join(root, "archive"));
    expect(archives.length).toBe(1);
    for (const [index, attempt] of seen.entries()) {
      const filename = index < collisions ? `process-output-attempt-${index + 1}.log` : "process-output.log";
      const output = readFileSync(join(root, "archive", archives[0], filename), "utf8");
      expect(output).toContain(`start 127.0.0.1:${attempt.port}\n`);
      expect(output).toContain(`shutdown evidence 127.0.0.1:${attempt.port}\n`);
      expect(output).toContain(`stderr evidence 127.0.0.1:${attempt.port}\n`);
      for (const other of seen.filter(item => item !== attempt)) expect(output).not.toContain(`:${other.port}\n`);
    }
  } finally {
    if (returned) await stopHarper(returned);
    if (archiveBefore === undefined) delete process.env[HARPER_LOG_ARCHIVE_ENV];
    else process.env[HARPER_LOG_ARCHIVE_ENV] = archiveBefore;
    console.log = log;
    globalThis.fetch = request;
    rmSync(root, { recursive: true, force: true });
  }
}

test("startHarper retries a foreign HTTP listener with fresh ports and logs the cause", () => retryCase(3));
test("a failed attempt keeps its output after a later attempt becomes ready and stops", () => retryCase(1));

test.each([
  ["a held operations port", "Failed to bind HTTP listener for component 'operationsApi' to port 127.0.0.1:45001: address already in use by another process", 2],
  ["a held port without a named component", "Failed to bind socket listener to port 1883: address already in use by another process", 2],
  ["another bind failure", "Unable to bind to port 45001", 2],
  ["Node's inspector", "Starting inspector on 127.0.0.1:9229 failed: address already in use", 1],
])("a start that logs %s", async (_what, line, starts) => {
  foreignAttempts = 0;
  seen.length = 0;
  const root = mkdtempSync(join(tmpdir(), "flair-bind-message-"));
  const bin = join(root, "node_modules/harper/dist/bin");
  mkdirSync(bin, { recursive: true });
  // The first start logs the line, a later one does not.
  writeFileSync(join(bin, "harper.js"), `
    if (process.argv[2] === "install") process.exit(0);
    const fs = require("node:fs");
    const ports = ${JSON.stringify(join(root, "ports"))};
    const first = !fs.existsSync(ports);
    fs.appendFileSync(ports, process.env.HTTP_PORT + "\\n");
    if (first) console.error("[main/0] [error]: " + ${JSON.stringify(line)});
    console.log("successfully started");
    setInterval(() => {}, 1000);
  `);
  const request = globalThis.fetch;
  globalThis.fetch = (async (url: string) => Response.json(String(url).endsWith("/HealthDetail")
    ? { ok: true } : { Memory: {}, Agent: {}, Relationship: {} })) as typeof fetch;
  try {
    const instance = await startHarper({ cwd: root, harperBinDir: root, readinessTimeoutMs: 1000 });
    await stopHarper(instance);
    const ports = readFileSync(join(root, "ports"), "utf8").trim().split("\n");
    expect(ports.length).toBe(starts);
    expect(new Set(ports).size).toBe(starts);
    expect(instance.httpURL).toBe(`http://${ports.at(-1)}`);
  } finally {
    globalThis.fetch = request;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the installed Harper still logs a failed bind in these words", () => {
  const source = readFileSync(join(import.meta.dirname, "../../node_modules/harper/dist/server/threads/threadServer.js"), "utf8");
  expect(source).toContain("`Unable to bind to port ${port}`");
  expect(source).toContain("`Failed to bind ${owner?.protocol_name ?? 'socket'} listener${owner?.name ? ` for component '${owner.name}'` : ''} to port ${port}: address already in use by another process`");
});
