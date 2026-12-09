import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
const checkOwner = owners.checkHttpPortOwner;
mock.module("../helpers/harper-http-owner", () => ({ ...owners, checkHttpPortOwner: (port: number, pid: number) => {
  seen.push({ port, pid });
  return checkOwner(port, pid, () => ({ pids: [987654], available: true, detail: "stub listener" }));
} }));

const { startHarper, stopHarper, HARPER_LOG_ARCHIVE_ENV } = await import("../helpers/harper-lifecycle");

test("startHarper retries a foreign HTTP listener with fresh ports and logs the cause", async () => {
  const root = mkdtempSync(join(tmpdir(), "flair-bind-retry-3310-"));
  const bin = join(root, "node_modules/harper/dist/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "harper.js"), `
    if (process.argv[2] === "install") process.exit(0);
    process.on("SIGTERM", () => process.stdout.write("shutdown evidence\\n", () => process.exit(0)));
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
    const error = await startHarper({ cwd: root, harperBinDir: root, installDir: root, readinessTimeoutMs: 100 })
      .then(instance => { returned = instance; return undefined; }, err => err as Error);
    expect(error).toBeInstanceOf(owners.PortInUseError);
    expect(seen.length).toBe(3);
    expect(new Set(seen.map(item => item.port)).size).toBe(3);
    expect(error?.message).toContain(`lost HTTP bind on port ${seen[2].port}`);
    expect(error?.message).toContain("pid 987654");
    const retries = messages.filter(message => message.includes("retrying with fresh ports"));
    expect(retries.length).toBe(2);
    for (const retry of retries) expect(retry).toContain("pid 987654");
    expect(readFileSync(join(root, "archive", basename(root), "process-output.log"), "utf8"))
      .toContain("shutdown evidence\n");
  } finally {
    if (archiveBefore === undefined) delete process.env[HARPER_LOG_ARCHIVE_ENV];
    else process.env[HARPER_LOG_ARCHIVE_ENV] = archiveBefore;
    console.log = log;
    globalThis.fetch = request;
    if (returned) await stopHarper(returned);
    rmSync(root, { recursive: true, force: true });
  }
});
