/**
 * flair#3232 slice 0: `flair status` reads /Health with no Authorization
 * header and does not retry a 401 with the admin credential. When no probed
 * /Health succeeds, a 401 is reported as a 401, not as "unreachable", and the
 * port of the reported URL is not offered as a Flair daemon.
 *
 * Drives the real `flair status` action and the real health check from
 * src/cli.ts in-process, against HTTP servers on 127.0.0.1 (Bun.serve,
 * ephemeral ports) that record each request's path and Authorization header.
 * A fetch guard refuses any request whose URL is not one of those servers,
 * except one discovery port that one case maps onto a fake server; the fake
 * servers do not redirect. HOME is a scratch directory. mock.module is
 * process-global, hence unit-isolated.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_ROOT = mkdtempSync(join(tmpdir(), "flair-3232-"));
const ENV_KEYS = ["HOME", "FLAIR_URL", "FLAIR_TARGET", "ROOTPATH", "FLAIR_ADMIN_PASS", "HDB_ADMIN_PASSWORD", "FLAIR_AGENT_ID"] as const;
const SAVED_ENV: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) SAVED_ENV[key] = process.env[key];
process.env.HOME = join(TEST_ROOT, "import-home");
for (const key of ENV_KEYS) if (key !== "HOME") delete process.env[key];

mock.module("node:os", () => {
  const actual = { ...require("node:os") };
  return { ...actual, homedir: () => process.env.HOME || actual.homedir() };
});

// The version nudge and registry line are not under test; keep them off the
// network and off npm.
const realVersionCheck = { ...(await import("../../src/version-check.js")) };
mock.module("../../src/version-check.js", () => ({
  ...realVersionCheck,
  checkVersion: async (installed: string) => ({ installed, latest: null, source: "unavailable" }),
}));
const realRegistry = { ...(await import("../../src/lib/npm-registry.js")) };
mock.module("../../src/lib/npm-registry.js", () => ({
  ...realRegistry,
  resolveRegistryNotice: async () => ({ line: null, error: null }),
}));

// Importing src/cli.ts binds the real health check into the status module.
await import("../../src/cli.ts");
const { Command } = await import("commander");
const { register } = await import("../../src/commands/status.ts");

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (SAVED_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED_ENV[key];
  }
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

type Seen = { path: string; authorization: string | null };
type Fake = { url: string; port: number; seen: Seen[] };

const realFetch = globalThis.fetch;
const allowedPorts = new Set<string>();
/** Fixed local port -> fake server port, for a fixed port the test does not bind. */
const mappedPorts = new Map<string, string>();
/** One of the ports status.ts probes for a Flair daemon on another port. */
const DISCOVERY_PORT = 19926;
const servers: Array<ReturnType<typeof Bun.serve>> = [];
let refused: string[] = [];
let home = "";
let savedPass: Record<"FLAIR_ADMIN_PASS" | "HDB_ADMIN_PASSWORD", string | undefined>;

function fakeServer(respond: (path: string) => Response): Fake {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push({ path, authorization: req.headers.get("authorization") });
      return respond(path);
    },
  });
  servers.push(server);
  allowedPorts.add(String(server.port));
  return { url: `http://127.0.0.1:${server.port}`, port: server.port as number, seen };
}

function writeConfigPort(port: number): void {
  mkdirSync(join(home, ".flair"), { recursive: true });
  writeFileSync(join(home, ".flair", "config.yaml"), `port: ${port}\n`);
}

/** Point the resolver at `port` through Harper's own record, which outranks the per-user file; the fallback then has a stale port to fall back from. */
function writeRecordedPort(port: number): void {
  mkdirSync(join(home, ".flair", "data"), { recursive: true });
  writeFileSync(join(home, ".flair", "data", "harper-config.yaml"), `http:\n  port: ${port}\n`);
}

/** A port whose listener was just stopped; the fetch guard refuses it as well. */
function closedPort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = server.port as number;
  server.stop(true);
  return port;
}

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

async function runStatus(args: string[]): Promise<{ output: string; exitCode: number | undefined | null }> {
  const lines: string[] = [];
  const capture = (...items: unknown[]) => { lines.push(items.map(String).join(" ")); };
  const logSpy = spyOn(console, "log").mockImplementation(capture);
  const errSpy = spyOn(console, "error").mockImplementation(capture);
  const exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => { throw new ExitCalled(code); }) as any);
  let exitCode: number | undefined | null = null;
  try {
    const program = new Command();
    register(program);
    await program.parseAsync(["status", ...args], { from: "user" });
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
    exitCode = err.code;
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { output: stripAnsi(lines.join("\n")), exitCode };
}

beforeEach(() => {
  home = mkdtempSync(join(TEST_ROOT, "home-"));
  process.env.HOME = home;
  savedPass = { FLAIR_ADMIN_PASS: process.env.FLAIR_ADMIN_PASS, HDB_ADMIN_PASSWORD: process.env.HDB_ADMIN_PASSWORD };
  process.env.FLAIR_ADMIN_PASS = "fixture-flair-admin-pass";
  process.env.HDB_ADMIN_PASSWORD = "fixture-hdb-admin-pass";
  refused = [];
  spyOn(globalThis, "fetch").mockImplementation((async (input: any, init?: any) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1" && allowedPorts.has(url.port)) return realFetch(input, init);
    const mapped = url.hostname === "127.0.0.1" && !(input instanceof Request) ? mappedPorts.get(url.port) : undefined;
    if (mapped !== undefined) {
      url.port = mapped;
      return realFetch(url.href, init);
    }
    refused.push(url.href);
    throw new TypeError(`test fetch guard refused ${url.href}`);
  }) as typeof fetch);
});

afterEach(() => {
  mock.restore();
  for (const server of servers.splice(0)) server.stop(true);
  allowedPorts.clear();
  mappedPorts.clear();
  for (const key of ["FLAIR_ADMIN_PASS", "HDB_ADMIN_PASSWORD"] as const) {
    if (savedPass[key] === undefined) delete process.env[key];
    else process.env[key] = savedPass[key];
  }
  rmSync(home, { recursive: true, force: true });
});

describe("flair#3232: status sends no credential to /Health", () => {
  test("a 401 from /Health is not retried with a credential and is reported as a 401", async () => {
    const fake = fakeServer(() => new Response("auth required", { status: 401 }));

    const { output, exitCode } = await runStatus(["--url", fake.url]);

    expect(fake.seen).toEqual([{ path: "/Health", authorization: null }]);
    expect(output).toContain("/Health probe returned 401");
    expect(output).toContain(`Probed URL:  ${fake.url}`);
    expect(output).not.toMatch(/unreachable|nothing answered/i);
    expect(exitCode).toBe(1);
  }, 20_000);

  test("a 401 from the configured alternate port is not retried with a credential and is reported as a 401", async () => {
    const alt = fakeServer(() => new Response("auth required", { status: 401 }));
    const primaryPort = closedPort();
    writeRecordedPort(primaryPort);
    writeConfigPort(alt.port);

    const { output, exitCode } = await runStatus([]);

    expect(refused).toContain(`http://127.0.0.1:${primaryPort}/Health`);
    expect(alt.seen).toEqual([{ path: "/Health", authorization: null }]);
    expect(output).toContain("/Health probe returned 401");
    expect(output).toContain(`Probed URL:  ${alt.url}`);
    expect(output).not.toMatch(/unreachable|nothing answered/i);
    expect(exitCode).toBe(1);
  }, 20_000);

  test("a 200 from /Health still reports the instance running", async () => {
    const fake = fakeServer((path) =>
      path === "/Health"
        ? Response.json({ ok: true, version: "0.0.0-fixture" })
        : new Response("auth required", { status: 401 }));

    const { output, exitCode } = await runStatus(["--url", fake.url]);

    expect(fake.seen.filter((r) => r.path === "/Health")).toEqual([{ path: "/Health", authorization: null }]);
    expect(output).toContain("running");
    expect(output).not.toMatch(/unreachable|returned 401/i);
    expect(exitCode).toBeNull();
  }, 20_000);

  test("a 401 at the resolved port and a 200 at the configured alternate port reports running and exits 0", async () => {
    const primary = fakeServer(() => new Response("auth required", { status: 401 }));
    const alt = fakeServer((path) =>
      path === "/Health"
        ? Response.json({ ok: true, version: "0.0.0-fixture" })
        : new Response("auth required", { status: 401 }));
    writeRecordedPort(primary.port);
    writeConfigPort(alt.port);

    const { output, exitCode } = await runStatus([]);

    expect(primary.seen).toEqual([{ path: "/Health", authorization: null }]);
    expect(alt.seen.filter((r) => r.path === "/Health")).toEqual([{ path: "/Health", authorization: null }]);
    expect(output).toContain("running");
    expect(output).toContain(alt.url);
    expect(output).not.toMatch(/unreachable|returned 401/i);
    expect(exitCode).toBeNull();
    expect(process.exitCode ?? 0).toBe(0);
  }, 20_000);

  test("a 401 on a discovery port that is the configured port is not offered as a Flair daemon", async () => {
    const listener = fakeServer(() => new Response("auth required", { status: 401 }));
    mappedPorts.set(String(DISCOVERY_PORT), String(listener.port));
    const primaryPort = closedPort();
    writeRecordedPort(primaryPort);
    writeConfigPort(DISCOVERY_PORT);

    const { output, exitCode } = await runStatus([]);

    expect(output).toContain("/Health probe returned 401");
    expect(output).toContain(`Probed URL:  http://127.0.0.1:${DISCOVERY_PORT}`);
    expect(output).not.toContain("Found a Flair daemon");
    expect(refused).toContain("http://127.0.0.1:19925/Health");
    expect(listener.seen.filter((r) => r.authorization !== null)).toEqual([]);
    expect(output).not.toMatch(/unreachable|nothing answered/i);
    expect(exitCode).toBe(1);
  }, 20_000);

  test("a typed --port is the only port that is asked (flair#3676)", async () => {
    const configured = fakeServer(() => Response.json({ ok: true, version: "0.0.0-fixture" }));
    const primaryPort = closedPort();
    writeConfigPort(configured.port);

    const { output, exitCode } = await runStatus(["--port", String(primaryPort)]);

    expect(refused).toEqual([`http://127.0.0.1:${primaryPort}/Health`]);
    expect(configured.seen).toEqual([]);
    expect(output).toContain("unreachable");
    expect(output).not.toContain("config.yaml");
    expect(exitCode).toBe(1);
  }, 20_000);
});
