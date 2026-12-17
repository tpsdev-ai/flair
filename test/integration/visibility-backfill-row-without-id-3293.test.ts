// flair#3293 — real Harper: the visibility backfill stamps a Memory row that
// is stored with no `id` attribute, and its run completes.
//
// Memory.patch() stores the row's id when it creates a row, so this file seeds
// the row through the table's own patch: a private copy of the built component
// carries a test-only resource that calls `databases.flair.Memory.patch(id,
// fields)` with a body that names no id. The resource returns whether the raw
// stored entry carries an id (read through the primary store): on Harper 5.4.5
// a resource read synthesizes the primary key, the stored entry does not have it. The visibility backfill also
// stamps the row, so the test checks that no migration cycle has run since the
// boot cycle (HealthDetail lastCycleAt), then waits for the follow-up cycle
// 30 s after the boot cycle.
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

// Test-only: writes a Memory row through the table's own patch. The body names
// no id, so the stored row has no id attribute.
const SEED_MODULE_SRC = `import { Resource, databases } from "harper";
export class SeedRowWithoutId3293 extends Resource {
  async post(data) {
    await databases.flair.Memory.patch(data.id, data.fields);
    const entry = databases.flair.Memory.primaryStore.getEntry(data.id);
    const value = entry?.value ?? entry;
    return { seeded: data.id, rawHasId: value != null && Object.hasOwn(value, "id") };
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

  harper = await startHarper({ cwd: appDir, harperBinDir: process.cwd(), homeDir });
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
    const res = await fetch(`${harper.httpURL}/SeedRowWithoutId3293`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: basic() },
      body: JSON.stringify({
        id: ROW_ID,
        fields: { agentId: "agent-a-3293", content: "standard note stored with no id attribute", durability: "standard", archived: false, createdAt: new Date().toISOString() },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const seedResult = await res.json();
    // The raw stored entry, read through the table's primary store: the seed
    // body named no id. Harper 5.4.5 synthesizes the id when it reads the row
    // back through the resource (below), so the resource read cannot show it.
    expect(seedResult.rawHasId, JSON.stringify(seedResult)).toBe(false);

    const seeded = await stored(ROW_ID);
    expect(seeded?.content).toBe("standard note stored with no id attribute");
    expect(seeded?.id).toBe(ROW_ID);
    expect(seeded?.visibility).toBeUndefined();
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
