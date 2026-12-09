import { expect, mock, test } from "bun:test";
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

const { startHarper, stopHarper, HARPER_LOG_ARCHIVE_ENV } = await import("../helpers/harper-lifecycle");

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
      const child = require("node:child_process").spawn(process.execPath, ["-e",
        'setTimeout(() => { console.log("shutdown evidence " + process.env.HTTP_PORT); console.error("stderr evidence " + process.env.HTTP_PORT); }, 150);'
      ], { stdio: ["ignore", 1, 2], env: process.env });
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
