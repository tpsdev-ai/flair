/**
 * principal-admin-cli-3489.test.ts — flair#3489 slice 2a CLI.
 *
 * The first instance is a component copy of the built `dist/` with the
 * `AgentAdminMutation` resource module removed, so its served HTTP and
 * operations ports are a real Harper's. The built CLI runs against it:
 * `disable` warns once and exits 0, and the stored row shows
 * `deactivated` with a larger numeric version and a later `updatedAt`;
 * `enable` and `promote` refuse, and the whole row and its numeric version are
 * unchanged. A `Bun.serve` stub, not Harper, answers the three malformed 405
 * envelopes; those cases count the operations requests the stub receives.
 *
 * The second instance serves the route. The built CLI runs recheck on a fenced
 * row, an unfenced row and a row without `updatedAt`, and promote on a stored
 * service-kind row; each compares the whole Agent row and its numeric version.
 * The non-admin 403 and absent-id 404 cases POST directly to the resource, not
 * through the CLI.
 *
 * This file runs in the regular integration shards; it makes no claim about
 * which Harper versions run it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { spawnCli } from "../helpers/build-cli-once.js";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";
import {
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
  startHarper,
  stopHarper,
  type HarperInstance,
} from "../helpers/harper-lifecycle";

const MODULE_REL = join("dist", "resources", "zz-test-principal-cli-3489.js");
const ROUTE_MODULE = join("dist", "resources", "AgentAdminMutation.js");
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);

const RESOURCE_SRC = `import { Resource, databases } from "harper";
import { agentWriteOutcomeUnknown, clearAgentWriteOutcomeFence, markAgentWriteOutcomeUnknown } from "./agent-write-lock.js";
export class PrincipalCli3489 extends Resource {
  async post(data) {
    const table = databases.flair.Agent;
    if (data.op === "row-version") {
      const source = typeof table.getEntry === "function" ? table : table.primaryStore;
      const entry = typeof source?.getEntry === "function" ? source.getEntry(String(data.id), { uncachedRead: true }) : undefined;
      return { version: entry === undefined ? null : entry.version };
    }
    if (data.op === "fence") return { fenced: agentWriteOutcomeUnknown(String(data.id)) };
    if (data.op === "mark") { markAgentWriteOutcomeUnknown(String(data.id)); return { marked: true }; }
    if (data.op === "clear") { clearAgentWriteOutcomeFence(String(data.id)); return { cleared: true }; }
    return { error: "unknown test op" };
  }
}
`;

function expectedHarperRoot(): string {
  const binDir = process.env.FLAIR_TEST_HARPER_BIN_DIR;
  return realpathSync(join(binDir ? binDir : resolve("."), "node_modules", "harper"));
}

function linkComponentDependencies(dir: string): void {
  const modules = join(dir, "node_modules");
  mkdirSync(modules);
  symlinkSync(expectedHarperRoot(), join(modules, "harper"), "dir");
  const deps = Object.keys(JSON.parse(readFileSync(resolve("package.json"), "utf8")).dependencies ?? {});
  for (const name of deps) {
    if (name === "harper" || name.startsWith("@types/")) continue;
    const target = join(modules, name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(resolve("node_modules", name)), target, "dir");
  }
}

/**
 * A private component copy. `omitRoute` removes the AgentAdminMutation module
 * from the served set; the second instance keeps it for the refusal cases.
 */
function buildApp(omitRoute: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), `flair-3489-principal-cli-${omitRoute ? "no-route" : "route"}-`));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(dir, name), { recursive: true });
  }
  if (!existsSync(join(dir, ROUTE_MODULE))) throw new Error("principal-admin-cli-3489: dist/ is not built — run `bun run build` first");
  if (omitRoute) {
    rmSync(join(dir, ROUTE_MODULE));
    if (existsSync(join(dir, ROUTE_MODULE))) throw new Error("the route module was not omitted");
  }
  writeFileSync(join(dir, MODULE_REL), RESOURCE_SRC);
  linkComponentDependencies(dir);
  return dir;
}

let harper: HarperInstance | undefined;
let routeHarper: HarperInstance | undefined;
let appDir: string;
let routeAppDir: string;
let routePauseDir: string;
const homes: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
const fronts = harperShapedFronts();

function main(): HarperInstance {
  if (!harper) throw new Error("the instance is not running");
  return harper;
}

function routed(): HarperInstance {
  if (!routeHarper) throw new Error("the route-serving instance is not running");
  return routeHarper;
}

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: not this file's own Harper");
}

function adminAuthOf(h: HarperInstance): string {
  return `Basic ${Buffer.from(`${h.admin.username}:${h.admin.password}`).toString("base64")}`;
}

async function opsAt(h: HarperInstance, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function testResourceAt(h: HarperInstance, body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${h.httpURL}/PrincipalCli3489`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text);
}

async function testResource(body: Record<string, unknown>): Promise<any> {
  return testResourceAt(main(), body);
}

async function storedAgentRows(id: string): Promise<any[]> {
  const result = await opsAt(main(), {
    operation: "search_by_value", database: "flair", table: "Agent",
    search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
  });
  if (result.status >= 300) throw new Error(`the Agent lookup for ${id} answered ${result.status}`);
  const rows = Array.isArray(result.body) ? result.body : result.body?.results;
  if (!Array.isArray(rows)) throw new Error(`the Agent lookup for ${id} was not a row array`);
  return rows;
}

async function storedAgent(id: string): Promise<any> {
  return (await storedAgentRows(id))[0];
}

async function seedAgent(id: string, fields: Record<string, unknown>): Promise<void> {
  const now = new Date().toISOString();
  const result = await opsAt(main(), {
    operation: "upsert", database: "flair", table: "Agent",
    records: [{ id, name: id, publicKey: "pending", createdAt: now, updatedAt: now, ...fields }],
  });
  if (result.status >= 300) throw new Error(`seed ${id} failed: ${result.status} ${JSON.stringify(result.body)}`);
}

/** A HOME-isolated environment for one built-CLI run. */
function cliEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key) && key !== "ROOTPATH"),
  );
  return { ...env, HOME: home, USERPROFILE: home };
}

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "flair-3489-principal-cli-home-"));
  homes.push(home);
  return home;
}

/** One HOME-isolated built-CLI run. Output is collected on close. */
function runCli(args: string[], instance: HarperInstance = main()): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env = cliEnv(newHome());
  return new Promise((resolveRun, reject) => {
    const child = spawnCli(args, { env, timeout: 90_000 });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    // `close` fires after every stream is drained; `exit` can precede it.
    child.on("close", (code, signal) => {
      if (signal !== null) reject(new Error(`CLI terminated by ${signal} (${args.join(" ")})`));
      else resolveRun({ code, stdout, stderr });
    });
  });
}

const warningCount = (stderr: string) => stderr.split("\n").filter((line) => line.startsWith("warning:")).length;

function localArgs(verb: string, id: string, h: HarperInstance = main()): string[] {
  return ["principal", verb, id, "--ops-port", String(new URL(h.opsURL).port), "--admin-pass", h.admin.password];
}

/** Poll for one pause marker file, up to `ms`. */
async function waitForFile(path: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/** Clear the four markers one pause point leaves behind, then arm it. */
function armPoint(point: string): void {
  for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(routePauseDir, `${marker}.${point}`), { force: true });
  writeFileSync(join(routePauseDir, `arm.${point}`), "");
}

/** Release an armed pause point. */
function releasePoint(point: string): void {
  writeFileSync(join(routePauseDir, `go.${point}`), "");
}

/** Both ports of one instance, for a command that pairs them (principal add #2474). */
function pairedArgs(h: HarperInstance): string[] {
  return ["--port", String(new URL(h.httpURL).port), "--ops-port", String(new URL(h.opsURL).port), "--admin-pass", h.admin.password];
}

beforeAll(async () => {
  appDir = buildApp(true);
  routeAppDir = buildApp(false);
  harper = await startHarper({ cwd: appDir });
  assertOwnInstance(harper);
  routePauseDir = mkdtempSync(join(tmpdir(), "flair-3489-principal-cli-pause-"));
  routeHarper = await startHarper({
    cwd: routeAppDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: routePauseDir },
  });
  assertOwnInstance(routeHarper);
}, HARPER_START_BUDGET_MS * 2 + 240_000);

afterAll(async () => {
  const failures: unknown[] = [];
  for (const instance of [harper, routeHarper]) {
    if (!instance) continue;
    try {
      await stopHarper(instance);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const server of servers) server.stop(true);
  await fronts.stopAll();
  for (const home of homes) {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  for (const dir of [appDir, routeAppDir, routePauseDir]) {
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "fixture teardown failed");
}, HARPER_STOP_BUDGET_MS * 2);

afterEach(async () => {
  await fronts.stopAll();
});

describe("the compatibility boundary on a real Harper without the route (B3)", () => {
  test("the instance without the route answers the command's path 404 with the raw body `Not found`", async () => {
    // The answer an older server gives the command: status 404, no
    // content-type, body exactly "Not found\n". The upgrade sentence needs the
    // status and a body that is not a typed error.
    const res = await fetch(`${main().httpURL}/AgentAdminMutation`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuthOf(main()) },
      body: JSON.stringify({ op: "prepare", id: "route-probe", for: "mcpGrant" }),
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBeNull();
    expect(await res.text()).toBe("Not found\n");
  }, 60_000);

  test("disable persists the deactivation, warns once and exits 0", async () => {
    const id = "principal-s2a-cli-fallback";
    await seedAgent(id, { kind: "agent", status: "active", defaultTrustTier: "unverified" });
    const versionBefore = (await testResource({ op: "row-version", id })).version;
    const before = await storedAgent(id);
    expect(before.status, "the fixture row starts active").toBe("active");
    expect(Number.isFinite(versionBefore), "the fixture reads a finite numeric version").toBe(true);
    const result = await runCli(localArgs("disable", id));
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(warningCount(result.stderr), result.stderr).toBe(1);
    expect(result.stderr).toContain("answered the AgentAdminMutation command with an untyped HTTP 404");
    expect(result.stderr).toContain("deactivation written and confirmed");
    expect(result.stdout).not.toContain("Principal");
    const after = await storedAgent(id);
    expect(after.status, "the independent read-back shows the write").toBe("deactivated");
    expect(Date.parse(after.updatedAt), "the stored updatedAt is later than the seeded one").toBeGreaterThan(Date.parse(before.updatedAt));
    const versionAfter = (await testResource({ op: "row-version", id })).version;
    expect(Number.isFinite(versionAfter), "the read-back reads a finite numeric version").toBe(true);
    expect(versionAfter, "the row version advanced").toBeGreaterThan(versionBefore);
  }, 120_000);

  test("enable refuses and leaves the row and version unchanged", async () => {
    const id = "principal-s2a-cli-enable";
    await seedAgent(id, { kind: "agent", status: "deactivated", defaultTrustTier: "unverified" });
    const before = await storedAgent(id);
    const versionBefore = (await testResource({ op: "row-version", id })).version;
    expect(typeof versionBefore, "the fixture reads a numeric version").toBe("number");
    const result = await runCli(localArgs("enable", id));
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(warningCount(result.stderr)).toBe(0);
    expect(result.stderr).toContain("enables a principal only through that command");
    expect(result.stderr).toContain("Upgrade the instance if it does not serve the command, then retry");
    expect(await storedAgent(id), "the whole row is unchanged").toEqual(before);
    expect((await testResource({ op: "row-version", id })).version, "no write advanced the version").toBe(versionBefore);
  }, 120_000);

  test("promote refuses and leaves the row and version unchanged", async () => {
    const id = "principal-s2a-cli-promote";
    await seedAgent(id, { kind: "agent", status: "active", defaultTrustTier: "unverified" });
    const before = await storedAgent(id);
    const versionBefore = (await testResource({ op: "row-version", id })).version;
    expect(typeof versionBefore, "the fixture reads a numeric version").toBe("number");
    const result = await runCli([...localArgs("promote", id), "endorsed"]);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("promotes a principal only through that command");
    expect(await storedAgent(id), "the whole row is unchanged").toEqual(before);
    expect((await testResource({ op: "row-version", id })).version, "no write advanced the version").toBe(versionBefore);
  }, 120_000);

  test("a seeded principal with no stored status is deactivated by the fallback", async () => {
    const id = "principal-s2a-cli-legacy-status";
    const inserted = await opsAt(main(), {
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id, name: id, publicKey: "pending", kind: "agent", createdAt: "2026-12-01T00:00:00.000Z" }],
    });
    expect(inserted.status, JSON.stringify(inserted.body)).toBeLessThan(300);
    const before = await storedAgent(id);
    expect(Object.prototype.hasOwnProperty.call(before, "status"), "the fixture row really has no status").toBe(false);
    const result = await runCli(localArgs("disable", id));
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(warningCount(result.stderr), result.stderr).toBe(1);
    expect(result.stderr).toContain("deactivation written and confirmed");
    expect((await storedAgent(id)).status, "the fallback wrote the deactivation").toBe("deactivated");
  }, 120_000);

  test("a paused stderr reader receives exactly one warning after it resumes", async () => {
    const id = "principal-s2a-cli-slow-reader";
    await seedAgent(id, { kind: "agent", status: "active", defaultTrustTier: "unverified" });
    const child = spawnCli(localArgs("disable", id), { env: cliEnv(newHome()), timeout: 90_000 });
    let stdout = "";
    let stderr = "";
    const finished = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveRun, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolveRun({ code, signal }));
    });
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    // Stop reading stderr while the command runs, then resume. One warning
    // fits the pipe buffer, so this case does not distinguish an immediate
    // exit after the warning.
    child.stderr?.pause();
    await new Promise((resolveWait) => setTimeout(resolveWait, 750));
    child.stderr?.resume();
    const result = await finished;
    expect(result.signal, "the CLI exited on its own").toBeNull();
    expect(result.code, `${stdout}\n${stderr}`).toBe(0);
    expect(warningCount(stderr), stderr).toBe(1);
    expect(stderr).toContain("deactivation written and confirmed");
  }, 120_000);

  for (const [label, body] of [
    ["a null error", { error: null }],
    ["a numeric error", { error: 5 }],
    ["an object error", { error: { code: "x" } }],
  ] as const) {
    test(`a 405 carrying ${label} never falls back`, async () => {
      const requests: any[] = [];
      const config = { http: 0, ops: 0 };
      const stub = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const received = await req.json().catch(() => null);
          requests.push({ path: new URL(req.url).pathname, body: received });
          if (new URL(req.url).pathname === "/AgentAdminMutation") return Response.json(body, { status: 405 });
          if (received?.operation === "get_configuration") {
            return Response.json({ http: { port: `127.0.0.1:${config.http}` }, operationsApi: { network: { port: config.ops } } });
          }
          return Response.json([]);
        },
      });
      servers.push(stub);
      const stubUrl = `http://127.0.0.1:${stub.port}`;
      const { url, opsUrl } = await fronts.pair(stubUrl, stubUrl);
      config.http = Number(new URL(url).port);
      config.ops = Number(new URL(opsUrl).port);
      const result = await runCli([
        "principal", "disable", "principal-s2a-cli-405",
        "--ops-port", String(config.ops), "--admin-pass", "stub-pass",
      ]);
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain("outcome not confirmed");
      expect(result.stderr).toContain("HTTP 405, unrecognized code");
      expect(warningCount(result.stderr)).toBe(0);
      const commands = requests.filter((request) => request.path === "/AgentAdminMutation");
      expect(commands, "one command, no operations fallback").toHaveLength(1);
      expect(commands[0].body).toEqual({ op: "status", id: "principal-s2a-cli-405", status: "deactivated" });
      expect(requests.filter((request) => request.body?.operation === "search_by_value" || request.body?.operation === "update")).toEqual([]);
    }, 120_000);
  }
});

describe("recheck through the built CLI on the real instance (B6)", () => {
  async function seedRouted(id: string, fields: Record<string, unknown>): Promise<void> {
    const now = new Date().toISOString();
    const result = await opsAt(routed(), {
      operation: "upsert", database: "flair", table: "Agent",
      records: [{ id, name: id, publicKey: "pending", createdAt: now, updatedAt: now, ...fields }],
    });
    if (result.status >= 300) throw new Error(`seed ${id} failed: ${result.status} ${JSON.stringify(result.body)}`);
  }

  async function routedRow(id: string): Promise<any> {
    const result = await opsAt(routed(), {
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
    });
    const rows = Array.isArray(result.body) ? result.body : result.body?.results;
    if (result.status >= 300 || !Array.isArray(rows)) throw new Error(`the Agent lookup for ${id} failed`);
    return rows[0];
  }

  test("an unfenced row answers no fence and leaves the whole row and version unchanged", async () => {
    const id = "principal-s2a-cli-recheck-open";
    const h = routed();
    await seedRouted(id, { kind: "agent", status: "active", defaultTrustTier: "corroborated" });
    const before = await routedRow(id);
    const versionBefore = (await testResourceAt(h, { op: "row-version", id })).version;
    const result = await runCli(localArgs("recheck", id, h));
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("fence cleared: no");
    expect(result.stdout).toContain("stored status: active");
    expect(await routedRow(id), "the whole row is unchanged").toEqual(before);
    expect((await testResourceAt(h, { op: "row-version", id })).version, "the version is unchanged").toBe(versionBefore);
    expect(typeof versionBefore).toBe("number");
  }, 120_000);

  test("a fenced row is cleared and the whole row and version are unchanged", async () => {
    const id = "principal-s2a-cli-recheck-fenced";
    const h = routed();
    await seedRouted(id, { kind: "agent", status: "deactivated", defaultTrustTier: "endorsed" });
    const before = await routedRow(id);
    const versionBefore = (await testResourceAt(h, { op: "row-version", id })).version;
    expect(typeof versionBefore, "the fixture reads a numeric version").toBe("number");
    expect((await testResourceAt(h, { op: "mark", id })).marked).toBe(true);
    const result = await runCli(localArgs("recheck", id, h));
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("fence cleared: yes");
    expect(result.stdout).toContain("stored status: deactivated");
    expect((await testResourceAt(h, { op: "fence", id })).fenced).toBe(false);
    expect(await routedRow(id), "the whole row is unchanged").toEqual(before);
    expect((await testResourceAt(h, { op: "row-version", id })).version).toBe(versionBefore);
  }, 120_000);

  test("a row without updatedAt is rechecked with the whole row and version unchanged", async () => {
    const id = "principal-s2a-cli-recheck-no-timestamp";
    const h = routed();
    const seeded = await opsAt(h, {
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id, name: id, publicKey: "pending", kind: "agent", status: "active", createdAt: "2000-01-01T00:00:00.000Z" }],
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
    const before = await routedRow(id);
    const versionBefore = (await testResourceAt(h, { op: "row-version", id })).version;
    expect(Object.prototype.hasOwnProperty.call(before, "updatedAt"), "the fixture row really lacks updatedAt").toBe(false);
    const result = await runCli(localArgs("recheck", id, h));
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("stored status: active");
    expect(await routedRow(id), "the whole row is unchanged").toEqual(before);
    expect(typeof versionBefore, "the fixture reads a numeric version").toBe("number");
    expect((await testResourceAt(h, { op: "row-version", id })).version).toBe(versionBefore);
  }, 120_000);

  test("promote of a stored service-kind row is refused and the whole row is unchanged", async () => {
    const id = "principal-s2a-cli-service";
    const h = routed();
    const seeded = await opsAt(h, {
      operation: "upsert", database: "flair", table: "Agent",
      records: [{ id, name: id, publicKey: "pending", kind: "service", status: "active", defaultTrustTier: "unverified", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }],
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
    const before = (await opsAt(h, {
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
    })).body;
    const versionBefore = (await testResourceAt(h, { op: "row-version", id })).version;
    expect((await routedRow(id)).kind, "the fixture row is a stored service kind").toBe("service");
    expect(typeof versionBefore, "the fixture reads a numeric version").toBe("number");
    const result = await runCli(localArgs("promote", id, h).concat("endorsed"), h);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("promote refused for " + id);
    expect(result.stderr).toContain("principal_policy_invalid");
    expect(result.stderr).toContain("no change was made");
    expect(result.stdout).not.toContain("trust tier set");
    const after = (await opsAt(h, {
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
    })).body;
    expect(after, "the whole row is unchanged").toEqual(before);
    expect((await testResourceAt(h, { op: "row-version", id })).version, "the version is unchanged").toBe(versionBefore);
  }, 120_000);
});

describe("refusals that prove no write on the real instance (B2)", () => {
  function signedNonAdminPost(id: string, secretKey: Uint8Array, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
    const ts = Date.now().toString();
    const nonce = randomUUID();
    const path = "/AgentAdminMutation";
    const payload = `${id}:${ts}:${nonce}:POST:${path}`;
    const sig = nacl.sign.detached(new TextEncoder().encode(payload), secretKey);
    return fetch(`${routed().httpURL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `TPS-Ed25519 ${id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));
  }

  async function routeRow(id: string): Promise<any> {
    const result = await opsAt(routed(), {
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
    });
    const rows = Array.isArray(result.body) ? result.body : result.body?.results;
    if (result.status >= 300 || !Array.isArray(rows)) throw new Error(`the Agent lookup for ${id} failed`);
    return rows[0];
  }

  const signedIds: string[] = [];

  afterEach(() => {
    // The row stays for the whole file; nothing is deleted here.
    signedIds.length = 0;
  });

  for (const command of [
    { label: "prepare", body: { op: "prepare", for: "agentAdd" } },
    { label: "insert", body: { op: "insertAgent", mode: "ordinary", publicKey: "A".repeat(43) } },
    { label: "add", body: { op: "addPrincipal", kind: "agent", admin: false, name: "Test",
      defaultTrustTier: "unverified", runtime: null, publicKey: "A".repeat(43) } },
    { label: "status", body: { op: "status", status: "deactivated" } },
    { label: "promote", body: { op: "promote", defaultTrustTier: "endorsed" } },
  ] as const) {
    test(`a non-admin ${command.label} command is 403 forbidden and leaves the whole row and version unchanged`, async () => {
      const kp = nacl.sign.keyPair();
      const id = `principal-s2a-cli-nonadmin-${command.label}`;
      const now = new Date().toISOString();
      const seeded = await opsAt(routed(), {
        operation: "upsert", database: "flair", table: "Agent",
        records: [{ id, name: id, role: "agent", kind: "agent", status: "active", defaultTrustTier: "unverified", publicKey: Buffer.from(kp.publicKey).toString("base64"), createdAt: now, updatedAt: now }],
      });
      expect(seeded.status, JSON.stringify(seeded.body)).toBeLessThan(300);
      const before = await routeRow(id);
      const versionBefore = (await testResourceAt(routed(), { op: "row-version", id })).version;
      expect(typeof versionBefore, "the fixture reads a numeric version").toBe("number");
      const answer = await signedNonAdminPost(id, kp.secretKey, { ...command.body, id });
      expect(answer.status, JSON.stringify(answer.body)).toBe(403);
      expect(answer.body).toEqual({ error: "forbidden" });
      expect(await routeRow(id), "the whole row is unchanged").toEqual(before);
      const versionAfter = (await testResourceAt(routed(), { op: "row-version", id })).version;
      expect(typeof versionAfter, "the read-back reads a numeric version").toBe("number");
      expect(versionAfter, "no write advanced the version").toBe(versionBefore);
    }, 45_000);
  }

  for (const command of [
    { label: "status", body: { op: "status", status: "deactivated" } },
    { label: "promote", body: { op: "promote", defaultTrustTier: "endorsed" } },
  ] as const) {
    test(`a ${command.label} command for an absent id is 404 agent_not_found and the row stays absent`, async () => {
      const id = `principal-s2a-cli-absent-${command.label}`;
      const h = routed();
      expect(await routeRow(id), "the id is absent before the command").toBeUndefined();
      const versionBefore = (await testResourceAt(h, { op: "row-version", id })).version;
      expect(versionBefore, "an absent row has no version").toBeNull();
      const res = await fetch(`${h.httpURL}/AgentAdminMutation`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
        body: JSON.stringify({ ...command.body, id }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      expect(res.status, text.slice(0, 300)).toBe(404);
      expect(JSON.parse(text)).toEqual({ error: "agent_not_found" });
      expect(await routeRow(id), "the row is still absent").toBeUndefined();
      expect((await testResourceAt(h, { op: "row-version", id })).version, "no row appeared").toBeNull();
    }, 45_000);
  }
});

/** A canonical Ed25519 public key (32 zero bytes, base64url). */
const CANONICAL_KEY = "A".repeat(43);

/** The Agent rows for one id on the route-serving instance. */
async function routedRows(id: string): Promise<any[]> {
  const result = await opsAt(routed(), {
    operation: "search_by_value", database: "flair", table: "Agent",
    search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
  });
  if (result.status >= 300) throw new Error(`the Agent lookup for ${id} answered ${result.status}`);
  const rows = Array.isArray(result.body) ? result.body : result.body?.results;
  if (!Array.isArray(rows)) throw new Error(`the Agent lookup for ${id} was not a row array`);
  return rows;
}

for (const verb of ["agent", "principal"]) {
  test(`${verb} add on a Harper without the route asks for an upgrade before publishing keys`, async () => {
    const id = `upgrade-${verb}`;
    const keys = newHome();
    const result = await runCli([verb, "add", id, "--keys-dir", keys, ...pairedArgs(main())]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("Upgrade the instance");
    expect(existsSync(join(keys, id + ".key"))).toBe(false);
    expect(existsSync(join(keys, id + ".pub"))).toBe(false);
    expect(await storedAgentRows(id)).toEqual([]);
  }, 120_000);

  test(`${verb} add confirms the key stored by Harper`, async () => {
    const h = routed();
    const id = `created-${verb}`;
    const keys = newHome();
    const args = [verb, "add", id, "--keys-dir", keys, ...pairedArgs(h)];
    const created = await runCli(verb === "principal" ? [...args, "--admin"] : args, h);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toContain(verb === "agent" ? "registered" : `Principal '${id}' created`);
    const [row] = await routedRows(id);
    const key = nacl.sign.keyPair.fromSeed(readFileSync(join(keys, id + ".key")));
    expect(row.publicKey).toBe(Buffer.from(key.publicKey).toString("base64url"));
    expect(readFileSync(join(keys, id + ".pub"))).toEqual(Buffer.from(key.publicKey));
    if (verb === "principal") {
      expect(row.admin).toBe(true);
      expect(row.runtime).toBeNull();
      const updated = await runCli([...args, "--name", "Renamed"], h);
      expect(updated.code, updated.stderr).toBe(0);
      expect(updated.stdout).toContain(`Principal '${id}' updated`);
      expect((await routedRows(id))[0]).toMatchObject({
        name: "Renamed", publicKey: row.publicKey, createdAt: row.createdAt, originatorInstanceId: row.originatorInstanceId,
      });
    }
  }, 200_000);
}

test("mcp grant on a Harper without the route asks for an upgrade and writes no key, manifest entry or row", async () => {
  const issuer: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({
      issuer: `http://127.0.0.1:${issuer.port}`,
      token_endpoint: `http://127.0.0.1:${issuer.port}/oauth/mcp/token`,
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ["none"],
    }),
  });
  servers.push(issuer);
  const id = "upgrade-mcp-grant";
  const dir = newHome();
  const result = await runCli([
    "mcp", "grant", id, "--issuer", `http://127.0.0.1:${issuer.port}`,
    "--keys-dir", join(dir, "keys"), "--manifest", join(dir, "mcp-clients.json"), ...pairedArgs(main()),
  ]);
  expect(result.code, result.stderr).toBe(1);
  expect(result.stderr).toContain(`Error: ${new URL(main().httpURL).origin} did not accept the AgentAdminMutation prepare command`);
  expect(result.stderr).not.toContain("Error: Error:");
  expect(result.stderr).toContain("Upgrade the instance");
  expect(existsSync(join(dir, "keys"))).toBe(false);
  expect(existsSync(join(dir, "mcp-clients.json"))).toBe(false);
  expect(await storedAgentRows(id)).toEqual([]);
}, 120_000);

test("mcp revoke on a Harper without the route keeps the row, the key files and the entry, and the disable command it prints works there", async () => {
  const issuer: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({
      issuer: `http://127.0.0.1:${issuer.port}`,
      token_endpoint: `http://127.0.0.1:${issuer.port}/oauth/mcp/token`,
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ["none"],
    }),
  });
  servers.push(issuer);
  const id = "upgrade-mcp-revoke";
  await seedAgent(id, { kind: "agent", status: "active" });
  const dir = newHome();
  const [keyFile, pubKeyFile, manifest] = [join(dir, `${id}.key`), join(dir, `${id}.pub`), join(dir, "mcp-clients.json")];
  writeFileSync(keyFile, Buffer.alloc(32, 1), { mode: 0o600 });
  writeFileSync(pubKeyFile, Buffer.alloc(32, 2));
  const entry = { name: id, agentId: id, clientId: `http://127.0.0.1:${issuer.port}/MCPClientMetadata/${id}`, issuer: `http://127.0.0.1:${issuer.port}`, keyFile, pubKeyFile, status: "active" };
  writeFileSync(manifest, JSON.stringify([entry]), { mode: 0o600 });

  const opsPort = new URL(main().opsURL).port;
  const result = await runCli(["mcp", "revoke", id, "--issuer", entry.issuer, "--manifest", manifest, ...pairedArgs(main())]);
  expect(result.code, result.stderr).toBe(1);
  expect(result.stderr).toContain(`${new URL(main().httpURL).origin} did not accept the AgentAdminMutation prepare command`);
  expect(result.stderr).toContain("The client stays active there");
  expect((await storedAgent(id)).status).toBe("active");
  expect(existsSync(keyFile)).toBe(true);
  expect(existsSync(pubKeyFile)).toBe(true);
  expect(JSON.parse(readFileSync(manifest, "utf8"))).toEqual([entry]);

  const printed = `flair principal disable --ops-port ${opsPort} --admin-user ${main().admin.username} --admin-pass-file '<path>' -- ${id}`;
  expect(result.stderr).toContain(`\`${printed}\``);
  const passFile = join(dir, "admin-pass");
  writeFileSync(passFile, `${main().admin.password}\n`, { mode: 0o600 });
  const disabled = await runCli(printed.replace("'<path>'", passFile).split(" ").slice(1));
  expect(disabled.code, disabled.stderr).toBe(0);
  expect((await storedAgent(id)).status).toBe("deactivated");
}, 120_000);

// Hold past the waiter budget to force agent_busy, an unconfirmed outcome.
describe("a create held past the waiter budget is refused, not admitted (slice 2b-i)", () => {
  const GATE_POINT = "agent-admin-mutation-creation-after-roster";
  const KEY = "A".repeat(43);

  test("agent add writes no row while another create holds the gate", async () => {
    const h = routed();
    // One anchor row, so the roster is non-empty whatever order this file runs
    // in and an ordinary create is admitted rather than refused for an empty one.
    const now = new Date().toISOString();
    const anchor = await opsAt(h, {
      operation: "upsert", database: "flair", table: "Agent",
      records: [{ id: "agent-roster-anchor", name: "agent-roster-anchor", publicKey: "pending", kind: "agent", status: "active", createdAt: now, updatedAt: now }],
    });
    expect(anchor.status).toBeLessThan(300);
    armPoint(GATE_POINT);
    // The holder is one direct create on the resource: it is admitted, pauses
    // after its roster decision and keeps the gate until released.
    const holder = fetch(`${h.httpURL}/AgentAdminMutation`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
      body: JSON.stringify({ op: "insertAgent", id: "agent-gate-a", mode: "ordinary", publicKey: KEY }),
      signal: AbortSignal.timeout(60_000),
    });
    let released = false;
    try {
      expect(await waitForFile(join(routePauseDir, `paused.${GATE_POINT}`), 30_000), "the holder did not reach its pause point").toBe(true);
      await new Promise((r) => setTimeout(r, 2_500));
      const direct = await fetch(`${h.httpURL}/AgentAdminMutation`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
        body: JSON.stringify({ op: "insertAgent", id: "agent-gate-c", mode: "ordinary", publicKey: KEY }),
        signal: AbortSignal.timeout(30_000),
      });
      expect(direct.status, "the server refuses the second create").toBe(503);
      expect(await direct.json()).toEqual({ error: "agent_busy" });
      for (const id of ["principal-gate-new", "agent-roster-anchor"]) {
        const before = await routedRows(id);
        expect(before).toHaveLength(id === "agent-roster-anchor" ? 1 : 0);
        const contender = await fetch(`${h.httpURL}/AgentAdminMutation`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
          body: JSON.stringify({ op: "addPrincipal", id, kind: "agent", name: "Contender", admin: false,
            defaultTrustTier: "unverified", runtime: null, publicKey: KEY }),
          signal: AbortSignal.timeout(30_000),
        });
        expect(contender.status).toBe(503);
        expect(await contender.json()).toEqual({ error: "agent_busy" });
        expect(await routedRows(id)).toEqual(before);
      }
      const second = await runCli(["agent", "add", "agent-gate-b", ...pairedArgs(h)], h);
      expect(await routedRows("agent-gate-b"), "the refused create wrote no row").toEqual([]);
      expect(second.code, second.stderr.slice(0, 400)).toBe(1);
      expect(second.stderr).toContain("could not confirm that the agent creation");
      expect(second.stderr).toContain("HTTP 503 agent_busy");
      expect(second.stderr).toContain(`flair principal recheck --ops-port ${new URL(h.opsURL).port} --admin-user admin --admin-pass-file '<path>' -- agent-gate-b`);
      expect(second.stdout, "the refused create prints no success line").not.toContain("registered");
      releasePoint(GATE_POINT);
      released = true;
      // The holder overran the lock's 1500 ms hold limit, so it must not commit
      // a row either: no create in this case reports success.
      expect((await holder).status).toBeGreaterThanOrEqual(400);
      expect(await routedRows("agent-gate-a"), "the overrun create did not commit a row").toEqual([]);
      const removed = await opsAt(h, { operation: "delete", database: "flair", table: "Agent", ids: ["agent-roster-anchor"] });
      expect(removed.status).toBeLessThan(300);
    } finally {
      if (!released) releasePoint(GATE_POINT);
    }
  }, 150_000);

  test("principal add leaves the row unchanged while a registration holds its id", async () => {
    const h = routed();
    const id = "principal-gate-held";
    const now = new Date().toISOString();
    const seeded = await opsAt(h, {
      operation: "upsert", database: "flair", table: "Agent",
      records: [{ id, name: id, publicKey: "pending", kind: "human", status: "active", createdAt: now, updatedAt: now }],
    });
    expect(seeded.status).toBeLessThan(300);
    const before = (await routedRows(id))[0];
    armPoint("agent-key-register");
    const registration = fetch(`${h.httpURL}/AgentKeyRegister`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
      body: JSON.stringify({ agentId: id, publicKey: KEY }),
      signal: AbortSignal.timeout(60_000),
    });
    let released = false;
    try {
      expect(await waitForFile(join(routePauseDir, "paused.agent-key-register"), 30_000), "the registration did not reach its pause point").toBe(true);
      await new Promise((r) => setTimeout(r, 2_500));
      const direct = await fetch(`${h.httpURL}/AgentAdminMutation`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
        body: JSON.stringify({
          op: "addPrincipal", id, kind: "human", name: "Principal Held", admin: false,
          defaultTrustTier: "unverified", runtime: null, publicKey: KEY,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      expect(direct.status, "the server refuses the write-back").toBe(503);
      expect(await direct.json()).toEqual({ error: "agent_busy" });
      const refused = await runCli(["principal", "add", id, ...pairedArgs(h)], h);
      expect(await routedRows(id), "the refused write-back left the whole row unchanged").toEqual([before]);
      expect(refused.code, refused.stderr.slice(0, 400)).toBe(1);
      expect(refused.stderr).toContain("could not confirm that the principal write");
      expect(refused.stderr).toContain("HTTP 503 agent_busy");
      expect(refused.stderr).toContain(`flair principal recheck --ops-port ${new URL(h.opsURL).port} --admin-user admin --admin-pass-file '<path>' -- ${id}`);
      expect(refused.stdout).not.toContain(`Principal '${id}'`);
      releasePoint("agent-key-register");
      released = true;
      const registered = await registration;
      // The registration overran the lock's 1500 ms hold limit, so it registers
      // nothing.
      expect(registered.status, `registration answered ${registered.status}`).toBe(409);
      expect((await registered.json() as any).error).toBe("registration_conflict");
      expect(await routedRows(id)).toEqual([before]);
    } finally {
      if (!released) releasePoint("agent-key-register");
    }
  }, 150_000);
});
