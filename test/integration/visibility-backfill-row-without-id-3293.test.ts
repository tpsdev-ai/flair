// flair#3293 — real Harper: the visibility backfill stamps a Memory row whose
// stored value has no own `id`, and its run completes.
//
// The test rewrites a committed row without its own id and checks that the
// backfill still stamps it. A private copy of the built component carries a
// test-only resource. The test seeds the row through the table's own patch
// (`databases.flair.Memory.patch(id, fields)`), so Harper writes the row's
// index entries, audit entry and version. In a later request, the resource
// writes back, at the same key, the decoded record without its own `id`
// property, keeping the entry's version and metadata. A fresh primary-store
// read then has to return a row with the seeded `content` and `agentId` and no
// own `id` property. The visibility backfill also stamps the row, so the test checks that no migration cycle has run
// since the boot cycle (HealthDetail lastCycleAt), then waits for the
// follow-up cycle 30 s after the boot cycle.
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

// Test-only resource, three requests:
// - seed: writes a Memory row through the table's own patch; its `fields` name
//   no id.
// - rewrite: writes back the decoded record of a committed entry without its
//   own `id` property. It keeps the entry's stored header bytes
//   (version and metadata) and re-encodes only the record body with the
//   store's own encoder. Before writing, it checks that re-encoding the decoded
//   record reproduces the stored body, so the kept header is the bytes before
//   that body. It writes with the primary store's `putSync`, in the binary form
//   Harper's `asBinary()` builds, which stores the bytes as given; that single
//   primary-store write does not go through the table's index or audit-log
//   updates. The test checks the audit log; it does not read index entries. It
//   reports the entry's fields, other than its value and size, before and
//   after.
// - read: reports the decoded row of a fresh primary-store read (`uncachedRead`
//   skips the table's record cache): whether the store returned a row, the
//   row's own property names, and its content, agentId and visibility when
//   they are own properties.
// The assertions compare the rewritten row's own property names, content and
// agentId; they do not compare the values of its other fields.
const SEED_MODULE_SRC = `import { Resource, databases } from "harper";
const entryFields = (entry) => {
  const fields = {};
  for (const name of Object.keys(entry ?? {})) {
    if (name === "value" || name === "size") continue;
    const value = entry[name];
    fields[name] = typeof value === "bigint" ? String(value) : value;
  }
  return fields;
};
export class SeedRowWithoutId3293 extends Resource {
  async post(data) {
    const store = databases.flair.Memory.primaryStore;
    if (data.read !== undefined) {
      const entry = store.getEntry(data.read, { uncachedRead: true });
      const row = entry?.value;
      if (row == null || typeof row !== "object") return { found: false };
      const own = (name) => (Object.hasOwn(row, name) ? row[name] : undefined);
      return { found: true, ownKeys: Object.getOwnPropertyNames(row), content: own("content"), agentId: own("agentId"), visibility: own("visibility") };
    }
    if (data.rewrite !== undefined) {
      const id = data.rewrite;
      const before = store.getEntry(id, { uncachedRead: true });
      if (before?.value == null) return { rewritten: false, reason: "no committed entry at the key" };
      const storedBytes = Buffer.from(store.getBinarySync(id));
      const record = {};
      for (const name of Object.keys(before.value)) record[name] = before.value[name];
      const storedBody = Buffer.from(store.encoder.encode(record));
      const headerLength = storedBytes.length - storedBody.length;
      if (headerLength < 0 || !storedBytes.subarray(headerLength).equals(storedBody)) {
        return { rewritten: false, reason: "re-encoding the decoded record did not reproduce the stored body" };
      }
      const { id: _ownId, ...withoutId } = record;
      const header = Buffer.from(storedBytes.subarray(0, headerLength));
      const rewrittenBytes = Buffer.concat([header, Buffer.from(store.encoder.encode(withoutId))]);
      // The binary form Harper's own asBinary() builds: the bytes are written as given.
      store.putSync(id, { "\\x10binary-data\\x02": rewrittenBytes });
      const after = store.getEntry(id, { uncachedRead: true });
      const afterBytes = Buffer.from(store.getBinarySync(id));
      return {
        rewritten: true,
        headerLength,
        bytesAsWritten: afterBytes.equals(rewrittenBytes),
        headerKept: afterBytes.subarray(0, headerLength).equals(header),
        entryBefore: entryFields(before),
        entryAfter: entryFields(after),
        keysBefore: Object.keys(before.value),
        keysAfter: after?.value == null ? null : Object.keys(after.value),
      };
    }
    await databases.flair.Memory.patch(data.id, data.fields);
    return { seeded: data.id };
  }
}
`;

/** What the seed resource reports from a fresh primary-store read of one key. */
type RawRead = { found?: boolean; ownKeys?: unknown; content?: unknown; agentId?: unknown; visibility?: unknown };

/**
 * Why a raw read lacks the seeded content and agentId or has an own `id`, or null
 * when it has both values and no own `id`. Other fields are not compared.
 * A read that found no decoded row, a row with other content or agentId, and a
 * row with an own `id` property each return a reason.
 */
function rawRowWithoutIdProblem(read: RawRead | null | undefined, seeded: { content: string; agentId: string }): string | null {
  if (read?.found !== true || !Array.isArray(read.ownKeys)) return "the primary store returned no decoded row for the key";
  if (read.content !== seeded.content || read.agentId !== seeded.agentId) return "the decoded row does not have the seeded content and agentId";
  if (read.ownKeys.includes("id")) return "the decoded row has an own id property";
  return null;
}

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
    // The seed goes through Harper's table write, so the row has its index
    // entries, audit entry and version. The body supplies the id as patch's
    // first argument; `fields` names no id.
    const seed = await seedResource({
      id: ROW_ID,
      fields: { ...SEEDED, durability: "standard", archived: false, createdAt: new Date().toISOString() },
    });
    expect(seed.seeded).toBe(ROW_ID);

    // In a later request, after the seed has committed, the resource rewrites
    // the stored value without its own `id`. The entry's other fields (version
    // and metadata) and the key's audit-log entries read back unchanged.
    const readAudit = () =>
      opsCall({ operation: "read_audit_log", database: "flair", table: "Memory", search_type: "hash_value", search_values: [ROW_ID] });
    const auditBefore = await readAudit();
    expect(auditBefore?.[ROW_ID]?.length, JSON.stringify(auditBefore)).toBeGreaterThan(0);
    const rewrite = await seedResource({ rewrite: ROW_ID });
    expect(rewrite.rewritten, JSON.stringify(rewrite)).toBe(true);
    expect(rewrite.bytesAsWritten, JSON.stringify(rewrite)).toBe(true);
    expect(rewrite.headerKept, JSON.stringify(rewrite)).toBe(true);
    expect(rewrite.entryAfter, JSON.stringify(rewrite)).toEqual(rewrite.entryBefore);
    expect(typeof rewrite.entryBefore.version, JSON.stringify(rewrite)).toBe("number");
    expect(rewrite.keysAfter, JSON.stringify(rewrite)).toEqual(rewrite.keysBefore.filter((name: string) => name !== "id"));
    expect(await readAudit()).toEqual(auditBefore);

    // The committed entry, read in a later request through the table's primary
    // store: it must carry the seeded `content` and `agentId`, and it has no own
    // `id` or `visibility` property before the backfill runs.
    const raw = await rawRead(ROW_ID);
    expect(rawRowWithoutIdProblem(raw, SEEDED), JSON.stringify(raw)).toBeNull();
    expect(raw.visibility, JSON.stringify(raw)).toBeUndefined();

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

describe("flair#3293: the raw-row check refuses rows without the seeded content and agentId, or with an own id", () => {
  const seededRead = { found: true, ownKeys: ["agentId", "content", "durability", "archived", "createdAt"], ...SEEDED };

  test("it accepts the seeded content and agentId with no own id property", () => {
    expect(rawRowWithoutIdProblem(seededRead, SEEDED)).toBeNull();
  });

  test("it fails for a missing key, an unrelated row and an id-bearing row", () => {
    expect(rawRowWithoutIdProblem({ found: false }, SEEDED)).toBe("the primary store returned no decoded row for the key");
    expect(rawRowWithoutIdProblem(undefined, SEEDED)).toBe("the primary store returned no decoded row for the key");
    expect(rawRowWithoutIdProblem({ ...seededRead, content: "decoy note with a stored visibility" }, SEEDED)).toBe("the decoded row does not have the seeded content and agentId");
    expect(rawRowWithoutIdProblem({ ...seededRead, agentId: "agent-b-3293" }, SEEDED)).toBe("the decoded row does not have the seeded content and agentId");
    expect(rawRowWithoutIdProblem({ ...seededRead, ownKeys: ["id", ...seededRead.ownKeys] }, SEEDED)).toBe("the decoded row has an own id property");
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
