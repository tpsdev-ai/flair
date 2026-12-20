// flair#3293 — real Harper: the visibility backfill stamps a Memory row that
// is stored with no own `id` attribute, and its run completes.
//
// Memory.patch() stores the row's id when it creates a row, so this file seeds
// the row through the table's own patch: a private copy of the built component
// carries a test-only resource that calls `databases.flair.Memory.patch(id,
// fields)`. The request body names the row's id and its `fields` name none, so
// the stored row has no own id attribute. The scratch server is pinned to
// RocksDB, whose record cache returns the same value object for an ordinary
// read, so a later request reads the row with `uncachedRead`, skips that cache,
// and checks that it got a distinct object before reporting the seeded content
// and no own `id` or `visibility` property. The visibility backfill also
// stamps the row, so the test checks that no migration cycle has run since the
// boot cycle (HealthDetail lastCycleAt), then waits for the follow-up cycle 30 s
// after the boot cycle.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  awaitMigrationStateFile,
  startHarper,
  stopHarper,
  type HarperInstance,
  HARPER_START_BUDGET_MS,
  HARPER_STOP_BUDGET_MS,
} from "../helpers/harper-lifecycle";

const ROW_ID = "row-without-id-3293";
const KEYED_ID = "keyed-3293";
const DECOY_ID = "decoy-3293";
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);
const SEED_MODULE_REL = join("dist", "resources", "zz-test-seed-row-without-id-3293.js");

const SEEDED = { agentId: "agent-a-3293", content: "standard note stored with no id attribute" };

// Test-only, two requests:
// - seed: writes a Memory row through the table's own patch; the body names the
//   row's id and its `fields` name none.
// - read: reports whether the primary store is RocksDB, whether two ordinary
//   reads of the key returned the same value object, and whether a read with
//   `uncachedRead` (which skips the table's record cache) returned a distinct
//   object; then the decoded row's own property names, content and agentId.
const SEED_MODULE_SRC = `import { Resource, databases } from "harper";
export class SeedRowWithoutId3293 extends Resource {
  async post(data) {
    if (data.read !== undefined) {
      const store = databases.flair.Memory.primaryStore;
      const rocks = store.isPrimaryRocksDatabase === true;
      const first = store.getEntry(data.read);
      const second = store.getEntry(data.read);
      const warmSame = first?.value != null && first.value === second?.value;
      const entry = store.getEntry(data.read, { uncachedRead: true });
      const row = entry?.value;
      if (row == null || typeof row !== "object") return { found: false, rocks, warmSame, distinct: false };
      const own = (name) => (Object.hasOwn(row, name) ? row[name] : undefined);
      return {
        found: true,
        rocks,
        warmSame,
        distinct: second?.value != null && row !== second.value,
        ownKeys: Object.getOwnPropertyNames(row),
        content: own("content"),
        agentId: own("agentId"),
      };
    }
    await databases.flair.Memory.patch(data.id, data.fields);
    return { seeded: data.id };
  }
}
`;

let harper: HarperInstance;
let appDir: string;
let homeDir: string;
let bootCycleAt: string | null = null;
let keyedBefore: Record<string, any> | null = null;
let decoyBefore: Record<string, any> | null = null;

const basic = () => "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");

/** Refuse to run against anything but this file's own scratch instance. */
function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: not this file's own Harper");
}

async function opsCall(op: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify(op),
  });
  const text = await res.text();
  expect(res.status, `${String(op.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** The stored row, read by primary key through the operations API. */
async function stored(id: string): Promise<Record<string, any> | null> {
  const rows = await opsCall({ operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"] });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

/** What the seed resource reports from a fresh primary-store read of one key. */
type RawRead = { found?: boolean; rocks?: unknown; warmSame?: unknown; distinct?: unknown; ownKeys?: unknown; content?: unknown; agentId?: unknown };

/**
 * Why a raw read lacks the seeded content and agentId, or has an own `id` or
 * `visibility` property, or null when it has both values and neither property.
 */
function rawRowWithoutIdProblem(read: RawRead | null | undefined, seeded: { content: string; agentId: string }): string | null {
  if (read?.found !== true || !Array.isArray(read.ownKeys)) return "the primary store returned no decoded row for the key";
  if (read.content !== seeded.content || read.agentId !== seeded.agentId) return "the decoded row does not have the seeded content and agentId";
  if (read.ownKeys.includes("id")) return "the decoded row has an own id property";
  if (read.ownKeys.includes("visibility")) return "the decoded row has an own visibility property";
  return null;
}

/** One request to the test-only resource; returns its JSON answer. */
async function seedResource(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${harper.httpURL}/SeedRowWithoutId3293`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text);
}

/** A fresh primary-store read of one key, through the test-only resource. */
const rawRead = (id: string): Promise<RawRead> => seedResource({ read: id });

async function migrationCycle(): Promise<{ cyclePhase?: string; lastCycleAt?: string | null }> {
  const res = await fetch(`${harper.httpURL}/HealthDetail`, { headers: { Authorization: basic() } });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text)?.migrations ?? {};
}

beforeAll(async () => {
  appDir = mkdtempSync(join(tmpdir(), "flair-3293-row-without-id-app-"));
  homeDir = mkdtempSync(join(tmpdir(), "flair-3293-row-without-id-home-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(appDir, name), { recursive: true });
  }
  if (!existsSync(join(appDir, "dist", "resources", "migrations", "visibility-backfill.js"))) {
    throw new Error("visibility-backfill-row-without-id-3293: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(appDir, SEED_MODULE_REL), SEED_MODULE_SRC);
  symlinkSync(resolve("node_modules"), join(appDir, "node_modules"), "dir");

  harper = await startHarper({ cwd: appDir, harperBinDir: process.cwd(), homeDir, serverEnv: { HARPER_STORAGE_ENGINE: "rocksdb" } });
  assertOwnInstance(harper);
  const deadline = Date.now() + 90_000;
  let cycle = await migrationCycle();
  while (cycle.cyclePhase !== "done" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    cycle = await migrationCycle();
  }
  expect(cycle.cyclePhase, "the boot migration cycle did not finish").toBe("done");
  bootCycleAt = cycle.lastCycleAt ?? null;
  // A stored attribute named `$id` sits beside the primary key; the decoy row
  // shares its value.
  const createdAt = new Date().toISOString();
  await opsCall({
    operation: "insert", database: "flair", table: "Memory",
    records: [
      { id: KEYED_ID, agentId: "agent-a-3293", content: "standard note keyed by its id", durability: "standard", archived: false, createdAt, "$id": DECOY_ID },
      { id: DECOY_ID, agentId: "agent-a-3293", content: "decoy note with a stored visibility", durability: "standard", visibility: "shared", archived: false, createdAt },
    ],
  });
  keyedBefore = await stored(KEYED_ID);
  decoyBefore = await stored(DECOY_ID);
}, HARPER_START_BUDGET_MS + 100_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  for (const dir of [appDir, homeDir]) {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}, HARPER_STOP_BUDGET_MS);

describe("flair#3293: the visibility backfill on a row stored with no id attribute", () => {
  test("the follow-up backfill stamps the row private and the run completes", async () => {
    // The seed goes through Harper's table write, so the row has its index
    // entries, audit entry and version. The body supplies the id as patch's
    // first argument; `fields` names no id.
    const seed = await seedResource({
      id: ROW_ID,
      fields: { ...SEEDED, durability: "standard", archived: false, createdAt: new Date().toISOString() },
    });
    expect(seed.seeded).toBe(ROW_ID);

    // The committed entry, read in a later request through the table's primary
    // store with `uncachedRead`: on a store pinned to RocksDB, two ordinary
    // reads return the same cached value object and the uncached read returns a
    // distinct one. It must carry the seeded `content` and `agentId`, and it
    // has no own `id` or `visibility` property before the backfill runs.
    const raw = await rawRead(ROW_ID);
    expect(raw.rocks, JSON.stringify(raw)).toBe(true);
    expect(raw.warmSame, "two ordinary reads did not return the same cached value object").toBe(true);
    expect(raw.distinct, "the uncached read returned the cached value object").toBe(true);
    expect(rawRowWithoutIdProblem(raw, SEEDED), JSON.stringify(raw)).toBeNull();

    expect((await migrationCycle()).lastCycleAt, "a migration cycle ran before the row was read back").toBe(bootCycleAt);

    const state = await awaitMigrationStateFile({
      statePath: join(harper.installDir, ".migrations", "state.json"),
      entry: "visibility-backfill",
      getLog: harper.getLog,
      timeoutMs: 100_000,
    });
    const entry = state["visibility-backfill"];
    expect(entry?.lastOutcome, JSON.stringify(entry)).toBe("success");
    expect(entry?.rowsRemaining).toBe(0);
    expect((await stored(ROW_ID))?.visibility).toBe("private");
  }, 120_000);
});

describe("flair#3293: the raw-row check refuses rows without the seeded content and agentId, or with an own id or visibility", () => {
  const seededRead = { found: true, ownKeys: ["agentId", "content", "durability", "archived", "createdAt"], ...SEEDED };

  test("it accepts the seeded content and agentId with no own id or visibility property", () => {
    expect(rawRowWithoutIdProblem(seededRead, SEEDED)).toBeNull();
  });

  test("it fails for a missing key, an unrelated row and an id-bearing row", () => {
    expect(rawRowWithoutIdProblem({ found: false }, SEEDED)).toBe("the primary store returned no decoded row for the key");
    expect(rawRowWithoutIdProblem(undefined, SEEDED)).toBe("the primary store returned no decoded row for the key");
    expect(rawRowWithoutIdProblem({ ...seededRead, content: "decoy note with a stored visibility" }, SEEDED)).toBe("the decoded row does not have the seeded content and agentId");
    expect(rawRowWithoutIdProblem({ ...seededRead, agentId: "agent-b-3293" }, SEEDED)).toBe("the decoded row does not have the seeded content and agentId");
    expect(rawRowWithoutIdProblem({ ...seededRead, ownKeys: ["id", ...seededRead.ownKeys] }, SEEDED)).toBe("the decoded row has an own id property");
  });

  test("it fails for a row with an own visibility property", () => {
    expect(rawRowWithoutIdProblem({ ...seededRead, ownKeys: [...seededRead.ownKeys, "visibility"] }, SEEDED)).toBe(
      "the decoded row has an own visibility property",
    );
  });

  test("through the real read: a key never written and a row inserted with its id both fail", async () => {
    expect(rawRowWithoutIdProblem(await rawRead("absent-3293"), SEEDED)).toBe("the primary store returned no decoded row for the key");
    const keyedRead = await rawRead(KEYED_ID);
    expect(rawRowWithoutIdProblem(keyedRead, SEEDED), JSON.stringify(keyedRead)).toBe("the decoded row does not have the seeded content and agentId");
    expect(
      rawRowWithoutIdProblem(keyedRead, { content: "standard note keyed by its id", agentId: "agent-a-3293" }),
      JSON.stringify(keyedRead),
    ).toBe("the decoded row has an own id property");
  });
});

describe("flair#3293: the visibility backfill on rows with a stored $id attribute", () => {
  test("the backfill stamps the row its primary key names, and the decoy row keeps its stored visibility and content", async () => {
    const keyed = await stored(KEYED_ID);
    expect(Object.hasOwn(keyed ?? {}, "$id"), JSON.stringify(keyed)).toBe(true);
    expect(keyed?.$id).toBe(DECOY_ID);
    expect(keyed?.id).toBe(KEYED_ID);
    expect(keyedBefore?.visibility).toBeUndefined();
    expect(keyedBefore?.durability).toBe("standard");
    expect(decoyBefore?.visibility).toBe("shared");

    const state = await awaitMigrationStateFile({
      statePath: join(harper.installDir, ".migrations", "state.json"),
      entry: "visibility-backfill",
      getLog: harper.getLog,
      timeoutMs: 100_000,
    });
    const entry = state["visibility-backfill"];
    expect(entry?.lastOutcome, JSON.stringify(entry)).toBe("success");
    expect(entry?.rowsRemaining).toBe(0);

    expect((await stored(KEYED_ID))?.visibility).toBe("private");
    const decoyAfter = await stored(DECOY_ID);
    expect(decoyAfter?.visibility).toBe("shared");
    expect(decoyAfter?.content).toBe(decoyBefore?.content);
  }, 120_000);
});
