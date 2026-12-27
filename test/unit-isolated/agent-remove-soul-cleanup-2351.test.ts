import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { bindCli as bindAgent, register as registerAgent, type AgentCli } from "../../src/commands/agent";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair";
import { ApiHttpError, ApiRequestTimeout } from "../../src/lib/auth-resolve";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard";

/**
 * flair#2526: the pair check reads the OS listener table, and the ops endpoint
 * here is a fetch mock with no listener behind it. These tests inject a
 * SIMULATED table: one simulated Harper process id on every port, with a
 * fixed birth identity and a Harper command line. No such process exists.
 */
const SIMULATED_LISTENER_TABLE = {
  listeners: () => ({ kind: "listeners" as const, pids: [24_526] }),
  birth: () => ({ kind: "birth" as const, id: "24526@simulated" }),
  commandLine: () => "node\u0000/simulated/node_modules/harper/dist/bin/harper.js\u0000run\u0000.",
};

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";

const originalFetch = globalThis.fetch;
const originalPass = process.env.FLAIR_ADMIN_PASS;
const originalOpsPort = process.env.FLAIR_OPS_PORT;
const originalUrl = process.env.FLAIR_URL;

/** The operations port the instance serves. */
let opsPort = 19925;

let operations: string[];
let mutations: any[];
/** Per-case answer to one AgentAdminMutation command; null answers the default. */
let mutation: ((body: any) => Response) | null = null;
/** The version both preparations answer and the removal must carry. */
let prepareVersion = "1";
/** Agent rows the mutation answers about, beyond the default id. */
let agentIds = new Set<string>(["owner"]);
/** The creation time the Agent lookup answers; empty when it answers none. */
let agentCreatedAt: { createdAt?: unknown } = {};
/** Other agents' rows the Agent lookup answers first, as for an id with a `*`. */
let otherAgentRows: Array<Record<string, unknown>> = [];
const LOOK_BEFORE = "Look at the row before you run this command again: " +
  "`FLAIR_URL=http://127.0.0.1:19926/ FLAIR_OPS_TARGET=http://127.0.0.1:19925/ flair agent show -- owner` " +
  "(set FLAIR_ADMIN_USER to 'admin' and FLAIR_ADMIN_PASS to its password, and unset FLAIR_TOKEN). ";
const LOOK_FOR_NEW = `${LOOK_BEFORE}This run read the agent created at 2026-12-01T10:00:00.000Z. ` +
  "If the row shows another time, do not run this command again: it can be a new agent, and the next run would remove it.";
const NONE_LEFT = " If no row is stored, there is no Agent row left to remove: the next run looks for rows left for the id.";
const LOOK_THEN_RUN = LOOK_FOR_NEW + NONE_LEFT;
const LOOK_FOR_NONE = `${LOOK_BEFORE}An earlier read in this run found no Agent row. If one is stored now, do not run this command again: it was added since, and the next run would remove it.`;
const LOOK_AT_ADDED = `${LOOK_BEFORE}The row was added after this run found none. If that agent must stay, do not run this command again: the next run would remove it.`;
/** What a missing row means after a `remove` without a confirmed answer. */
const MAY_HAVE_LANDED = "If no row is stored, the removal may have landed: delete the key files yourself if the agent must not return; " +
  "an id left fenced needs a worker restart before it can be added again.";
/** The same text for an id outside the agent-ID rule, which the command quotes. */
const quoted = (text: string, id: string) => text.replace("-- owner`", `-- '${id}'\``);
/** Leftover MemoryHostSource pointer rows, by authorId. */
let pointerRows: Array<{ memoryId: string; authorId: string }> = [];
/** A failed or malformed MemoryHostSource scan. */
let pointerScan: (() => Response) | null = null;
/** A failed or malformed lookup of the Memory rows the pointers name. */
let pointedMemories: (() => Response) | null = null;
let soulScan: (() => Response) | null;
let soulConfirm: (() => Response) | null;
let soulDeleteSkips: Set<string>;
type SoulRow = { id: string; agentId: string; key: string; value: string; createdAt: string };
type MemoryRow = { id: string; agentId: string; content: string; createdAt: string };
let soulStore: Map<string, SoulRow>;
let memoryStore: Map<string, MemoryRow>;
let memoryScan: (() => Response) | null;
let soulDelete: (() => Response) | null;
let purge: (() => void) | null;
let requested: any[];
let soulScans: number;
let log: ReturnType<typeof spyOn>;
let write: ReturnType<typeof spyOn>;
let errorLog: ReturnType<typeof spyOn>;
/** Per-case MemoryPurge answer; null confirms every requested id. */
let purgeAnswer: ((ids: string[]) => unknown) | null = null;
/** The answer to GET /FederationPeers, and the options each read of it carried. */
let peersAnswer: () => unknown = () => ({ peers: [] });
let peerReads: any[] = [];

let restoreGuards: () => void;

beforeEach(() => {
  setInstancePairOsReadsForTests(SIMULATED_LISTENER_TABLE);
  restoreGuards = simulateProvableInstances();
  opsPort = 19925;
  operations = [];
  mutations = [];
  mutation = null;
  prepareVersion = "1";
  agentCreatedAt = { createdAt: "2026-12-01T10:00:00.000Z" };
  otherAgentRows = [];
  agentIds = new Set<string>(["owner"]);
  pointerRows = [];
  pointerScan = null;
  pointedMemories = null;
  soulScan = null;
  soulConfirm = null;
  soulDeleteSkips = new Set();
  soulStore = new Map(["soul-a", "soul-b"].map(id => [id, { id, agentId: "owner", key: id, value: "plain", createdAt: new Date().toISOString() }]));
  memoryStore = new Map();
  memoryScan = null;
  soulDelete = null;
  purge = null;
  requested = [];
  soulScans = 0;
  delete process.env.FLAIR_OPS_PORT;
  process.env.FLAIR_ADMIN_PASS = "secret";
  log = spyOn(console, "log").mockImplementation(() => {});
  write = spyOn(process.stdout, "write").mockImplementation(() => true);
  errorLog = spyOn(console, "error").mockImplementation(() => {});
  delete process.env.FLAIR_URL;
  purgeAnswer = null;
  peersAnswer = () => ({ peers: [] });
  peerReads = [];
  process.exitCode = 0;

  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url) === "http://127.0.0.1:19926/AgentAdminMutation") {
      const body = JSON.parse(init.body);
      mutations.push(body);
      operations.push(`${body.op}:`);
      if (mutation) return mutation(body);
      if (body.op === "prepare") {
        if (!agentIds.has(body.id)) return Response.json({ error: "agent_not_found" }, { status: 404 });
        return Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: prepareVersion });
      }
      if (body.op === "remove") {
        if (body.expectedVersion !== prepareVersion) return Response.json({ error: "stored_row_changed" }, { status: 409 });
        agentIds.delete(body.id);
        return Response.json({ op: "remove", effect: "deleted", deleted_hashes: [body.id], skipped_hashes: [], stored: null });
      }
      return Response.json({ error: "invalid_agent_command" }, { status: 400 });
    }
    expect(String(url)).toBe(`http://127.0.0.1:${opsPort}/`);
    const b = JSON.parse(init.body);
    requested.push(b);
    operations.push(`${b.operation}:${b.table ?? ""}`);
    if (b.operation === "get_configuration") {
      return Response.json({ http: { port: "127.0.0.1:19926" }, operationsApi: { network: { port: `127.0.0.1:${opsPort}` } } });
    }
    if (b.table === "MemoryHostSource") {
      if (pointerScan) return pointerScan();
      return Response.json(pointerRows.filter(row => row.authorId === b.conditions?.[0]?.search_value));
    }
    if (b.table === "Memory" && b.operation === "search_by_id") {
      expect(b.get_attributes).toEqual(["id"]);
      if (pointedMemories) return pointedMemories();
      return Response.json(b.ids.filter((id: string) => memoryStore.has(id)).map((id: string) => ({ id })));
    }
    const selected = <T extends { agentId: string }>(rows: T[]) => {
      if (b.operation === "search_by_conditions") {
        expect(b.conditions).toEqual([{ search_attribute: "agentId", search_type: "equals", search_value: b.conditions[0].search_value }]);
        expect(b.get_attributes).toEqual(["id", "agentId"]);
        return rows.filter(row => row.agentId === b.conditions[0].search_value);
      }
      return rows.filter(row => b.search_value.endsWith("*") ? row.agentId.startsWith(b.search_value.slice(0, -1)) : row.agentId === b.search_value);
    };
    if (b.table === "Memory" && b.operation.startsWith("search")) return memoryScan ? memoryScan() : Response.json(selected([...memoryStore.values()]));
    if (b.table === "Agent" && b.operation === "search_by_value") {
      // As the server does: only the attributes the command asks for.
      return Response.json([...otherAgentRows, { id: b.search_value, name: "Owner", ...agentCreatedAt }].map((row) =>
        Object.fromEntries(Object.entries(row).filter(([field]) => b.get_attributes.includes(field)))));
    }
    if (b.table === "Soul" && b.operation.startsWith("search")) {
      soulScans++;
      if (soulScans === 1) return soulScan ? soulScan() : Response.json(selected([...soulStore.values()]));
      return soulConfirm ? soulConfirm() : Response.json(selected([...soulStore.values()]));
    }
    if (b.table === "Soul" && b.operation === "delete") {
      if (soulDelete) return soulDelete();
      for (const id of b.ids ?? []) if (!soulDeleteSkips.has(id)) soulStore.delete(id);
      return Response.json({ message: "1 of 1 records deleted" });
    }
    if (b.table === "Agent" && b.operation === "delete") {
      return Response.json({ message: "1 of 1 records deleted" });
    }
    return Response.json([]);
  }) as typeof fetch;

  const resolveOpsPort = (opts: { opsPort?: string | number }) =>
    Number(opts.opsPort ?? process.env.FLAIR_OPS_PORT ?? 19925);
  const resolveHttpPort = () => 19926;
  bindAgent({
    api: async (method, path, body, options) => {
      if (method === "GET" && path === "/FederationPeers") {
        peerReads.push(options);
        return peersAnswer();
      }
      expect(method).toBe("POST");
      expect(path).toBe("/MemoryPurge");
      const ids = (body as { ids: string[] }).ids;
      if (purgeAnswer) return purgeAnswer(ids);
      for (const id of ids) memoryStore.delete(id);
      purge?.();
      return { removed: ids.length, removedIds: ids };
    },
    resolveOpsPort,
    resolveHttpPort,
    resolveAgentHomeTarget: (opts: { port?: string | number; opsPort?: string | number }) => ({ httpPort: resolveHttpPort(), opsPort: resolveOpsPort(opts) }),
    b64url: () => "",
    privKeyPath: () => "",
    pubKeyPath: () => "",
    shouldShowInlineSecretWarning: () => false,
    resolveEffectiveOpsUrl: () => undefined,
    agentRecordIsAdmin: () => false,
  } satisfies AgentCli);
});

afterEach(() => {
  setInstancePairOsReadsForTests(null);
  restoreGuards();
  globalThis.fetch = originalFetch;
  if (originalPass === undefined) delete process.env.FLAIR_ADMIN_PASS;
  else process.env.FLAIR_ADMIN_PASS = originalPass;
  if (originalOpsPort === undefined) delete process.env.FLAIR_OPS_PORT;
  else process.env.FLAIR_OPS_PORT = originalOpsPort;
  if (originalUrl === undefined) delete process.env.FLAIR_URL;
  else process.env.FLAIR_URL = originalUrl;
  log.mockRestore();
  write.mockRestore();
  errorLog.mockRestore();
  process.exitCode = 0;
  for (const dir of keyDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function invokeAgentRemove(id = "owner"): Promise<void> {
  const cmd = new Command();
  registerAgent(cmd);
  await cmd.parseAsync(["agent", "remove", id, "--force", "--keep-keys"], { from: "user" });
}

/** The same command with the flags a case needs (no --keep-keys unless asked). */
async function invokeAgentRemoveWith(id: string, flags: string[]): Promise<void> {
  const cmd = new Command();
  registerAgent(cmd);
  await cmd.parseAsync(["agent", "remove", id, "--force", ...flags], { from: "user" });
}

/** Everything the command printed to stderr. */
function errors(): string {
  return errorLog.mock.calls.flat().join("\n");
}

/** Everything it printed to stdout. */
function output(): string {
  return log.mock.calls.flat().join("\n");
}

test("agent remove deletes the agent's Soul rows, confirms them gone, then deletes the Agent", async () => {
  await invokeAgentRemove();
  expect(operations).toEqual([
    "get_configuration:",
    "search_by_value:Agent",
    "prepare:",
    "search_by_conditions:Memory",
    "search_by_conditions:Soul",
    "prepare:",
    "delete:Soul",
    "delete:Soul",
    "search_by_conditions:Soul",
    "search_by_conditions:MemoryHostSource",
    "remove:",
  ]);
  expect(mutations.map((body) => body.op)).toEqual(["prepare", "prepare", "remove"]);
  expect(soulStore.size).toBe(0);
  expect(log.mock.calls.flat().join("\n")).toContain("removed successfully");
});

const scanFailures: [string, () => Response][] = [
  ["a failed scan", () => new Response("ops unavailable", { status: 500 })],
  ["a malformed scan", () => Response.json({ results: [] })],
  ["a scan row without an id", () => Response.json([{ agentId: "owner" }])],
];
for (const [label, scan] of scanFailures) {
  test(`agent remove: ${label} stops before any delete and keeps the Agent and Soul rows`, async () => {
    soulScan = scan;
    await expect(invokeAgentRemove()).rejects.toThrow("The Soul scan for agent 'owner'");
    expect(operations).not.toContain("delete:Soul");
    expect(operations).not.toContain("remove:");
    expect(soulStore.size).toBe(2);
  });
}

const confirmFailures: [string, () => Response][] = [
  ["a failed confirmation scan", () => new Response("ops unavailable", { status: 500 })],
  ["a rejected confirmation request", () => { throw new Error("connection closed"); }],
  ["a malformed confirmation scan", () => Response.json({ results: [] })],
];
for (const [label, confirm] of confirmFailures) {
  test(`agent remove: ${label} fails before the Agent delete and names the Soul ids`, async () => {
    soulConfirm = confirm;
    await expect(invokeAgentRemove()).rejects.toThrow(/soul-a, soul-b/);
    expect(operations).toContain("delete:Soul");
    expect(operations).not.toContain("remove:");
    expect(log.mock.calls.flat().join("\n")).not.toContain("removed successfully");
  });
}

test("agent remove: an unconfirmed Soul delete fails before the Agent delete and names the Soul id that remains", async () => {
  soulDeleteSkips = new Set(["soul-a"]);
  await expect(invokeAgentRemove()).rejects.toThrow(/soul-a/);
  expect(operations.filter((o) => o === "delete:Soul")).toHaveLength(2);
  expect(operations).not.toContain("remove:");
  expect(soulStore.has("soul-a")).toBe(true);
  expect(soulStore.has("soul-b")).toBe(false);
  expect(log.mock.calls.flat().join("\n")).not.toContain("removed successfully");
});

for (const table of ["Memory", "Soul"] as const) {
  test(`agent remove checks every ${table} row owner before deletion`, async () => {
    const rows = [{ id: "owned", agentId: "owner" }, { id: "different", agentId: "other" }];
    if (table === "Memory") memoryScan = () => Response.json(rows);
    else soulScan = () => Response.json(rows);
    let failure: any;
    try { await invokeAgentRemove(); } catch (error) { failure = error; }
    expect(failure?.name).toBe("AgentRemoveOwnerMismatchError");
    expect(failure?.message).toContain(`${table} row 'different'`);
    expect(requested.some(b => b.operation === "delete")).toBe(false);
    expect(soulStore.size).toBe(2);
  });
  test(`agent remove preserves other owners' ${table} rows with a literal agent ID`, async () => {
    const owner = "owner*";
    const other = "owner2";
    agentIds.add(owner);
    soulStore.clear();
    for (const agentId of [owner, other]) {
      for (const suffix of ["a", "b"]) {
        const id = `${agentId}-${suffix}`;
        if (table === "Memory") memoryStore.set(id, { id, agentId, content: "plain", createdAt: new Date().toISOString() });
        else soulStore.set(id, { id, agentId, key: suffix, value: "plain", createdAt: new Date().toISOString() });
      }
    }
    await invokeAgentRemove(owner);
    const rows = table === "Memory" ? [...memoryStore.values()] : [...soulStore.values()];
    expect(rows.map(row => row.id).sort()).toEqual([`${other}-a`, `${other}-b`]);
  });
}

test("agent remove performs Soul confirmation after an empty initial scan and Memory cleanup", async () => {
  soulStore.clear();
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: new Date().toISOString() });
  purge = () => soulStore.set("soul-later", { id: "soul-later", agentId: "owner", key: "tone", value: "plain", createdAt: new Date().toISOString() });
  await expect(invokeAgentRemove()).rejects.toThrow("soul-later");
  expect(soulScans).toBe(2);
  expect(memoryStore.size).toBe(0);
  expect(soulStore.has("soul-later")).toBe(true);
  expect(operations).not.toContain("remove:");
});

test("agent remove checks row ownership on Soul confirmation", async () => {
  soulConfirm = () => Response.json([{ id: "different", agentId: "other" }]);
  await expect(invokeAgentRemove()).rejects.toMatchObject({ name: "AgentRemoveOwnerMismatchError" });
  expect(operations).not.toContain("remove:");
  expect(requested.filter(b => b.operation === "delete").flatMap(b => b.ids)).not.toContain("different");
});

for (const [label, fail] of [
  ["HTTP failure", () => new Response("unavailable", { status: 500 })],
  ["request rejection", () => { throw new Error("connection closed"); }],
] as const) {
  test(`agent remove names the Soul ID on a per-row delete ${label}`, async () => {
    soulDelete = fail;
    await expect(invokeAgentRemove()).rejects.toThrow("Failed to delete Soul 'soul-a'");
    expect(soulStore.size).toBe(2);
    expect(operations).not.toContain("remove:");
    expect(log.mock.calls.flat().join("\n")).not.toContain("removed successfully");
  });
}

// ─── the server command (slice 2b-ii, part 2) ─────────────────────────────────

/** A key directory holding one agent's private key, for the key-file cases. */
const keyDirs: string[] = [];
function keysFor(): { dir: string; privateKey: string } {
  const dir = mkdtempSync(join(tmpdir(), "flair-remove-3489-"));
  keyDirs.push(dir);
  const privateKey = join(dir, "owner.key");
  writeFileSync(privateKey, Buffer.alloc(32, 0x07));
  return { dir, privateKey };
}

for (const [label, answer] of [
  ["an untyped 404", () => new Response("not found", { status: 404 })],
  ["an untyped 405", () => new Response("", { status: 405 })],
  ["a 400 invalid_agent_command on a valid preparation", () => Response.json({ error: "invalid_agent_command" }, { status: 400 })],
] as const) {
  test(`agent remove on an older server (${label}) deletes nothing and names the upgrade`, async () => {
    mutation = (body) => (body.op === "prepare" ? answer() : Response.json({ error: "unexpected command" }, { status: 500 }));
    await invokeAgentRemoveWith("owner", ["--keep-keys"]);
    expect(process.exitCode).toBe(1);
    expect(requested.some((body) => body.operation === "delete")).toBe(false);
    expect(operations).not.toContain("remove:");
    expect(soulStore.size).toBe(2);
    expect(output()).not.toContain("removed successfully");
    expect(errors()).toContain("Upgrade the instance to a server that has it");
  });
}

test("agent remove deletes nothing when the version changes between the two preparations", async () => {
  let prepares = 0;
  mutation = (body) => {
    if (body.op !== "prepare") return Response.json({ error: "unexpected command" }, { status: 500 });
    prepares += 1;
    return Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: prepares === 1 ? "1" : "2" });
  };
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(prepares).toBe(2);
  expect(requested.some((body) => body.operation === "delete")).toBe(false);
  expect(operations).not.toContain("remove:");
  expect(soulStore.size).toBe(2);
  expect(errors()).toEndWith(`(the stored version changed); nothing was deleted. ${LOOK_THEN_RUN}`);
});

test("agent remove sends no removal when the purge does not confirm every id", async () => {
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: new Date().toISOString() });
  memoryStore.set("memory-b", { id: "memory-b", agentId: "owner", content: "plain", createdAt: new Date().toISOString() });
  purgeAnswer = (ids) => ({ removed: 1, removedIds: [ids[0]] });
  await expect(invokeAgentRemoveWith("owner", ["--keep-keys"])).rejects.toThrow();
  expect(operations).not.toContain("remove:");
  expect(output()).not.toContain("removed successfully");
});

test("agent remove stops on a leftover pointer row of a second run and prints the ids and the maintenance run", async () => {
  pointerRows = [{ memoryId: "memory-gone", authorId: "owner" }];
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(operations).not.toContain("remove:");
  expect(agentIds.has("owner"), "the Agent row is still there").toBe(true);
  expect(errors()).toContain("memory-gone");
  expect(errors()).toMatch(/`FLAIR_URL=http:\/\/127\.0\.0\.1:\d+\/ FLAIR_OPS_TARGET=http:\/\/127\.0\.0\.1:\d+\/ flair rem light --agent owner`/);
  expect(errors()).toEndWith(`for that run, set FLAIR_ADMIN_USER to 'admin' and FLAIR_ADMIN_PASS to its password, and unset FLAIR_TOKEN. ${LOOK_THEN_RUN}`);
  expect(output()).not.toContain("removed successfully");
});

test("agent remove goes on past a pointer row whose Memory is still stored for another agent", async () => {
  memoryStore.set("memory-other", { id: "memory-other", agentId: "other", content: "plain", createdAt: new Date().toISOString() });
  pointerRows = [{ memoryId: "memory-other", authorId: "owner" }];
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(0);
  expect(operations).toContain("search_by_id:Memory");
  expect(agentIds.has("owner"), "the Agent row is removed").toBe(false);
  expect(memoryStore.has("memory-other"), "the other agent's Memory stays").toBe(true);
  expect(errors()).toBe("");
});

test("agent remove names only the pointer rows whose Memory is gone", async () => {
  memoryStore.set("memory-other", { id: "memory-other", agentId: "other", content: "plain", createdAt: new Date().toISOString() });
  pointerRows = [{ memoryId: "memory-other", authorId: "owner" }, { memoryId: "memory-gone", authorId: "owner" }];
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(operations).not.toContain("remove:");
  expect(errors()).toContain("1 memory pointer row(s) for 'owner' point to a Memory that is no longer stored: memory-gone.");
  expect(errors()).toContain("found no memories to delete");
  expect(errors()).not.toContain("memory-other");
});

for (const [label, lookup] of [
  ["a failed lookup", () => Response.json([], { status: 500 })],
  ["a malformed lookup", () => Response.json([{}])],
] as const) {
  test(`agent remove stops when the pointed Memory rows cannot be read: ${label}`, async () => {
    pointerRows = [{ memoryId: "memory-gone", authorId: "owner" }];
    pointedMemories = lookup;
    await invokeAgentRemoveWith("owner", ["--keep-keys"]);
    expect(process.exitCode).toBe(1);
    expect(operations).not.toContain("remove:");
    expect(errors()).toContain("MemoryHostSource scan for 'owner' failed");
    expect(errors()).toContain("the Agent record was not deleted, and its key files were kept");
  });
}

test("agent remove prints the fleet-wide maintenance run, never the id as an argument, for an id outside the rule", async () => {
  const id = "owner; touch x";
  agentIds.add(id);
  pointerRows = [{ memoryId: "memory-gone", authorId: id }];
  await invokeAgentRemoveWith(id, ["--keep-keys", "--admin-user", "ops-admin"]);
  expect(process.exitCode).toBe(1);
  expect(operations).not.toContain("remove:");
  expect(errors()).toMatch(/a fleet-wide `FLAIR_URL=http:\/\/127\.0\.0\.1:\d+\/ FLAIR_OPS_TARGET=http:\/\/127\.0\.0\.1:\d+\/ flair rem light`, with FLAIR_AGENT_ID unset/);
  expect(errors()).toContain("set FLAIR_ADMIN_USER to 'ops-admin' and FLAIR_ADMIN_PASS to its password, and unset FLAIR_TOKEN");
  expect(errors()).not.toContain("--agent owner");
});

for (const [label, scan] of [
  ["a failed scan", () => Response.json([], { status: 500 })],
  ["a row without a memory id", () => Response.json([{ authorId: "owner" }])],
  ["another author's row", () => Response.json([{ memoryId: "memory-gone", authorId: "other" }])],
] as const) {
  test(`agent remove stops when the pointer-row scan cannot be read: ${label}`, async () => {
    pointerScan = scan;
    await invokeAgentRemoveWith("owner", ["--keep-keys"]);
    expect(process.exitCode).toBe(1);
    expect(operations).not.toContain("remove:");
    expect(errors()).toContain("MemoryHostSource scan for 'owner' failed");
    expect(output()).not.toContain("removed successfully");
  });
}

for (const [label, answer, said] of [
  ["a 409 refusal", () => Response.json({ error: "stored_row_changed" }, { status: 409 }), ["HTTP 409 stored_row_changed", "The Agent row may remain, and its key files were kept", LOOK_THEN_RUN]],
  ["a 404 refusal", () => Response.json({ error: "agent_not_found" }, { status: 404 }), ["the server found no Agent row (HTTP 404 agent_not_found)", "Its key files were kept"]],
] as const) {
  test(`agent remove keeps the key files and names no recheck on ${label}`, async () => {
    const keys = keysFor();
    memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: new Date().toISOString() });
    mutation = (body) => (body.op === "remove" ? answer() : Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "1" }));
    await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(keys.privateKey)).toEqual(Buffer.alloc(32, 0x07));
    expect(output()).not.toContain("removed successfully");
    expect(errors()).toContain("removing the Agent row for 'owner' failed");
    expect(errors()).toContain("were already deleted");
    for (const text of said) expect(errors()).toContain(text);
    if (label === "a 404 refusal") expect(errors()).not.toContain("may remain");
    expect(errors(), "a proven refusal fences nothing").not.toContain("recheck");
  });
}

for (const [label, answer] of [
  ["an outcome-unknown refusal", () => Response.json({ error: "write_outcome_unknown", remedy: "recheck" }, { status: 503 })],
  ["a lost answer", () => { throw new Error("connection closed"); }],
  ["a malformed success", () => Response.json({ op: "remove", effect: "deleted", deleted_hashes: ["other"], skipped_hashes: [], stored: null })],
] as const) {
  test(`agent remove keeps the key files and reports the phase on ${label}`, async () => {
    const keys = keysFor();
    memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: new Date().toISOString() });
    mutation = (body) => (body.op === "remove" ? answer() : Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "1" }));
    opsPort = 29925;
    await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir, "--ops-port", "29925", "--admin-user", "ops admin"]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(keys.privateKey)).toEqual(Buffer.alloc(32, 0x07));
    expect(output()).not.toContain("removed successfully");
    expect(errors()).toContain("removing the Agent row for 'owner' failed");
    expect(errors()).toContain("were already deleted");
    expect(errors()).toContain("The Agent row may remain, and its key files were kept");
    expect(errors()).toEndWith(
      `${LOOK_FOR_NEW.replace("19925", "29925").replace("'admin'", "'ops admin'")} If a row is stored, recheck on the same worker before anything else, also when it is a new agent: ` +
        `flair principal recheck --ops-port 29925 --admin-user 'ops admin' --admin-pass-file '<path>' -- owner. ${MAY_HAVE_LANDED}`,
    );
  });
}

test("agent remove deletes the key files and prints today's success once", async () => {
  const keys = keysFor();
  await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(0);
  expect(operations).toContain("remove:");
  expect(mutations.find((body) => body.op === "remove")).toEqual({ op: "remove", id: "owner", expectedVersion: "1" });
  expect(existsSync(keys.privateKey), "the key file is gone").toBe(false);
  expect(output()).toContain("Removed 1 key file(s).");
  expect(output().match(/removed successfully/g)).toHaveLength(1);
  expect(errors()).toBe("");
});

test("agent remove preserves the key files with --keep-keys and prints the preserved line", async () => {
  const keys = keysFor();
  await invokeAgentRemoveWith("owner", ["--keep-keys", "--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(0);
  expect(readFileSync(keys.privateKey), "the key file is untouched").toEqual(Buffer.alloc(32, 0x07));
  expect(output()).toContain("Key files preserved (--keep-keys).");
  expect(operations).toContain("remove:");
});

test("agent remove stops before anything when the preparation finds no row and nothing is left for it", async () => {
  const keys = keysFor();
  agentIds.delete("owner");
  soulStore.clear();
  await invokeAgentRemoveWith("owner", ["--keep-keys", "--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(1);
  expect(errors(), "no key file is named").toBe("Error: no agent 'owner' exists; nothing was deleted.");
  expect(existsSync(keys.privateKey)).toBe(true);
  expect(requested.some((body) => body.operation === "delete")).toBe(false);
  expect(operations).not.toContain("remove:");
  expect(soulStore.size).toBe(0);
});

test("agent remove carries a literal legacy id to the removal command", async () => {
  agentIds.add("owner*");
  await invokeAgentRemoveWith("owner*", ["--keep-keys"]);
  expect(process.exitCode).toBe(0);
  expect(mutations.find((body) => body.op === "prepare")).toEqual({ op: "prepare", id: "owner*", for: "remove" });
  expect(mutations.find((body) => body.op === "remove")).toEqual({ op: "remove", id: "owner*", expectedVersion: "1" });
});

test("agent remove blames the calling administrator, not the target, for a 403 kind code", async () => {
  mutation = () => Response.json({ error: "surface_principal_dormant" }, { status: 403 });
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(errors()).toContain("nothing was deleted");
  expect(errors()).toContain("This code refers to the calling administrator: removal applies no kind rule to 'owner'.");
  expect(requested.some((body) => body.operation === "delete")).toBe(false);
  expect(soulStore.size).toBe(2);
});

for (const id of ["owner", "owner*"]) {
  test(`agent remove deletes nothing and names no recheck on an unconfirmed preparation of ${id}`, async () => {
    agentIds.add(id);
    mutation = () => Response.json({ error: "agent_busy" }, { status: 503 });
    await invokeAgentRemoveWith(id, ["--keep-keys"]);
    expect(process.exitCode).toBe(1);
    expect(errors()).toContain(`could not confirm the removal's preparation for '${id}' (HTTP 503 agent_busy); nothing was deleted. ${id === "owner" ? LOOK_THEN_RUN : quoted(LOOK_THEN_RUN, id)}`);
    expect(errors()).not.toContain("recheck");
    expect(mutations.map((body) => body.op)).toEqual(["prepare"]);
    expect(requested.some((body) => body.table === "Memory" || body.table === "Soul")).toBe(false);
  });
}

for (const [label, answer, said] of [
  ["a refused", () => Response.json({ error: "agent_not_found" }, { status: 404 }), "the server refused the read (HTTP 404 agent_not_found)"],
  ["an unconfirmed", () => Response.json({ error: "agent_busy" }, { status: 503 }), "HTTP 503 agent_busy"],
  ["an unaccepted", () => new Response("not found", { status: 404 }), "the server did not accept the preparation"],
] as const) {
  test(`agent remove deletes nothing on ${label} second preparation`, async () => {
    let prepares = 0;
    mutation = (body) => (++prepares === 1
      ? Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "1" })
      : answer());
    await invokeAgentRemoveWith("owner", ["--keep-keys"]);
    expect(process.exitCode).toBe(1);
    expect(prepares).toBe(2);
    expect(errors()).toContain(`could not be confirmed again before the first deletion (${said}); nothing was deleted. ${LOOK_THEN_RUN}`);
    expect(requested.some((body) => body.operation === "delete")).toBe(false);
    expect(soulStore.size).toBe(2);
  });
}

test("agent remove says on a failed Soul delete that the memories are gone and the Agent row and keys are kept", async () => {
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: new Date().toISOString() });
  soulDelete = () => new Response("unavailable", { status: 500 });
  const failed = invokeAgentRemove();
  await expect(failed).rejects.toThrow("the memories scanned for 'owner' were already deleted");
  await expect(failed).rejects.toThrow("the Agent record was not deleted, with its key files kept");
  expect(memoryStore.size).toBe(0);
  expect(operations).not.toContain("remove:");
});

test("agent remove tells an id outside the rule to inspect the row after an unconfirmed removal, with no recheck command", async () => {
  agentIds.add("owner*");
  mutation = (body) => (body.op === "remove"
    ? Response.json({ error: "write_outcome_unknown" }, { status: 503 })
    : Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "1" }));
  await invokeAgentRemoveWith("owner*", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(errors()).toEndWith(`${quoted(LOOK_FOR_NEW, "owner*")} Recheck cannot take this id (it is outside the agent-ID rule). ${MAY_HAVE_LANDED}`);
  expect(errors()).not.toContain("flair principal recheck");
});

test("agent remove takes the name and the creation time from the row with exactly the id", async () => {
  agentIds.add("owner*");
  otherAgentRows = [{ id: "owner", name: "Other", createdAt: "2026-11-01T10:00:00.000Z" }];
  mutation = (body) => (body.op === "remove"
    ? Response.json({ error: "stored_row_changed" }, { status: 409 })
    : Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "1" }));
  await invokeAgentRemoveWith("owner*", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(output()).toContain("Removing agent 'Owner' (owner*)");
  expect(errors()).toEndWith(quoted(LOOK_THEN_RUN, "owner*"));
});

for (const [label, answered] of [
  ["no creation time", {}],
  ["a creation time that is not a string", { createdAt: 1 }],
  ["a creation time that is not a timestamp", { createdAt: "2026-12-01`; echo" }],
] as const) {
  test(`agent remove names no creation time when the lookup answers ${label}`, async () => {
    agentCreatedAt = answered;
    mutation = (body) => (body.op === "remove"
      ? Response.json({ error: "stored_row_changed" }, { status: 409 })
      : Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "1" }));
    await invokeAgentRemoveWith("owner", ["--keep-keys"]);
    expect(process.exitCode).toBe(1);
    expect(errors()).toEndWith(`${LOOK_BEFORE}If the id was added again since, do not run this command again: the next run would remove that new agent.${NONE_LEFT}`);
    expect(errors()).not.toContain("created at");
  });
}

// ─── an id whose Agent row is already gone ───────────────────────────────────

const stamp = () => new Date().toISOString();

test("agent remove deletes the Memory and Soul rows left for an id with no Agent row", async () => {
  agentIds.delete("owner");
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: stamp() });
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(0);
  expect(memoryStore.size).toBe(0);
  expect(soulStore.size).toBe(0);
  expect(mutations.map((body) => body.op)).toEqual(["prepare", "prepare", "prepare", "prepare"]);
  expect(operations).not.toContain("remove:");
  expect(output()).toContain("No Agent row exists for 'owner'; 1 Memory row(s) and 2 Soul row(s) carry the id.");
  expect(output()).toContain("The rows left for 'owner' were deleted; it had no Agent row.");
  expect(errors()).toBe("");
});

test("agent remove deletes the Soul rows left when no Memory row carries the id", async () => {
  agentIds.delete("owner");
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(0);
  expect(soulStore.size).toBe(0);
  expect(output()).toContain("0 Memory row(s) and 2 Soul row(s)");
  expect(output()).toContain("Deleting the rows left for 'owner' (no Agent row exists)...");
  expect(operations).not.toContain("remove:");
});

test("agent remove prints the pointer cleanup, and that no Agent row exists, when only pointers are left", async () => {
  agentIds.delete("owner");
  soulStore.clear();
  pointerRows = [{ memoryId: "memory-gone", authorId: "owner" }];
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(operations).not.toContain("remove:");
  expect(errors()).toContain("1 memory pointer row(s) for 'owner' point to a Memory that is no longer stored: memory-gone.");
  expect(errors()).toMatch(/flair rem light --agent owner/);
  expect(errors()).toEndWith(`and unset FLAIR_TOKEN. ${LOOK_FOR_NONE}`);
  expect(errors()).toContain("no Agent row was found for 'owner'");
  expect(output()).toContain("carry the id. 1 leftover memory pointer row(s) carry it too: while one is left, the run ends with an error and keeps the key files.");
  expect(output()).not.toContain("were deleted; it had no Agent row");
});

test("agent remove does not announce a key delete that a leftover pointer row stops", async () => {
  const keys = keysFor();
  agentIds.delete("owner");
  pointerRows = [{ memoryId: "memory-gone", authorId: "owner" }];
  await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(1);
  expect(output()).toMatch(/keeps the key files\. These key files on this host are deleted only if none is left by then: \S+owner\.key\./);
  expect(output()).not.toContain("are deleted too");
  expect(errors()).toContain("and its key files were kept");
  expect(existsSync(keys.privateKey)).toBe(true);
});

test("agent remove deletes nothing when an Agent row exists at the second preparation", async () => {
  let prepares = 0;
  mutation = (body) => {
    if (body.op !== "prepare") return Response.json({ error: "unexpected command" }, { status: 500 });
    prepares += 1;
    return prepares === 1
      ? Response.json({ error: "agent_not_found" }, { status: 404 })
      : Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "1" });
  };
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: stamp() });
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(prepares).toBe(2);
  expect(errors()).toBe(`Error: could not confirm again that 'owner' has no Agent row (the server found an Agent row for it); nothing was deleted. ${LOOK_AT_ADDED}`);
  expect(requested.some((body) => body.operation === "delete")).toBe(false);
  expect(mutations.some((body) => body.op === "remove")).toBe(false);
  expect(memoryStore.size).toBe(1);
  expect(soulStore.size).toBe(2);
});

for (const [table, scan] of [
  ["Memory", () => Response.json([], { status: 500 })],
  ["Soul", () => Response.json({ results: [] })],
] as const) {
  test(`agent remove stops on a failed ${table} scan for an id with no Agent row, with the scan's own error`, async () => {
    agentIds.delete("owner");
    if (table === "Memory") memoryScan = scan;
    else soulScan = scan;
    await expect(invokeAgentRemoveWith("owner", ["--keep-keys"])).rejects.toThrow(`The ${table} scan for agent 'owner' failed`);
    expect(requested.some((body) => body.operation === "delete")).toBe(false);
    expect(mutations.some((body) => body.op === "remove")).toBe(false);
    expect(soulStore.size).toBe(2);
    expect(output()).not.toContain("were deleted; it had no Agent row");
  });
}

test("agent remove on a failed Soul delete says that no Agent row was found, not that a row was kept", async () => {
  agentIds.delete("owner");
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: stamp() });
  soulDelete = () => new Response("unavailable", { status: 500 });
  const failed = invokeAgentRemoveWith("owner", ["--keep-keys"]);
  await expect(failed).rejects.toThrow("Failed to delete Soul 'soul-a'");
  await expect(failed).rejects.toThrow("no Agent row was found for 'owner', with its key files kept");
  const text = await failed.catch((error: Error) => error.message);
  expect(text).not.toContain("Agent record was not deleted");
  expect(text).not.toContain("Agent row may remain");
  expect(memoryStore.size).toBe(0);
  expect(mutations.some((body) => body.op === "remove")).toBe(false);
});

test("agent remove deletes the key files after cleaning up the rows left for a gone agent", async () => {
  const keys = keysFor();
  agentIds.delete("owner");
  await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(0);
  expect(existsSync(keys.privateKey), "the key file is gone").toBe(false);
  expect(output()).toMatch(/carry the id\. These key files on this host are deleted too: \S+owner\.key\./);
  expect(output()).toContain("Removed 1 key file(s).");
  expect(output()).toContain("it had no Agent row");
});

test("agent remove keeps the key files with --keep-keys on the absent-row path", async () => {
  const keys = keysFor();
  agentIds.delete("owner");
  await invokeAgentRemoveWith("owner", ["--keep-keys", "--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(0);
  expect(readFileSync(keys.privateKey), "the key file is untouched").toEqual(Buffer.alloc(32, 0x07));
  expect(output()).toContain("Key files preserved (--keep-keys).");
  expect(output()).not.toContain("are deleted too");
  expect(mutations.some((body) => body.op === "remove")).toBe(false);
});

test("agent remove keeps the Soul rows and the key file of an agent created during the purge", async () => {
  const keys = keysFor();
  agentIds.delete("owner");
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: stamp() });
  purge = () => agentIds.add("owner");
  await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(1);
  expect(soulStore.size).toBe(2);
  expect(existsSync(keys.privateKey), "the key file is kept").toBe(true);
  expect(errors()).toContain(
    "could not confirm again that 'owner' has no Agent row (the server found an Agent row for it). " +
      "The memories scanned for 'owner' were already deleted. No Soul row was deleted. Its key files were kept. " +
      LOOK_AT_ADDED,
  );
  expect(output()).not.toContain("it had no Agent row");
});

test("agent remove keeps the key file of an agent created during the Soul deletes", async () => {
  const keys = keysFor();
  agentIds.delete("owner");
  soulDelete = () => {
    soulStore.clear();
    agentIds.add("owner");
    return Response.json({ message: "1 of 1 records deleted" });
  };
  await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(1);
  expect(existsSync(keys.privateKey), "the key file is kept").toBe(true);
  expect(errors()).toEndWith(`The scans for 'owner' found no memories to delete. The Soul rescan found no rows left. Its key files were kept. ${LOOK_AT_ADDED}`);
  expect(output()).not.toContain("it had no Agent row");
});

for (const [read, reads, status, code, said] of [
  ["second", 1, 403, "surface_principal_dormant", "the server refused the read (HTTP 403 surface_principal_dormant)"],
  ["third", 2, 503, "agent_busy", "(HTTP 503 agent_busy)"],
  ["third", 2, 400, "invalid_agent_command", "(the server did not accept the preparation)"],
  ["last", 3, 403, "surface_principal_dormant", "the server refused the read (HTTP 403 surface_principal_dormant)"],
] as const) {
  test(`agent remove stops when the ${read} read of an id with no Agent row answers ${status} ${code}, and keeps the key file`, async () => {
    const keys = keysFor();
    memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: stamp() });
    let prepares = 0;
    mutation = () => (prepares++ < reads
      ? Response.json({ error: "agent_not_found" }, { status: 404 })
      : Response.json({ error: code }, { status }));
    await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir]);
    expect(process.exitCode).toBe(1);
    expect(prepares).toBe(reads + 1);
    expect(memoryStore.size).toBe(read === "second" ? 1 : 0);
    expect(soulStore.size).toBe(read === "last" ? 0 : 2);
    expect(existsSync(keys.privateKey)).toBe(true);
    expect(errors()).toContain(said);
    expect(errors()).toEndWith(LOOK_FOR_NONE);
    expect(output()).not.toContain("it had no Agent row");
  });
}

test("agent remove names the key files that are still there when nothing else is left, and keeps them", async () => {
  const keys = keysFor();
  agentIds.delete("owner");
  soulStore.clear();
  await invokeAgentRemoveWith("owner", ["--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(1);
  expect(existsSync(keys.privateKey)).toBe(true);
  expect(errors()).toMatch(
    /^Error: no agent 'owner' exists; nothing was deleted\. Key files for it are still on this host: \S+owner\.key\. Delete them yourself if the agent must not return\.$/,
  );
});

test("agent remove names the failed pointer scan for an id with no Agent row, and deletes nothing", async () => {
  agentIds.delete("owner");
  pointerScan = () => Response.json([], { status: 500 });
  await invokeAgentRemoveWith("owner", ["--keep-keys"]);
  expect(process.exitCode).toBe(1);
  expect(errors()).toBe("Error: the MemoryHostSource scan for 'owner' failed (operations API returned 500); nothing was deleted.");
  expect(requested.some((body) => body.operation === "delete")).toBe(false);
  expect(soulStore.size).toBe(2);
});

test("agent remove cleans up a literal legacy id with no Agent row and leaves key files to the operator", async () => {
  const id = "../owner";
  soulStore.set("soul-legacy", { id: "soul-legacy", agentId: id, key: "tone", value: "plain", createdAt: stamp() });
  const keys = keysFor(); // holds owner.key, another agent's
  await invokeAgentRemoveWith(id, ["--keys-dir", keys.dir]);
  expect(process.exitCode).toBe(0);
  expect(soulStore.has("soul-legacy")).toBe(false);
  expect(existsSync(keys.privateKey), "the other agent's key is kept").toBe(true);
  expect(output()).toContain("Key files for '../owner' are not deleted by this command");
  expect(output()).not.toContain("are deleted too");
});

test("agent remove refuses the absent-row path without a TTY and without --force", async () => {
  agentIds.delete("owner");
  const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit ${code}`);
  }) as never);
  try {
    const cmd = new Command();
    registerAgent(cmd);
    await expect(cmd.parseAsync(["agent", "remove", "owner", "--keep-keys"], { from: "user" })).rejects.toThrow("process.exit 1");
  } finally {
    exit.mockRestore();
  }
  expect(errors()).toContain("stdin is not a TTY. Use --force to skip confirmation.");
  expect(requested.some((body) => body.operation === "delete")).toBe(false);
  expect(soulStore.size).toBe(2);
  expect(output()).not.toContain("About to permanently");
});

/** The command without --force on a terminal where the operator types `reply`. */
async function invokeAgentRemoveTyping(reply: string, flags: string[], isTTY = true): Promise<void> {
  const terminal = Object.assign(new PassThrough(), { isTTY });
  terminal.write(reply);
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { configurable: true, value: terminal });
  const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit ${code}`);
  }) as never);
  try {
    const cmd = new Command();
    registerAgent(cmd);
    await cmd.parseAsync(["agent", "remove", "owner", ...flags], { from: "user" });
  } finally {
    exit.mockRestore();
    Object.defineProperty(process, "stdin", stdin);
  }
}

/** What the prompt says before it waits for the reply. */
function expectAbsentRowPrompt(): void {
  expect(output()).toContain("About to permanently delete the rows left for 'owner' (no Agent row exists)\n   Memories to delete: 1");
  expect(output()).not.toContain("About to permanently remove agent");
  expect(write.mock.calls.flat().join("")).toContain("Type 'yes' to confirm: ");
}

test("agent remove deletes the rows left for an id with no Agent row after a typed yes", async () => {
  agentIds.delete("owner");
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: stamp() });
  await invokeAgentRemoveTyping("yes\n", ["--keep-keys"]);
  expectAbsentRowPrompt();
  expect(process.exitCode).toBe(0);
  expect(memoryStore.size).toBe(0);
  expect(soulStore.size).toBe(0);
  expect(mutations.some((body) => body.op === "remove")).toBe(false);
  expect(output()).toContain("The rows left for 'owner' were deleted; it had no Agent row.");
});

test("agent remove deletes nothing for an id with no Agent row when the reply is not yes", async () => {
  agentIds.delete("owner");
  memoryStore.set("memory-a", { id: "memory-a", agentId: "owner", content: "plain", createdAt: stamp() });
  await expect(invokeAgentRemoveTyping("y\n", ["--keep-keys"])).rejects.toThrow("process.exit 0");
  expectAbsentRowPrompt();
  expect(output()).toEndWith("Aborted.");
  expect(memoryStore.size).toBe(1);
  expect(soulStore.size).toBe(2);
  expect(requested.some((body) => body.operation === "delete")).toBe(false);
  expect(mutations.map((body) => body.op), "no second preparation").toEqual(["prepare"]);
});

for (const [reply, kept] of [["yes", false], ["y", true]] as const) {
  test(`agent remove names the key files before it asks for the confirmation, and ${kept ? "keeps" : "deletes"} them after a typed ${reply}`, async () => {
    const keys = keysFor();
    agentIds.delete("owner");
    const said: string[] = [];
    log.mockImplementation((...line: unknown[]) => void said.push(line.join(" ")));
    write.mockImplementation((text: unknown) => said.push(String(text)) > 0);
    const run = invokeAgentRemoveTyping(`${reply}\n`, ["--keys-dir", keys.dir]);
    if (kept) await expect(run).rejects.toThrow("process.exit 0");
    else await run;
    const named = said.findIndex((line) => /These key files on this host are deleted too: \S+owner\.key\./.test(line));
    const asked = said.findIndex((line) => line.includes("Type 'yes' to confirm: "));
    expect(named).toBeGreaterThanOrEqual(0);
    expect(asked, said.join("\n")).toBeGreaterThan(named);
    expect(existsSync(keys.privateKey)).toBe(kept);
  });
}

// ─── flair#3489 — what a removal means on a paired instance ───────────────────

const PAIRED = "Note: this instance is paired with flair_a, flair_b. The removal applies to this instance only.\n" +
  "   A paired instance that still has the agent and syncs to this one can create it here again:\n" +
  "   when the agent's record changes there, or when that sync starts again from an older point.\n";
const DISABLE = "   If the agent must not sign in here again, use `flair principal disable --ops-port 19925 --admin-user admin --admin-pass-file '<path>' -- owner` instead.\n";
const EVERYWHERE = "   To remove it for good, remove it on every paired instance too, first on those that sync to this one.";
const twoPeers = () => ({ peers: [{ id: "flair_a", role: "spoke", status: "paired" }, { id: "flair_b", role: "hub", status: "connected" }] });
/** Everything printed, prompt included, in order. */
function recordPrinted(): string[] {
  const said: string[] = [];
  log.mockImplementation((...line: unknown[]) => void said.push(line.join(" ")));
  write.mockImplementation((text: unknown) => said.push(String(text)) > 0);
  return said;
}

test("agent remove on a paired instance prints the notice before the prompt, and a typed yes removes the agent", async () => {
  peersAnswer = twoPeers;
  const said = recordPrinted();
  await invokeAgentRemoveTyping("yes\n", ["--keep-keys"]);
  expect(said[0]).toBe(PAIRED + DISABLE + EVERYWHERE);
  expect(said[1]).toContain("About to permanently remove agent 'Owner' (owner)");
  expect(said.join("\n")).toContain("Type 'yes' to confirm: ");
  expect(process.exitCode).toBe(0);
  expect(mutations.map((body) => body.op)).toEqual(["prepare", "prepare", "remove"]);
  // Read once, with the instance and the credential this command already uses.
  expect(peerReads).toEqual([{
    baseUrl: "http://127.0.0.1:19926", opsUrl: "http://127.0.0.1:19925/", explicitAdminPass: "secret", adminUser: "admin", agentId: null, deadlineMs: 10_000,
  }]);
});

test("agent remove on a paired instance deletes nothing when the reply is not yes", async () => {
  peersAnswer = twoPeers;
  const said = recordPrinted();
  await expect(invokeAgentRemoveTyping("no\n", ["--keep-keys"])).rejects.toThrow("process.exit 0");
  expect(said[0]).toStartWith(PAIRED);
  expect(said.at(-1)).toBe("Aborted.");
  expect(mutations.map((body) => body.op)).toEqual(["prepare"]);
  expect(soulStore.size).toBe(2);
});

test("agent remove --force on a paired instance prints the notice first and goes on", async () => {
  peersAnswer = twoPeers;
  await invokeAgentRemove();
  expect(log.mock.calls[0]).toEqual([PAIRED + DISABLE + EVERYWHERE]);
  expect(log.mock.calls[1]).toEqual(["Removing agent 'Owner' (owner) with 0 memories..."]);
  expect(process.exitCode).toBe(0);
  expect(output()).toContain("removed successfully");
});

for (const [label, peers] of [
  ["no peer", []],
  ["a revoked peer only", [{ id: "flair_a", role: "spoke", status: "revoked" }]],
] as const) {
  test(`agent remove prints nothing about paired instances with ${label}`, async () => {
    peersAnswer = () => ({ peers });
    await invokeAgentRemove();
    expect(peerReads).toHaveLength(1);
    expect(log.mock.calls[0]).toEqual(["Removing agent 'Owner' (owner) with 0 memories..."]);
    expect(output()).not.toContain("paired");
    expect(process.exitCode).toBe(0);
  });
}

test("agent remove names a peer in every state but revoked, with control characters escaped", async () => {
  peersAnswer = () => ({ peers: [
    { id: "flair_gone", status: "revoked" }, { id: "flair_off", status: "disconnected" }, { id: "flair_none" }, { status: "paired" }, { id: "odd\u001b[2J", status: "paired" },
  ] });
  await invokeAgentRemove();
  expect(output()).toStartWith("Note: this instance is paired with flair_off, flair_none, an instance without an id, odd\\u{1b}[2J. ");
});

for (const [label, answer, reason] of [
  ["the server cannot read them", () => { throw new ApiHttpError(503, "peers_unreadable"); }, "HTTP 503"],
  ["no answer comes in time", () => { throw new ApiRequestTimeout("GET", "/FederationPeers", 10_000, undefined, "explicit"); }, "no complete answer within 10 s"],
  ["the answer holds no list", () => ({ ok: true }), "Error"],
] as const) {
  test(`agent remove says so in one line and goes on when ${label}`, async () => {
    peersAnswer = answer;
    await invokeAgentRemove();
    expect(log.mock.calls[0]).toEqual([
      `Note: the paired instances could not be read (${reason}). A paired instance that still has the agent can create it here again; ` +
        "if the agent must not sign in here again, use `flair principal disable --ops-port 19925 --admin-user admin --admin-pass-file '<path>' -- owner` instead.",
    ]);
    expect(process.exitCode).toBe(0);
    expect(output()).toContain("removed successfully");
  });
}

test("agent remove names no command for an id with no Agent row, which cannot be disabled", async () => {
  agentIds.delete("owner");
  peersAnswer = twoPeers;
  await invokeAgentRemove();
  expect(output()).toContain(PAIRED + EVERYWHERE);
  expect(output()).not.toContain("principal disable");
  peersAnswer = () => { throw new ApiHttpError(503, "peers_unreadable"); };
  soulStore.set("soul-a", { id: "soul-a", agentId: "owner", key: "soul-a", value: "plain", createdAt: stamp() });
  soulScans = 0;
  await invokeAgentRemove();
  expect(output()).toContain("(HTTP 503). A paired instance that still has the agent can create it here again.");
  expect(output()).not.toContain("principal disable");
});

for (const [label, id, flags, command] of [
  ["the operations port, when the HTTP port was given", "owner", ["--port", "19926"], "flair principal disable --ops-port 19925 --admin-user admin --admin-pass-file '<path>' -- owner"],
  ["the administrator, when a name was given", "owner", ["--admin-user", "ops admin"],
    "flair principal disable --ops-port 19925 --admin-user 'ops admin' --admin-pass-file '<path>' -- owner"],
  ["an id that starts with a dash", "-owner", [], "flair principal disable --ops-port 19925 --admin-user admin --admin-pass-file '<path>' -- -owner"],
] as const) {
  test(`agent remove names the command that disables the agent with ${label}`, async () => {
    agentIds.add(id);
    peersAnswer = twoPeers;
    const cmd = new Command();
    registerAgent(cmd);
    await cmd.parseAsync(["agent", "remove", "--force", "--keep-keys", ...flags, "--", id], { from: "user" });
    expect(output()).toContain(`use \`${command}\` instead.`);
  });
}

for (const [label, answer] of [["with the notice", twoPeers], ["when the peers cannot be read", () => ({ ok: true })]] as const) {
  test(`agent remove names the operations port where FLAIR_URL is set, ${label}`, async () => {
    process.env.FLAIR_URL = "https://flair.example.com";
    peersAnswer = answer;
    await invokeAgentRemove();
    expect(output()).toContain("use `flair principal disable --ops-port 19925 --admin-user admin --admin-pass-file '<path>' -- owner` instead.");
  });
}

test("agent remove reads no peers for an id outside the rule: no sync creates it, and it cannot be disabled", async () => {
  agentIds.add("old.owner");
  peersAnswer = twoPeers;
  await invokeAgentRemove("old.owner");
  expect(peerReads).toEqual([]);
  expect(output()).not.toContain("paired");
  expect(output()).toContain("removed successfully");
});

test("agent remove without a terminal and without --force reads no peers", async () => {
  peersAnswer = twoPeers;
  await expect(invokeAgentRemoveTyping("no\n", ["--keep-keys"], false)).rejects.toThrow("process.exit 1");
  expect(errors()).toBe("Error: stdin is not a TTY. Use --force to skip confirmation.");
  expect(peerReads).toEqual([]);
  expect(output()).toBe("");
});
