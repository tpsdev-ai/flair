/**
 * restore-creates-agents-2703.test.ts — flair#2703, two real Harpers and the
 * built CLI: `flair backup` of one instance, `flair restore` into another one
 * that is empty, holds some of the agents, or holds all of them. An agent that
 * the instance does not hold is created as archived; one that it holds is
 * updated, or left alone when its public key is another one.
 *
 * Every row is read back through the operations API. The agents sign requests
 * with the keys that they had before the backup.
 *
 * Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { signBodyFresh } from "../../resources/federation-crypto";
import { RESTORE_PRESERVED_FIELDS } from "../../src/lib/restore-verify";
import { nodeBin } from "../helpers/node-runtime";
import { assertOwnInstance, basicAuthOf } from "../helpers/own-harper-instance";
import { tempDir } from "../helpers/temp-dir";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const CLI = join(process.cwd(), "dist", "cli.js");
const FETCH_LOG_PRELOAD = join(process.cwd(), "test", "helpers", "fetch-request-log-preload.ts");
const SOURCE = "flair_source_2703";
const TARGET = "flair_target_2703";
const PEER = "flair_peer_2703";
const PAST = "2025-05-01T08:00:00.000Z";
const PROMOTION = ["promotionStatus", "promotedAt", "promotedBy", "promotionContentHash"];
const LATER = "2025-06-01T08:00:00.000Z";

type Row = Record<string, any>;
const peerKeys = nacl.sign.keyPair();
const secrets = new Map<string, Uint8Array>();
const scratch = mkdtempSync(join(tmpdir(), "flair-2703-"));
const pauseDir = mkdtempSync(join(tmpdir(), "flair-2703-pause-"));
let source: HarperInstance;
let target: HarperInstance;
let archivePath: string;
let archive: Row;

/** A new public key. With an id, its secret key signs for that agent. */
function publicKey(id?: string, form: "base64url" | "base64" = "base64url"): string {
  const pair = nacl.sign.keyPair();
  if (id !== undefined) secrets.set(id, pair.secretKey);
  return Buffer.from(pair.publicKey).toString(form);
}
async function send(h: HarperInstance, method: string, path: string, body?: unknown, authorization = basicAuthOf(h)): Promise<{ status: number; body: any }> {
  const res = await fetch(h.httpURL + path, {
    method,
    headers: { "Content-Type": "application/json", ...(authorization === "" ? {} : { Authorization: authorization }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}
/** A request, to the target if not said otherwise, that the agent signs with its key: the status, and the error name if there is one. */
async function signed(id: string, method: string, path: string, body?: unknown, h = target): Promise<[number, string?]> {
  const [ts, nonce] = [String(Date.now()), randomUUID()];
  const signature = nacl.sign.detached(new TextEncoder().encode(`${id}:${ts}:${nonce}:${method}:${path}`), secrets.get(id)!);
  const answer = await send(h, method, path, body, `TPS-Ed25519 ${id}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`);
  return answer.status === 200 ? [200] : [answer.status, answer.body?.error];
}
const signsIn = (id: string) => signed(id, "GET", `/Agent/${id}`);
const administers = (id: string) => signed(id, "POST", "/AgentAdminMutation", { op: "prepare", id: "a-new", for: "addPrincipal" });

/** The agent reports a use of a memory; the server counts it and marks the row. */
const use = (id: string, memoryId: string, h = target) => signed(id, "POST", "/RecordUsage", { memoryIds: [memoryId] }, h);

async function ops(h: HarperInstance, operation: Row): Promise<any> {
  const res = await fetch(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuthOf(h) },
    body: JSON.stringify({ database: "flair", ...operation }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}
const insert = (h: HarperInstance, table: string, ...records: Row[]) => ops(h, { operation: "insert", table, records });
/** The rows of a table by id, with Harper's own timestamps. */
async function rows(h: HarperInstance, table: string): Promise<Map<string, Row>> {
  const all: Row[] = await ops(h, { operation: "search_by_value", table, search_attribute: "id", search_value: "*", get_attributes: ["*"] });
  return new Map(all.map((row) => [row.id, row]));
}
const pick = (row: Row | undefined, fields: readonly string[]): Row => Object.fromEntries(fields.map((field) => [field, row?.[field] ?? null]));

/** The built CLI, with a HOME of its own and no Flair setting of this process. `requests` are its requests, "METHOD path". */
async function flair(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; requests: string[] }> {
  const home = tempDir("flair-2703-home-");
  const log = join(home, "requests.log");
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(name)));
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1", FLAIR_TEST_FETCH_LOG: log } as Record<string, string>;
  const [code, stdout, stderr] = await new Promise<[number | null, string, string]>((resolve, reject) => {
    const child = spawn(nodeBin({ env }), ["--import", pathToFileURL(FETCH_LOG_PRELOAD).href, CLI, ...args], { env, timeout: 90_000 });
    let [out, err] = ["", ""];
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (exit) => resolve([exit, out, err]));
  });
  const requests = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).map(({ method, path }) => `${method} ${path}`) : [];
  return { code, stdout, stderr, requests };
}
const passFile = (h: HarperInstance): string => {
  const path = join(scratch, `pass-${new URL(h.httpURL).port}`);
  writeFileSync(path, `${h.admin.password}\n`, { mode: 0o600 });
  return path;
};
const restore = (path: string, ...flags: string[]) => flair("restore", path, "--url", target.httpURL, "--admin-pass-file", passFile(target), ...flags);
/** The lines that say what happens to which agents. */
const plan = (stdout: string): string[] => stdout.split("\n").filter((line) => /^ {2}\S.* \(\d+\): /.test(line)).map((line) => line.trim());
const agentWrites = (requests: string[]): string[] => requests.filter((request) => /^(PUT|PATCH|DELETE) \/Agent\//.test(request) || request === "POST /AgentAdminMutation");

function writeArchive(content: Row): string {
  const path = join(scratch, `${randomUUID()}.json`);
  const text = JSON.stringify({ version: 1, createdAt: PAST, source: "made up", instanceId: SOURCE, agents: [], souls: [], memories: [], ...content });
  writeFileSync(path, text);
  writeFileSync(`${path}.sha256`, `${createHash("sha256").update(text).digest("hex")}  archive.json\n`);
  return path;
}
const agent = (id: string, fields: Row = {}): Row =>
  ({ id, name: id, role: "agent", kind: "agent", type: "agent", status: "active", admin: false, publicKey: publicKey(id), createdAt: PAST, updatedAt: PAST, originatorInstanceId: SOURCE, ...fields });
const soul = (agentId: string, value: string): Row => ({ id: `${agentId}:style`, agentId, key: "style", value, createdAt: PAST });
const memory = (agentId: string, content: string): Row => ({ id: `m-${agentId}`, agentId, content, durability: "persistent", createdAt: PAST });

/** Writes through the server, which adds the vector; it answers 503 until its model is loaded. */
async function putMemory(h: HarperInstance, row: Row): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const { status, body } = await send(h, "PUT", `/Memory/${row.id}`, row);
    if (status !== 503) return expect(status, JSON.stringify(body)).toBeLessThan(300);
    await Bun.sleep(1_000);
  }
  throw new Error("the Memory write stayed unavailable");
}
/** Holds the next request at a pause point of the target, runs `compete`, and lets it go on. */
async function heldAt<T>(point: string, run: () => Promise<T>, compete: () => Promise<unknown>): Promise<T> {
  for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
  writeFileSync(join(pauseDir, `arm.${point}`), "");
  const running = run();
  for (let i = 0; i < 600 && !existsSync(join(pauseDir, `paused.${point}`)); i++) await Bun.sleep(25);
  try {
    expect(existsSync(join(pauseDir, `paused.${point}`))).toBe(true);
    await compete();
  } finally {
    writeFileSync(join(pauseDir, `go.${point}`), "");
  }
  return running;
}

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error("dist/cli.js is missing: run `bun run build:cli` before this file");
  [source, target] = await Promise.all([
    startHarper({}),
    startHarper({ serverEnv: { FLAIR_ADMIN_AGENTS: "a-configured", FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } }),
  ]);
  for (const [h, id] of [[source, SOURCE], [target, TARGET]] as const) {
    assertOwnInstance(h);
    await insert(h, "Instance", { id, publicKey: "made-up", role: "hub", createdAt: PAST });
    await insert(h, "Peer", { id: PEER, publicKey: Buffer.from(peerKeys.publicKey).toString("base64url"), role: "spoke", status: "paired", createdAt: PAST });
  }
  const { kind, type, status, ...older } = agent("a-older");
  await insert(source, "Agent",
    agent("a-full", { displayName: "Full Agent", role: "researcher", defaultTrustTier: "corroborated", runtime: "headless", runtimeEndpoint: "http://agent.example:1", subjects: ["docs", "infra"] }),
    agent("a-admin", { role: "admin", admin: true, defaultTrustTier: "endorsed" }),
    agent("a-configured"),
    agent("a-deactivated", { status: "deactivated" }),
    agent("a-null-status", { status: null }),
    agent("a-pending", { publicKey: "pending" }),
    agent("a-mcp", { publicKey: "mcp-oauth:subject 1" }),
    agent("a-pushed"),
    agent("h-human", { kind: "human", type: "human", runtime: null }),
    agent("h-idp", { kind: "human", type: "human", publicKey: "idp:github:octocat" }),
    { ...older, publicKey: publicKey("a-older", "base64") });
  // The peer sends an agent of its own, and a change for one of the source's.
  const records = [agent("f-peer", { originatorInstanceId: PEER, updatedAt: LATER }), { ...(await rows(source, "Agent")).get("a-pushed")!, displayName: "Edited at the peer", updatedAt: LATER }]
    .map((data) => ({ table: "Agent", id: data.id, updatedAt: data.updatedAt, data, originatorInstanceId: PEER }));
  expect((await send(source, "POST", "/FederationSync", signBodyFresh({ instanceId: PEER, records, lamportClock: Date.now() }, peerKeys.secretKey), "")).body.merged).toBe(2);
  for (const id of ["a-full", "a-admin", "a-deactivated"]) {
    expect((await send(source, "PUT", `/Soul/${id}:style`, soul(id, `style of ${id}`))).status).toBeLessThan(300);
    await putMemory(source, memory(id, `a note of ${id}`));
  }
  expect(await use("a-full", "m-a-full", source)).toEqual([200]);
  expect((await send(source, "PUT", "/Memory/m-a-admin", memory("a-admin", "edited with a PUT"))).status).toBe(200);
  expect((await send(source, "PATCH", "/Memory/m-a-deactivated", { content: "edited with a PATCH" })).status).toBe(204);
  archivePath = join(scratch, "backup.json");
  // A limit above 300 s: these operations requests go over node:http (flair#3646).
  const made = await flair("backup", "--url", source.httpURL, "--ops-target", source.opsURL, "--ops-timeout-ms", "600000", "--admin-pass-file", passFile(source), "--output", archivePath);
  expect(made.code, made.stderr).toBe(0);
  archive = JSON.parse(readFileSync(archivePath, "utf8"));
}, HARPER_START_BUDGET_MS * 2 + 180_000);

afterAll(async () => {
  try {
    await Promise.all([source, target].filter(Boolean).map((h) => stopHarper(h)));
  } finally {
    for (const dir of [scratch, pauseDir]) rmSync(dir, { recursive: true, force: true });
  }
}, HARPER_STOP_BUDGET_MS * 2 + 5_000);

/** The archive's rows as the target holds them. */
async function expectRestored(): Promise<void> {
  for (const [table, archived] of [["Agent", archive.agents], ["Soul", archive.souls], ["Memory", archive.memories]] as const) {
    const fields = [...RESTORE_PRESERVED_FIELDS[table], ...(table === "Memory" ? ["embedding", "embeddingModel"] : [])];
    const stored = await rows(target, table);
    for (const row of archived) expect(pick(stored.get(row.id), fields), `${table} ${row.id}`).toEqual(pick(row, fields));
  }
}

describe("a backup restored into an empty instance", () => {
  const PLAN = [
    "Agents to create (12): a-admin, a-configured, a-deactivated, a-full, a-mcp, a-null-status, a-older, a-pending, a-pushed, f-peer, h-human, h-idp",
    "Becomes an administrator (1): a-admin",
  ];
  const sorted = (lines: string[]) => lines.map((line) => { const [text, ids] = line.split("): "); return `${text}): ${ids.split(", ").sort().join(", ")}`; });

  test("the backup names the instance and holds every row", () => {
    expect(archive.instanceId).toBe(SOURCE);
    expect([archive.agents.length, archive.souls.length, archive.memories.length]).toEqual([12, 3, 3]);
    expect(archive.memories.every((row: Row) => row.embedding.length > 0)).toBe(true);
    expect(archive.memories.filter((row: Row) => typeof row.writeBackWriteId === "string").map((row: Row) => [row.id, row.usageCount])).toEqual([["m-a-full", 1]]);
    // An edit leaves the promotion fields as null.
    expect(archive.memories.filter((row: Row) => PROMOTION.every((field) => row[field] === null)).map((row: Row) => [row.id, row.content]).sort()).toEqual([["m-a-admin", "edited with a PUT"], ["m-a-deactivated", "edited with a PATCH"]]);
  });

  test("a dry run says what will happen, and writes nothing", async () => {
    for (const flags of [["--dry-run"], ["--replace", "--dry-run"]]) {
      const result = await restore(archivePath, ...flags);
      expect(result.code, result.stderr).toBe(0);
      expect(sorted(plan(result.stdout))).toEqual(PLAN);
      expect(result.requests.filter((request) => !request.startsWith("GET "))).toEqual(["POST /AgentAdminMutation"]);
    }
    for (const table of ["Agent", "Soul", "Memory"]) expect((await rows(target, table)).size).toBe(0);
  }, 120_000);

  test("restores every row and ends with exit 0", async () => {
    const result = await restore(archivePath);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(sorted(plan(result.stdout))).toEqual([...PLAN, "Administrator by the server's FLAIR_ADMIN_AGENTS, whatever its row says (1): a-configured"]);
    expect(result.stdout).toMatch(/Restore complete[\s\S]*Agents restored\s+12\/12[\s\S]*Memories restored\s+3\/3[\s\S]*Souls restored\s+3\/3/);
    await expectRestored();
    const stored = await rows(target, "Agent");
    for (const [id, row] of stored) expect([id, row.originatorInstanceId, row._syncedFrom]).toEqual([id, id === "f-peer" ? PEER : TARGET, id === "f-peer" ? PEER : undefined]);
    expect([...stored.values()].filter((row) => row.admin).map((row) => row.id)).toEqual(["a-admin"]);
    expect(stored.get("a-null-status")!.status).toBeNull();
  }, 120_000);

  test("each agent signs in with its key, and only the administrators administer", async () => {
    expect([...secrets.keys()].filter((id) => archive.agents.some((row: Row) => row.id === id)).sort()).toEqual(
      ["a-admin", "a-configured", "a-deactivated", "a-full", "a-mcp", "a-null-status", "a-older", "a-pending", "a-pushed", "f-peer", "h-human", "h-idp"]);
    for (const id of ["a-full", "a-older", "a-pushed", "f-peer", "h-human"]) expect([id, await signsIn(id), await administers(id)]).toEqual([id, [200], [403, "forbidden"]]);
    for (const id of ["a-admin", "a-configured"]) expect([id, await signsIn(id), await administers(id)]).toEqual([id, [200], [200]]);
    for (const id of ["a-deactivated", "a-null-status"]) expect([id, await signsIn(id)]).toEqual([id, [401, "principal_deactivated"]]);
  });

  test("a second restore writes no agent, and ends with exit 0 over identical Memories", async () => {
    const before = await rows(target, "Agent");
    const result = await restore(archivePath);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(plan(result.stdout)).toEqual([]);
    expect(agentWrites(result.requests)).toEqual([]);
    expect(result.requests.filter((request) => request.startsWith("PUT /Memory/"))).toHaveLength(3);
    expect(await rows(target, "Agent")).toEqual(before);
    await expectRestored();
  }, 120_000);

  test("a use on the restored instance counts, and a restore over that row ends with exit 0", async () => {
    const memoryRow = async () => pick((await rows(target, "Memory")).get("m-a-full"), ["content", "usageCount", "writeBackWriteId"]);
    const content = "a note of a-full";
    expect(await memoryRow()).toEqual({ content, usageCount: 1, writeBackWriteId: null });
    expect(await use("a-full", "m-a-full")).toEqual([200]);
    expect(await memoryRow()).toEqual({ content, usageCount: 2, writeBackWriteId: expect.any(String) });
    // Every ordinary PUT of a Memory drops the stored mark, that of a restore too.
    for (const change of [{}, { content: "changed since" }]) {
      await ops(target, { operation: "update", table: "Memory", records: [{ id: "m-a-full", writeBackWriteId: "stored", ...change }] });
      const result = await restore(archivePath);
      expect([result.code, result.stderr]).toEqual([0, ""]);
      expect(await memoryRow()).toEqual({ content, usageCount: 1, writeBackWriteId: null });
    }
    expect(await use("a-admin", "m-a-full")).toEqual([200]);
    expect(await memoryRow()).toEqual({ content, usageCount: 2, writeBackWriteId: expect.any(String) });
    expect((await restore(archivePath)).code).toBe(0);
    await expectRestored();
  }, 300_000);

  test("--replace brings back the Memories that were edited or used", async () => {
    const ids = archive.memories.map((row: Row) => row.id);
    const before = await rows(target, "Memory");
    const result = await restore(archivePath, "--replace");
    expect([result.code, result.stderr]).toEqual([0, ""]);
    expect(result.requests.filter((request) => request.startsWith("DELETE /Memory/"))).toHaveLength(3);
    const after = await rows(target, "Memory");
    // A new incarnation token shows that each row was deleted and created.
    for (const id of ids) expect([id, after.get(id)!.instanceToken === before.get(id)!.instanceToken]).toEqual([id, false]);
    await expectRestored();
  }, 120_000);

  test("a restore after one that stopped in the middle creates the agents that are missing", async () => {
    await ops(target, { operation: "delete", table: "Agent", ids: ["a-full", "a-admin"] });
    const before = await rows(target, "Agent");
    const result = await restore(archivePath, "--replace");
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(sorted(plan(result.stdout))).toEqual(["Agents to create (2): a-admin, a-full", "Becomes an administrator (1): a-admin"]);
    const after = await rows(target, "Agent");
    for (const [id, row] of before) expect(after.get(id)).toEqual(row);
    await expectRestored();
  }, 120_000);
});

describe("agents that the instance holds", () => {
  type Case = { stored?: Row; archived?: Row; becomes?: Row };
  /** `becomes`: the stored fields that change; without it the row is not written at all. */
  const cases: Record<string, Case> = {
    "equal": {},
    "changed": { archived: { displayName: "new", subjects: ["docs"] }, becomes: { displayName: "new", subjects: ["docs"] } },
    "emptied": { stored: { displayName: "old", defaultTrustTier: "endorsed" }, becomes: { displayName: undefined, defaultTrustTier: undefined } },
    "other-time": { stored: { createdAt: LATER } },
    "key-other": { stored: { publicKey: publicKey() }, archived: { displayName: "new", role: "admin", admin: true, status: "deactivated" } },
    "key-none": { stored: { publicKey: "pending" }, archived: { role: "admin", admin: true } },
    "key-lost": { archived: { publicKey: "pending", displayName: "new" } },
    "key-text": { archived: { displayName: "new" }, becomes: { displayName: "new" } },
    "off-stays": { stored: { status: "deactivated" }, archived: { displayName: "new" }, becomes: { displayName: "new" } },
    "off-stays-null": { stored: { status: null }, archived: { status: undefined } },
    "off-both": { stored: { status: "deactivated" }, archived: { status: "deactivated", displayName: "new" }, becomes: { displayName: "new" } },
    "off-comes": { archived: { status: "deactivated" }, becomes: { status: "deactivated" } },
    "admin-comes": { archived: { role: "admin", admin: true }, becomes: { role: "admin", admin: true } },
    "admin-stays": { stored: { role: "admin", admin: true }, archived: { role: "admin", admin: true, displayName: "new" }, becomes: { displayName: "new" } },
    "admin-goes": { stored: { role: "admin", admin: true }, becomes: { role: "agent", admin: false } },
    "admin-mirror": { archived: { admin: true, displayName: "new" }, becomes: { displayName: "new" } },
  };
  for (const flags of [[], ["--replace"]]) {
    test(`are updated, or left alone when their key is another one: ${flags[0] ?? "merge"}`, async () => {
      const mode = flags.length === 0 ? "merge" : "replace";
      const id = (name: string) => `${mode}-${name}`;
      const defined = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined));
      const storedRows: Row[] = [];
      const archivedRows: Row[] = [];
      for (const [name, { stored, archived }] of Object.entries(cases)) {
        const base = agent(id(name), { originatorInstanceId: TARGET });
        const row = defined({ ...base, ...archived });
        // The stored row holds the same key in the older base64 form.
        if (name === "key-text") base.publicKey = Buffer.from(base.publicKey, "base64url").toString("base64");
        storedRows.push(defined({ ...base, ...stored }));
        archivedRows.push(row);
      }
      await insert(target, "Agent", ...storedRows);
      const owners = ["key-other", "key-none"].map(id);
      const path = writeArchive({ agents: archivedRows, souls: owners.map((owner) => soul(owner, "from the archive")), memories: owners.map((owner) => memory(owner, `archived for ${owner}`)) });
      const before = await rows(target, "Agent");
      const names = (...list: string[]) => `(${list.length}): ${list.map(id).join(", ")}`;
      const lines = [
        `Agents to update ${names(...Object.keys(cases).filter((name) => cases[name].becomes))}`,
        `Left as stored, since the stored agent has another public key ${names("key-other", "key-lost")}`,
        `Left as stored, since the stored agent has no public key yet ${names("key-none")}`,
        `Stays deactivated, until flair principal enable <id> ${names("off-stays", "off-stays-null")}`,
        `Becomes deactivated ${names("off-comes")}`,
        `Becomes an administrator ${names("admin-comes")}`,
        `No longer an administrator by its role ${names("admin-goes")}`,
      ];

      const dry = await restore(path, ...flags, "--dry-run");
      expect(plan(dry.stdout)).toEqual(lines);
      expect(dry.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
      expect(await rows(target, "Agent")).toEqual(before);

      const result = await restore(path, ...flags);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(plan(result.stdout)).toEqual(lines);
      expect(result.stdout).toMatch(/Agents restored\s+13\/16/);
      const after = await rows(target, "Agent");
      for (const [name, { becomes }] of Object.entries(cases)) {
        const [was, is] = [before.get(id(name))!, after.get(id(name))!];
        if (becomes === undefined) { expect(is, name).toEqual(was); continue; }
        expect(is.updatedAt > was.updatedAt, name).toBe(true);
        const { __updatedtime__: _a, updatedAt: _b, ...rest } = is;
        const { __updatedtime__: _c, updatedAt: _d, ...old } = was;
        expect(rest, name).toStrictEqual(defined({ ...old, ...becomes }));
      }
      const [souls, memories] = [await rows(target, "Soul"), await rows(target, "Memory")];
      for (const owner of owners) expect([souls.get(`${owner}:style`)?.value, memories.get(`m-${owner}`)?.content]).toEqual(["from the archive", `archived for ${owner}`]);
      expect(await signsIn(id("off-stays"))).toEqual([401, "principal_deactivated"]);
      expect(await administers(id("admin-comes"))).toEqual([200]);
      expect(await administers(id("admin-mirror"))).toEqual([403, "forbidden"]);
      expect((await signsIn(id("key-other")))[0]).toBe(401);
      expect(await signsIn(id("key-text"))).toEqual([200]);

      const again = await restore(path, ...flags);
      expect([again.code, agentWrites(again.requests)]).toEqual([0, []]);
    }, 300_000);
  }

  test("both ways that are named for a stored agent without a key work", async () => {
    const port = (url: string) => new URL(url).port;
    const local = ["--port", port(target.httpURL), "--ops-port", port(target.opsURL), "--admin-pass-file", passFile(target), "--keys-dir", join(scratch, "keys")];
    const [again, rotated] = [agent("k-removed"), agent("k-rotated")];
    await insert(target, "Agent", { ...again, publicKey: "pending" }, { ...rotated, publicKey: "pending" });
    const path = writeArchive({ agents: [again, rotated] });
    const keyFile = join(scratch, "keys", "k-removed.key");
    mkdirSync(join(scratch, "keys"));
    writeFileSync(keyFile, "the only copy of the private key", { mode: 0o600 });
    const removed = await flair("agent", "remove", "k-removed", "--keep-keys", "--force", ...local);
    expect(removed.code, removed.stdout + removed.stderr).toBe(0);
    expect(readFileSync(keyFile, "utf8")).toBe("the only copy of the private key");
    const turned = await flair("agent", "rotate-key", "k-rotated", ...local);
    expect(turned.code, turned.stdout + turned.stderr).toBe(0);
    expect(existsSync(join(scratch, "keys", "k-rotated.key"))).toBe(true);
    const result = await restore(path);
    expect(result.code, result.stderr).toBe(0);
    expect(plan(result.stdout)).toEqual(["Agents to create (1): k-removed", "Left as stored, since the stored agent has another public key (1): k-rotated"]);
    expect(await signsIn("k-removed")).toEqual([200]);
  }, 300_000);
});

describe("the promotion fields of a Memory", () => {
  const verdict = (text: string) => ({ promotionStatus: "approved", promotedAt: PAST, promotedBy: "reviewer", promotionContentHash: createHash("sha256").update(text).digest("hex") });
  const none = Object.fromEntries(PROMOTION.map((field) => [field, null]));

  test("with a value, also one alone, are sent: the row is refused and named, also when its use was counted", async () => {
    const owner = agent("p-owner");
    const row = (id: string, fields: Row) => ({ ...memory(owner.id, `text of ${id}`), id, usageCount: 1, writeBackWriteId: randomUUID(), ...fields });
    const refused = [row("p-verdict", verdict("text of p-verdict")), row("p-status", { ...none, promotionStatus: "approved" })];
    const result = await restore(writeArchive({ agents: [owner], memories: [...refused, row("p-none", none), row("p-absent", {})] }));
    expect(result.code).toBe(1);
    expect(result.stderr.split("\n").filter(Boolean)).toEqual(refused.map(({ id }) => `Error: Memory ${id} (agent p-owner): PUT failed (HTTP 403)`));
    const stored = await rows(target, "Memory");
    expect(["p-verdict", "p-status", "p-none", "p-absent"].map((id) => stored.get(id)?.usageCount)).toEqual([undefined, undefined, 1, 1]);
  }, 120_000);

  test("without a value leave no stored verdict on another text, and a stored one that stays is reported", async () => {
    const owner = agent("v-owner");
    const row = (id: string, content: string, fields: Row) => ({ ...memory(owner.id, content), id, ...fields });
    const promotion = async (id: string) => pick((await rows(target, "Memory")).get(id), ["content", ...PROMOTION]);
    await insert(target, "Agent", owner);
    await insert(target, "Memory", ...["v-same", "v-other"].map((id) => row(id, "promoted", verdict("promoted"))));
    const path = writeArchive({ agents: [owner], memories: [row("v-same", "promoted", none), row("v-other", "another text", none)] });
    const result = await restore(path);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`Error: Memory v-same (agent v-owner): GET verification failed (field mismatch: ${PROMOTION.join(", ")})\n`);
    expect(await promotion("v-same")).toEqual({ content: "promoted", ...verdict("promoted") });
    expect(await promotion("v-other")).toEqual({ content: "another text", ...none });
    expect((await restore(path, "--replace")).code).toBe(0);
    expect(await promotion("v-same")).toEqual({ content: "promoted", ...none });
  }, 120_000);
});

// flair#3600: rows of an older shape, stored through the operations API, backed up and restored into the same instance.
describe("a row that the server no longer stores as it is", () => {
  const backup = async (name: string): Promise<[string, Row]> => {
    const path = join(scratch, name);
    const made = await flair("backup", "--url", source.httpURL, "--ops-target", source.opsURL, "--admin-pass-file", passFile(source), "--output", path);
    expect(made.code, made.stderr).toBe(0);
    return [path, JSON.parse(readFileSync(path, "utf8"))];
  };
  const into = (path: string, ...flags: string[]) => flair("restore", path, "--url", source.httpURL, "--admin-pass-file", passFile(source), ...flags);

  test("a Memory with a secret is stored with redacted text and named, and the restore ends with exit 0", async () => {
    const secret = `ghp_${"c".repeat(24)}`;
    const { embedding, embeddingModel } = (await rows(source, "Memory")).get("m-a-full")!;
    const old: Row = { ...memory("a-full", `Use ${secret}.`), id: "m-old", type: "note", embedding, embeddingModel };
    await insert(source, "Memory", old);
    const [path, content] = await backup("with-secret.json");
    expect(content.memories.find(({ id }: Row) => id === old.id)).toMatchObject(old);
    for (const flags of [[], ["--replace"]]) {
      const result = await into(path, ...flags);
      expect([result.code, result.stderr]).toEqual([0, ""]);
      expect(plan(result.stdout)).toEqual(["Memories stored with redacted text, since the server replaces what looks like a secret (1): m-old"]);
      expect(result.stdout).not.toContain(secret);
      const stored = (await rows(source, "Memory")).get(old.id)!;
      expect([stored.content, stored.type, stored.embedding.length]).toEqual(["Use [redacted].", "note", embedding.length]);
      expect(stored.embedding).not.toEqual(embedding);
    }
  }, 180_000);

  test("a skill assignment from a temporary directory is refused: one line says what to do, and it is not read back", async () => {
    const id = "a-full:skill-assignment";
    const place = "/tmp/an-old-skill";
    await insert(source, "Soul", { ...soul("a-full", "a-skill"), id, key: "skill-assignment", metadata: JSON.stringify({ source: place }) });
    const [path, content] = await backup("with-assignment.json");
    expect(content.souls.map((row: Row) => row.id)).toContain(id);
    const result = await into(path);
    expect([result.code, result.stderr]).toEqual([1,
      `Error: Soul ${id} (agent a-full): PUT failed (HTTP 400): skill_source_not_durable; the server does not accept a source in a temporary directory: assign the skill again from a durable source\n`]);
    expect(result.stdout).not.toContain(place);
    expect(result.requests.filter((request) => request.includes("skill-assignment"))).toEqual([`PUT /Soul/${encodeURIComponent(id)}`]);
  }, 180_000);
});

describe("an agent that cannot be written", () => {
  test("is named with the field, and merge leaves out its Souls and Memories", async () => {
    const [bad, long, good] = [agent("r-bad", { publicKey: "none" }), agent("r".repeat(65)), agent("r-good")];
    const owned = [bad, long, good];
    const result = await restore(writeArchive({ agents: owned, souls: owned.map(({ id }) => soul(id, "s")), memories: owned.map(({ id }) => memory(id, `n ${id}`)) }));
    expect(result.code).toBe(1);
    expect(result.stderr.split("\n").filter(Boolean)).toEqual([
      "Error: Agent r-bad (agent r-bad): POST failed (HTTP 400): invalid_archived_agent (publicKey); its Souls (1) and Memories (1) were not written",
      `Error: Agent ${long.id} (agent ${long.id}): POST failed (HTTP 400): invalid_agent_id; its Souls (1) and Memories (1) were not written`,
    ]);
    const [agents, souls, memories] = [await rows(target, "Agent"), await rows(target, "Soul"), await rows(target, "Memory")];
    for (const { id } of owned) expect([id, agents.has(id), souls.has(`${id}:style`), memories.has(`m-${id}`)]).toEqual([id, ...Array(3).fill(id === "r-good")]);
  }, 120_000);

  test("one that is deleted after the first read is not created again; the message says to run the restore again", async () => {
    const row = agent("r-deleted");
    await insert(target, "Agent", row);
    const path = writeArchive({ agents: [{ ...row, displayName: "new" }], souls: [soul(row.id, "s")], memories: [] });
    const result = await heldAt("agent-put-pre", () => restore(path), () => ops(target, { operation: "delete", table: "Agent", ids: [row.id] }));
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("Error: Agent r-deleted (agent r-deleted): PUT failed (HTTP 404): agent_put_requires_existing; the agent may have changed while the restore ran, run the restore again; its Souls (1) and Memories (0) were not written\n");
    expect([(await rows(target, "Agent")).has(row.id), (await rows(target, "Soul")).has(`${row.id}:style`)]).toEqual([false, false]);
    expect((await restore(path)).code).toBe(0);
    expect((await rows(target, "Agent")).get(row.id)!.displayName).toBe("new");
  }, 120_000);

  for (const flags of [[], ["--replace"]]) {
    test(`one that changes after the plan is printed is left as it is: ${flags[0] ?? "merge"}`, async () => {
      const id = (name: string) => `x${flags.length}-${name}`;
      const stored = [agent(id("first")), agent(id("off")), agent(id("demoted"), { role: "admin", admin: true }), agent(id("gone"))];
      await insert(target, "Agent", ...stored);
      const path = writeArchive({ agents: stored.map((row) => ({ ...row, displayName: "new" })), souls: stored.map((row) => soul(row.id, "s")) });
      // The update of the first one waits until the others have changed.
      const result = await heldAt("agent-put-pre", () => restore(path, ...flags), async () => {
        await ops(target, { operation: "update", table: "Agent", records: [{ id: id("off"), status: "deactivated" }, { id: id("demoted"), role: "agent", admin: false }] });
        await ops(target, { operation: "delete", table: "Agent", ids: [id("gone")] });
      });
      expect(result.code).toBe(1);
      const line = (name: string, said: string) => `Error: Agent ${id(name)} (agent ${id(name)}): ${said}`;
      const changed = "not written, since the agent changed or could not be read again while the restore ran; run the restore again";
      const gone = "PUT failed (HTTP 404): agent_put_requires_existing; the agent may have changed while the restore ran, run the restore again";
      expect(result.stderr.split("\n").filter(Boolean)).toEqual([line("off", changed), line("demoted", changed), line("gone", gone + (flags.length === 0 ? "; its Souls (1) and Memories (0) were not written" : ""))]);
      const [agents, souls] = [await rows(target, "Agent"), await rows(target, "Soul")];
      expect(stored.map((row) => pick(agents.get(row.id), ["displayName", "status", "role"]))).toEqual([
        { displayName: "new", status: "active", role: "agent" }, { displayName: null, status: "deactivated", role: "agent" },
        { displayName: null, status: "active", role: "agent" }, { displayName: null, status: null, role: null },
      ]);
      expect([await signsIn(id("off")), await administers(id("demoted"))]).toEqual([[401, "principal_deactivated"], [403, "forbidden"]]);
      // Only merge leaves out the rows of an agent whose update was refused.
      expect(stored.map((row) => souls.has(`${row.id}:style`))).toEqual([true, true, true, flags.length === 1]);
    }, 180_000);
  }

  test("one that appears after the first read is not overwritten", async () => {
    const row = agent("r-appeared");
    const result = await heldAt("agent-admin-mutation-creation-after-roster", () => restore(writeArchive({ agents: [row] })), () => insert(target, "Agent", { ...row, name: "first" }));
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^Error: Agent r-appeared \(agent r-appeared\): POST failed \(HTTP (409\): (agent_already_exists|stored_row_changed)|503\): agent_write_unavailable); the agent may have changed while the restore ran, run the restore again; its Souls \(0\) and Memories \(0\) were not written\n$/);
    expect((await rows(target, "Agent")).get(row.id)!.name).toBe("first");
  }, 120_000);
});
