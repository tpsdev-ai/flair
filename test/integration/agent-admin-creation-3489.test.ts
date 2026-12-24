/**
 * agent-admin-creation-3489.test.ts — flair#3489 slice 2b-i, real Harper: the
 * administrator command resource's `prepare`, `insertAgent` and `addPrincipal`
 * commands, their refusals, and the creation gate that keeps two first creates
 * from both deciding on an empty roster.
 *
 * Two normal component copies cover commands and the race. A third imports a module whose
 * `withKeyLock` acquires nothing: the gate-disabled control for the bootstrap
 * race, which must then let both commands pass the empty-roster decision.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { nodeBin } from "../helpers/node-runtime.js";
import { agentHomeEndpoint, resolveTargetInstanceId } from "../../src/lib/agent-home.js";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.js";
import {
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
  startHarper,
  stopHarper,
  type HarperInstance,
} from "../helpers/harper-lifecycle";

const HOME_ID = "flair_local3489";
const ROSTER_PAUSE = "agent-admin-mutation-creation-after-roster";
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);

/** A lock module that acquires nothing: the gate-disabled control build. */
const FREE_LOCK_SRC = `
export async function withKeyLock(store, key, fn) {
  return { kind: "done", value: await fn() };
}
`;

/** A private copy of the built component; `freeGate` swaps only its key-lock import. */
function buildApp(mode: "normal" | "freeGate"): string {
  const dir = mkdtempSync(join(tmpdir(), mode === "freeGate" ? "flair-3489-2bi-free-" : "flair-3489-2bi-app-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(dir, name), { recursive: true });
  }
  if (!existsSync(join(dir, "dist", "resources", "AgentAdminMutation.js"))) {
    throw new Error("agent-admin-creation-3489: dist/ is not built — run `bun run build` first");
  }
  if (mode === "freeGate") {
    const target = join(dir, "dist", "resources", "AgentAdminMutation.js");
    const source = readFileSync(target, "utf8");
    const patched = source.replace('from "./key-lock.js"', 'from "./key-lock-free.js"');
    if (patched === source) throw new Error("the control build did not find the resource's key-lock import");
    writeFileSync(target, patched);
    writeFileSync(join(dir, "dist", "resources", "key-lock-free.js"), FREE_LOCK_SRC);
  }
  linkComponentDependencies(dir);
  return dir;
}

/** The component's own node_modules: harper linked to the package this lane runs, others by name. */
function linkComponentDependencies(dir: string): void {
  const binDir = process.env.FLAIR_TEST_HARPER_BIN_DIR;
  const harperRoot = realpathSync(join(binDir ? binDir : resolve("."), "node_modules", "harper"));
  const modules = join(dir, "node_modules");
  mkdirSync(modules);
  symlinkSync(harperRoot, join(modules, "harper"), "dir");
  const deps = Object.keys(JSON.parse(readFileSync(resolve("package.json"), "utf8")).dependencies ?? {});
  for (const name of deps) {
    if (name === "harper" || name.startsWith("@types/")) continue;
    const target = join(modules, name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(resolve("node_modules", name)), target, "dir");
  }
}

let fresh: HarperInstance | undefined;
let main: HarperInstance | undefined;
let freeGate: HarperInstance | undefined;
let freshDir: string;
let mainDir: string;
let freeDir: string;
let freshPauseDir: string;
let pauseDir: string;
let freePauseDir: string;

function instance(): HarperInstance {
  if (!fresh) throw new Error("the fresh instance is not running");
  return fresh;
}

function raceInstance(): HarperInstance {
  if (!main) throw new Error("the race instance is not running");
  return main;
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

async function mutateAt(h: HarperInstance, body: Record<string, unknown>, suffix = ""): Promise<{ status: number; body: any }> {
  const res = await fetch(`${h.httpURL}/AgentAdminMutation${suffix}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function storedRows(h: HarperInstance, id: string): Promise<any[]> {
  const res = await fetch(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify({
      operation: "search_by_value", database: "flair", table: "Agent",
      search_attribute: "id", search_type: "equals", search_value: id, get_attributes: ["*"],
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => null);
  const rows = Array.isArray(body) ? body : body?.results;
  if (!Array.isArray(rows)) throw new Error(`the Agent lookup for ${id} was not a row array`);
  return rows;
}

async function storedRow(h: HarperInstance, id: string): Promise<any> {
  return (await storedRows(h, id))[0];
}

/** Seed one row through the raw operations API (no lock, no journal). */
async function seedRow(h: HarperInstance, id: string, fields: Record<string, unknown>): Promise<void> {
  const now = new Date().toISOString();
  const res = await fetch(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify({
      operation: "upsert", database: "flair", table: "Agent",
      records: [{ id, name: id, publicKey: publicKeyOf(), createdAt: now, updatedAt: now, ...fields }],
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status >= 300) throw new Error(`seed ${id} failed: ${res.status}`);
}

/** Remove one row through the raw operations API, so a fixture can restore an empty roster. */
async function deleteRow(h: HarperInstance, id: string): Promise<void> {
  const res = await fetch(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
    body: JSON.stringify({ operation: "delete", database: "flair", table: "Agent", ids: [id] }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status >= 300) throw new Error(`delete ${id} failed: ${res.status}`);
}

/** A canonical base64url Ed25519 public key for one fresh keypair. */
function publicKeyOf(): string {
  return Buffer.from(nacl.sign.keyPair().publicKey).toString("base64url");
}

/** Write an arm file for a pause point the server has not yet claimed. */
function arm(dir: string, point: string): void {
  writeFileSync(join(dir, `arm.${point}`), "");
}

/** Release an armed pause point. */
function release(dir: string, point: string): void {
  writeFileSync(join(dir, `go.${point}`), "");
}

/** The file's text once it is non-empty, or null at the deadline (read only). */
async function waitForText(path: string, ms: number): Promise<string | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8");
      if (text) return text;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

beforeAll(async () => {
  freshDir = buildApp("normal");
  mainDir = buildApp("normal");
  freeDir = buildApp("freeGate");
  freshPauseDir = mkdtempSync(join(tmpdir(), "flair-3489-2bi-fresh-pause-"));
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3489-2bi-pause-"));
  freePauseDir = mkdtempSync(join(tmpdir(), "flair-3489-2bi-free-pause-"));
  fresh = await startHarper({
    cwd: freshDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: freshPauseDir },
  });
  assertOwnInstance(fresh);
  main = await startHarper({
    cwd: mainDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir },
  });
  assertOwnInstance(main);
  freeGate = await startHarper({
    cwd: freeDir,
    serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: freePauseDir },
  });
  assertOwnInstance(freeGate);
}, HARPER_START_BUDGET_MS * 3 + 180_000);

afterAll(async () => {
  const failures: unknown[] = [];
  const stopped = await Promise.allSettled(
    [freeGate, main, fresh]
      .filter((instance): instance is HarperInstance => instance !== undefined)
      .map((instance) => stopHarper(instance)),
  );
  for (const result of stopped) if (result.status === "rejected") failures.push(result.reason);
  for (const [dir, maxRetries] of [
    [freshDir, 4],
    [mainDir, 4],
    [freeDir, 4],
    [freshPauseDir, 0],
    [pauseDir, 0],
    [freePauseDir, 0],
  ] as const) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "fixture teardown failed");
}, HARPER_STOP_BUDGET_MS * 3 + 90_000);

describe("prepare decides the mode from a fresh full roster", () => {
  test("an empty instance answers bootstrap for agentAdd and no mode for addPrincipal", async () => {
    const explicit = { op: "prepare", id: "agent-a", for: "bootstrap" };
    expect(await mutateAt(instance(), explicit)).toEqual({
      status: 200, body: { ...explicit, protocol: 1, mode: "bootstrap", version: null },
    });
    const add = await mutateAt(instance(), { op: "prepare", id: "agent-a", for: "agentAdd" });
    expect(add.status).toBe(200);
    expect(add.body).toEqual({ op: "prepare", for: "agentAdd", id: "agent-a", protocol: 1, mode: "bootstrap", version: null });
    const principal = await mutateAt(instance(), { op: "prepare", id: "agent-a", for: "addPrincipal" });
    expect(principal.status).toBe(200);
    expect(principal.body.mode).toBeNull();
    expect(principal.body.version).toBeNull();
  });

  test("a deactivated row is still a roster row: bootstrap refuses, agentAdd answers ordinary", async () => {
    await seedRow(instance(), "agent-deactivated", { status: "deactivated", kind: "agent" });
    const bootstrap = await mutateAt(instance(), { op: "prepare", id: "agent-b", for: "bootstrap" });
    expect(bootstrap.status).toBe(409);
    expect(bootstrap.body).toEqual({ error: "bootstrap_roster_not_empty" });
    expect(await storedRows(instance(), "agent-b")).toEqual([]);
    const add = await mutateAt(instance(), { op: "prepare", id: "agent-b", for: "agentAdd" });
    expect(add.status).toBe(200);
    expect(add.body.mode).toBe("ordinary");
    // Restore the empty roster the creation cases need.
    await deleteRow(instance(), "agent-deactivated");
    expect(await storedRows(instance(), "agent-deactivated")).toEqual([]);
    expect(await mutateAt(instance(), { op: "insertAgent", id: "agent-b", mode: add.body.mode, publicKey: publicKeyOf() }))
      .toEqual({ status: 409, body: { error: "stored_row_changed" } });
    expect(await storedRows(instance(), "agent-b")).toEqual([]);
  });

  test("an unimplemented purpose and an extra key are invalid commands", async () => {
    const unimplemented = await mutateAt(instance(), { op: "prepare", id: "agent-a", for: "removeKey" });
    expect(unimplemented.status).toBe(400);
    expect(unimplemented.body).toEqual({ error: "invalid_agent_command" });
    const extra = await mutateAt(instance(), { op: "prepare", id: "agent-a", for: "agentAdd", mode: "bootstrap" });
    expect(extra.status).toBe(400);
    expect(extra.body).toEqual({ error: "invalid_agent_command" });
    const seed = { id: "bad-create", publicKey: publicKeyOf() };
    const agent = { ...seed, op: "insertAgent", mode: "bootstrap" };
    const principal = { ...seed, op: "addPrincipal", name: seed.id, admin: false, kind: "agent", runtime: null, defaultTrustTier: "endorsed" };
    for (const command of [agent, principal]) {
      expect(await mutateAt(instance(), command, "/bad-create")).toEqual({ status: 400, body: { error: "invalid_agent_command" } });
      for (const extra of [{ publicKey: "bad" }, { originatorInstanceId: HOME_ID }, { createdAt: "now" },
        { updatedAt: "now" }, { role: "admin" }, { other: true }]) {
        expect(await mutateAt(instance(), { ...command, ...extra })).toEqual({ status: 400, body: { error: "invalid_agent_command" } });
      }
    }
    for (const invalid of [{ ...agent, mode: "auto" }, { ...principal, name: "" }, { ...principal, admin: "true" },
      { ...principal, runtime: 7 }, { ...principal, kind: "service" }, { ...principal, defaultTrustTier: "unknown" }]) {
      expect(await mutateAt(instance(), invalid)).toEqual({ status: 400, body: { error: "invalid_agent_command" } });
    }
    expect(await storedRows(instance(), seed.id)).toEqual([]);
  });
});

describe("insertAgent creates once, in the mode it was given", () => {
  test("without an Instance row both inserts return a null home", async () => {
    for (const command of [
      { op: "insertAgent", id: "null-agent", publicKey: publicKeyOf(), mode: "bootstrap" },
      { op: "addPrincipal", id: "null-principal", publicKey: publicKeyOf(), kind: "agent", name: "Null",
        admin: false, runtime: null, defaultTrustTier: "unverified" },
    ]) {
      const result = await mutateAt(instance(), command);
      expect(result.status).toBe(200);
      expect(result.body.stored.originatorInstanceId).toBeNull();
      expect((await storedRow(instance(), command.id)).originatorInstanceId).toBeNull();
      await deleteRow(instance(), command.id);
    }
  });

  test("a bootstrap create stores the seed row and acknowledges exactly its id", async () => {
    const h = instance();
    const seeded = await fetch(h.opsURL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: adminAuthOf(h) },
      body: JSON.stringify({ operation: "insert", database: "flair", table: "Instance",
        records: [{ id: HOME_ID, role: "hub", publicKey: publicKeyOf(), createdAt: new Date().toISOString() }] }),
    });
    expect(seeded.status).toBeLessThan(300);
    const key = publicKeyOf();
    const created = await mutateAt(instance(), { op: "insertAgent", id: "agent-first", mode: "bootstrap", publicKey: key });
    expect(created.status).toBe(200);
    expect(created.body.effect).toBe("inserted");
    expect(created.body.inserted_hashes).toEqual(["agent-first"]);
    expect(created.body.skipped_hashes).toEqual([]);
    const stored = await storedRow(instance(), "agent-first");
    expect(stored.publicKey).toBe(key);
    expect(Number.isNaN(Date.parse(stored.createdAt))).toBe(false);
    expect(stored.updatedAt).toBe(stored.createdAt);
    expect(created.body.stored.originatorInstanceId).toBe(HOME_ID);
    expect(stored.originatorInstanceId).toBe(HOME_ID);
    expect(stored.kind).toBe("agent");
    expect(stored.type).toBe("agent");
    expect(stored.name).toBe("agent-first");
    expect(stored.displayName).toBe("agent-first");
    expect(stored.status).toBe("active");
    expect(stored.admin).toBe(false);
    expect(stored.defaultTrustTier).toBe("unverified");
    expect("role" in stored).toBe(false);
  });

  test("a bootstrap create against a non-empty roster is refused with nothing written", async () => {
    const refused = await mutateAt(instance(), {
      op: "insertAgent", id: "agent-second", mode: "bootstrap", publicKey: publicKeyOf(),
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: "bootstrap_roster_not_empty" });
    expect(await storedRows(instance(), "agent-second")).toEqual([]);
  });

  test("a duplicate create is refused with the stored row unchanged", async () => {
    const before = await storedRow(instance(), "agent-first");
    const refused = await mutateAt(instance(), {
      op: "insertAgent", id: "agent-first", mode: "ordinary", publicKey: publicKeyOf(),
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: "agent_already_exists" });
    expect(await storedRow(instance(), "agent-first")).toEqual(before);
  });

  test("an ordinary create on a non-empty roster is a new row", async () => {
    const created = await mutateAt(instance(), {
      op: "insertAgent", id: "agent-second", mode: "ordinary", publicKey: publicKeyOf(),
    });
    expect(created.status).toBe(200);
    expect(created.body.effect).toBe("inserted");
    expect((await storedRow(instance(), "agent-second")).id).toBe("agent-second");
  });
});

describe("addPrincipal creates, or writes back only the allow-listed fields", () => {
  test("an absent basis creates the principal with its key and stamped home", async () => {
    const key = publicKeyOf();
    const created = await mutateAt(instance(), {
      op: "addPrincipal", id: "principal-a", kind: "human", name: "Principal A", admin: true,
      defaultTrustTier: "endorsed", runtime: "openclaw", publicKey: key,
    });
    expect(created.status).toBe(200);
    expect(created.body.effect).toBe("inserted");
    expect(created.body.inserted_hashes).toEqual(["principal-a"]);
    const stored = await storedRow(instance(), "principal-a");
    expect(stored.publicKey).toBe(key);
    expect(created.body.stored.originatorInstanceId).toBe(HOME_ID);
    expect(stored.originatorInstanceId).toBe(HOME_ID);
    expect(stored.kind).toBe("human");
    expect(stored.type).toBe("human");
    expect(stored.role).toBe("admin");
    expect(stored.admin).toBe(true);
    expect(stored.runtime).toBe("openclaw");
    expect(stored.defaultTrustTier).toBe("endorsed");
    expect(stored.status).toBe("active");
  });

  test("an existing row is written back with its key, creation time and home preserved", async () => {
    const stamps = { _syncedFrom: "peer", _originatorInstanceId: "source", _syncedAt: new Date().toISOString() };
    await seedRow(instance(), "principal-a", { kind: "human", runtime: "openclaw", originatorInstanceId: HOME_ID, ...stamps });
    const before = await storedRow(instance(), "principal-a");
    expect(before.originatorInstanceId).toBe(HOME_ID);
    expect(before).toMatchObject(stamps);
    expect(before.runtime).toBe("openclaw");
    const updated = await mutateAt(instance(), {
      op: "addPrincipal", id: "principal-a", kind: "agent", name: "Principal A2", admin: false,
      defaultTrustTier: "corroborated", runtime: null, publicKey: publicKeyOf(),
    });
    expect(updated.status).toBe(200);
    expect(updated.body.effect).toBe("updated");
    expect(updated.body.update_hashes).toEqual(["principal-a"]);
    expect(updated.body.skipped_hashes).toEqual([]);
    const stored = await storedRow(instance(), "principal-a");
    expect(updated.body.stored.runtime).toBeNull();
    expect(stored.runtime).toBeNull();
    expect(stored.publicKey).toBe(before.publicKey);
    expect(stored.createdAt).toBe(before.createdAt);
    expect(stored.originatorInstanceId).toBe(before.originatorInstanceId);
    expect(stored).toMatchObject(stamps);
    expect(stored.name).toBe("Principal A2");
    expect(stored.displayName).toBe("Principal A2");
    expect(stored.kind).toBe("agent");
    expect(stored.admin).toBe(false);
    expect(stored.role).toBe("agent");
    expect(stored.defaultTrustTier).toBe("corroborated");
  });

  test("a row whose home belongs to another instance is refused with nothing changed", async () => {
    await seedRow(instance(), "principal-foreign", { originatorInstanceId: "another-instance" });
    const before = await storedRow(instance(), "principal-foreign");
    const refused = await mutateAt(instance(), {
      op: "addPrincipal", id: "principal-foreign", kind: "agent", name: "Foreign", admin: false,
      defaultTrustTier: "unverified", runtime: null, publicKey: publicKeyOf(),
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: "originator_instance_immutable" });
    expect(await storedRow(instance(), "principal-foreign")).toEqual(before);
  });

  test("a non-actor stored kind is refused before any write", async () => {
    await seedRow(instance(), "principal-dormant", { kind: "surface" });
    const before = await storedRow(instance(), "principal-dormant");
    const refused = await mutateAt(instance(), {
      op: "addPrincipal", id: "principal-dormant", kind: "agent", name: "Dormant", admin: false,
      defaultTrustTier: "unverified", runtime: null, publicKey: publicKeyOf(),
    });
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual({ error: "surface_principal_dormant" });
    expect(await storedRow(instance(), "principal-dormant")).toEqual(before);
  });
});

describe("insertIdpPrincipal records the principal the administrator names", () => {
  test("an IdP principal create stores the exact row and acknowledges exactly its id", async () => {
    const created = await mutateAt(instance(), {
      op: "insertIdpPrincipal", id: "idp-principal-a", kind: "human", idpProvider: "github", idpSubject: "octocat",
    });
    expect(created.status).toBe(200);
    expect(created.body.op).toBe("insertIdpPrincipal");
    expect(created.body.effect).toBe("inserted");
    expect(created.body.inserted_hashes).toEqual(["idp-principal-a"]);
    expect(created.body.skipped_hashes).toEqual([]);
    const stored = await storedRow(instance(), "idp-principal-a");
    expect(stored).toMatchObject({
      id: "idp-principal-a", name: "idp-principal-a", displayName: "idp-principal-a",
      kind: "human", type: "human", status: "active", publicKey: "idp:github:octocat",
      admin: false, defaultTrustTier: "endorsed", originatorInstanceId: HOME_ID,
    });
    expect(Number.isNaN(Date.parse(stored.createdAt))).toBe(false);
    expect(stored.updatedAt).toBe(stored.createdAt);
    expect("role" in stored).toBe(false);
    expect("runtime" in stored).toBe(false);
  });

  test("an IdP principal create on an existing id answers 409 and leaves the row unchanged", async () => {
    const before = await storedRow(instance(), "idp-principal-a");
    const refused = await mutateAt(instance(), {
      op: "insertIdpPrincipal", id: "idp-principal-a", kind: "agent", idpProvider: "okta", idpSubject: "other",
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: "agent_already_exists" });
    expect(await storedRow(instance(), "idp-principal-a")).toEqual(before);
  });
});

describe("the creation gate keeps two first creates from both deciding on an empty roster", () => {
  test("with the gate held, exactly one first create lands and the other sees the roster non-empty", async () => {
    const h = raceInstance();
    arm(pauseDir, ROSTER_PAUSE);
    const first = mutateAt(h, { op: "insertAgent", id: "agent-race-a", mode: "bootstrap", publicKey: publicKeyOf() });
    const paused = await waitForText(join(pauseDir, `paused.${ROSTER_PAUSE}`), 10_000);
    expect(paused).not.toBeNull();
    const second = mutateAt(h, { op: "insertAgent", id: "agent-race-b", mode: "bootstrap", publicKey: publicKeyOf() });
    // Give the second request time to reach the gate while the first is paused.
    await new Promise((r) => setTimeout(r, 400));
    release(pauseDir, ROSTER_PAUSE);
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(a.body.effect).toBe("inserted");
    expect(b.status).toBe(409);
    expect(b.body).toEqual({ error: "bootstrap_roster_not_empty" });
    expect((await storedRows(h, "agent-race-a")).length).toBe(1);
    expect(await storedRows(h, "agent-race-b")).toEqual([]);
  }, 60_000);

  test("with ONLY the creation gate disabled, both first creates pass the empty decision (control)", async () => {
    const h = freeGate;
    if (!h) throw new Error("the control instance is not running");
    expect(readdirSync(freePauseDir)).toEqual([]);
    arm(freePauseDir, ROSTER_PAUSE);
    const first = mutateAt(h, { op: "insertAgent", id: "agent-race-c", mode: "bootstrap", publicKey: publicKeyOf() });
    const paused = await waitForText(join(freePauseDir, `paused.${ROSTER_PAUSE}`), 10_000);
    expect(paused).not.toBeNull();
    const second = mutateAt(h, { op: "insertAgent", id: "agent-race-d", mode: "bootstrap", publicKey: publicKeyOf() });
    await new Promise((r) => setTimeout(r, 400));
    release(freePauseDir, ROSTER_PAUSE);
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.effect).toBe("inserted");
    expect(b.body.effect).toBe("inserted");
  }, 60_000);
});

const CLI = join(resolve("."), "dist", "cli.js");

/** Run the built CLI with a throwaway HOME and no ambient Flair settings. */
function runCli(args: string[], home: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const ambient = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)),
  );
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1" } as Record<string, string>;
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(nodeBin({ env }), [CLI, ...args], { env, timeout: 60_000 });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", rejectRun);
    child.on("exit", (code) => resolveRun({ code, stdout, stderr }));
  });
}

/** Write a minimal export file for `flair import`. */
function writeExport(dir: string, id: string): string {
  const path = join(dir, `${id}.json`);
  writeFileSync(path, JSON.stringify({
    version: 1,
    type: "agent-export",
    exportedAt: new Date().toISOString(),
    memories: [],
    souls: [],
    grants: [],
    agent: { id, name: id, role: "agent", kind: "agent" },
  }));
  return path;
}

describe("the CLI creates through the server's administrator command", () => {
  test("import creates an agent on a populated instance", async () => {
    const h = instance();
    const home = mkdtempSync(join(tmpdir(), "flair-3489-2bi-cli-import-"));
    try {
      await seedRow(h, "cli-roster-owner", {});
      const expectedHome = await resolveTargetInstanceId(agentHomeEndpoint(h.opsURL, h.admin.username, h.admin.password));
      const id = "cli-import-agent-a";
      const exportPath = writeExport(home, id);
      const run = await runCli([
        "import", exportPath,
        "--url", h.httpURL, "--ops-target", h.opsURL,
        "--admin-user", h.admin.username, "--admin-pass", h.admin.password,
        "--keys-dir", join(home, "keys"),
      ], home);
      expect(run.code, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toContain("Agent registered");
      const row = await storedRow(h, id);
      expect(row?.publicKey).toBeDefined();
      expect(row?.status).toBe("active");
      expect(row?.originatorInstanceId).toBe(expectedHome);
    } finally {
      await deleteRow(h, "cli-roster-owner").catch(() => undefined);
      rmSync(home, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 120_000);

  test("remote init refuses a populated roster before creating the key or Agent", async () => {
    const h = instance();
    const home = mkdtempSync(join(tmpdir(), "flair-3489-2bi-cli-init-"));
    const id = "cli-init-refused-a";
    try {
      await seedRow(h, "cli-roster-owner", {});
      const run = await runCli([
        "init", "--force", "--target", h.httpURL, "--ops-target", h.opsURL,
        "--agent-id", id,
        "--admin-user", h.admin.username, "--admin-pass", h.admin.password,
        "--keys-dir", join(home, "keys"),
        "--no-mcp", "--skip-soul", "--skip-hook", "--skip-claude-md", "--skip-smoke",
      ], home);
      expect(run.code, run.stdout + run.stderr).toBe(1);
      expect(run.stderr).toContain("bootstrap_roster_not_empty");
      expect(run.stderr).toContain("flair agent add");
      expect(run.stdout).not.toContain("Remote Flair initialized");
      expect(existsSync(join(home, "keys", `${id}.key`))).toBe(false);
      expect(await storedRows(h, id)).toEqual([]);
    } finally {
      await deleteRow(h, "cli-roster-owner").catch(() => undefined);
      rmSync(home, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 120_000);

  test("remote init and import report unsupported prepare before creating a key", async () => {
    const stub = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/Health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        if (req.url === "/AgentAdminMutation") {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("not found");
          return;
        }
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
      });
    });
    await new Promise<void>((ready) => stub.listen(0, "127.0.0.1", () => ready()));
    const home = mkdtempSync(join(tmpdir(), "flair-3489-2bi-cli-old-"));
    const id = "cli-init-old-a";
    try {
      const address = stub.address() as AddressInfo;
      const fronts = harperShapedFronts();
      try {
        const { url, opsUrl } = await fronts.pair(`http://127.0.0.1:${address.port}`, `http://127.0.0.1:${address.port}`);
        const run = await runCli([
          "init", "--force", "--target", url, "--ops-target", opsUrl,
          "--agent-id", id,
          "--admin-user", "admin", "--admin-pass", "fixture-pass",
          "--keys-dir", join(home, "keys"),
          "--no-mcp", "--skip-soul", "--skip-hook", "--skip-claude-md", "--skip-smoke",
        ], home);
        expect(run.code, run.stdout + run.stderr).toBe(1);
        expect(run.stderr).toContain("did not accept the AgentAdminMutation prepare command");
        expect(existsSync(join(home, "keys", `${id}.key`))).toBe(false);
        const imported = await runCli([
          "import", writeExport(home, id), "--url", url, "--ops-target", opsUrl,
          "--admin-pass", "fixture-pass", "--keys-dir", join(home, "keys"),
        ], home);
        expect(imported.code, imported.stdout + imported.stderr).toBe(1);
        expect(imported.stderr).toContain("Upgrade the instance");
        expect(existsSync(join(home, "keys", `${id}.key`))).toBe(false);
      } finally {
        await fronts.stopAll();
      }
    } finally {
      stub.closeAllConnections();
      await new Promise<void>((closed) => stub.close(() => closed()));
      rmSync(home, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 180_000);
});
