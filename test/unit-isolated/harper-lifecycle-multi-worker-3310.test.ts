import { afterEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as net from "node:net";
import * as owners from "../helpers/harper-http-owner";

// Drive startHarper with the unit-isolated spawn harness (see
// harper-http-bind-retry-3310): no real port is bound, the child is a stub
// script, and HTTP answers come from a stubbed fetch. This exercises the
// acceptedRouteRefusal expression at the real call site, not a copy of it.
let nextPort = 46000;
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

mock.module("../helpers/harper-http-owner", () => ({ ...owners, checkHttpPortOwner: () => ({ owned: true }) }));

const { startHarper, stopHarper } = await import("../helpers/harper-lifecycle");
type HarperInstance = Awaited<ReturnType<typeof startHarper>>;

const schema = { Memory: {}, Agent: {}, Relationship: {} };
const realFetch = globalThis.fetch;
const roots: string[] = [];
const instances: HarperInstance[] = [];

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "flair-lifecycle-mw-3310-"));
  const bin = join(root, "node_modules/harper/dist/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "harper.js"), `
    if (process.argv[2] === "install") process.exit(0);
    console.log("successfully started");
    setInterval(() => {}, 1000);
  `);
  roots.push(root);
  return root;
}

function refusalFetch(): typeof fetch {
  return (async (url: string | URL | Request) =>
    String(url).endsWith("/HealthDetail")
      ? Response.json({ error: "multi_worker_unsupported" }, { status: 503 })
      : Response.json(schema)) as typeof fetch;
}

afterEach(async () => {
  for (const instance of instances.splice(0)) {
    try { await stopHarper(instance); } catch { /* the test's own failure is the report */ }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  globalThis.fetch = realFetch;
}, 30_000);

describe("startHarper forwards the configured refusal only for threads > 1 with multiWorkerUnsafe false", () => {
  test("threads 2 with multiWorkerUnsafe false becomes ready on the refusal", async () => {
    globalThis.fetch = refusalFetch();
    const root = fixtureRoot();
    const instance = await startHarper({
      cwd: root, harperBinDir: root, readinessTimeoutMs: 250,
      threads: 2, multiWorkerUnsafe: false,
    });
    instances.push(instance);
    expect(instance.httpURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  }, 30_000);

  for (const [label, opts] of [
    ["no options", {}],
    ["threads 2 and no unsafe flag", { threads: 2 }],
    ["threads 2 and multiWorkerUnsafe true", { threads: 2, multiWorkerUnsafe: true }],
    ["threads 1 with multiWorkerUnsafe false", { threads: 1, multiWorkerUnsafe: false }],
  ] as const) {
    test(`${label} does not become ready on the refusal`, async () => {
      globalThis.fetch = refusalFetch();
      const root = fixtureRoot();
      await expect(startHarper({ cwd: root, harperBinDir: root, readinessTimeoutMs: 250, ...opts }))
        .rejects.toThrow(/did not become ready/);
    }, 30_000);
  }
});
