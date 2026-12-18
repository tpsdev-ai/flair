/**
 * migrations-embedding-stamp-e2e.test.ts — the FIRST registered migration
 * (embedding-stamp, always active — no opt-in env needed) against real
 * Harper. Verifies it reuses Memory.put()'s own regen branch (a REAL
 * embedding gets computed, not a stub) for a stale-string row AND an
 * explicit-null row, and proves a genuinely important, empirically-derived
 * correctness fix.
 *
 * GROUND-TRUTH FINDING (from building this test against real Harper, not
 * assumed): Harper's index layer NEVER creates an entry for a truly-ABSENT
 * property — `getIndexedValues()` returns `undefined` for `value ===
 * undefined` unconditionally, distinct from an EXPLICIT `null` (which IS
 * indexed when `indexNulls` is on, the default for a new index). That makes
 * a genuinely-never-set attribute invisible to EVERY condition-based query
 * (`not_equal`, `equals: null`, an OR of both) — not a `not_equal`-specific
 * quirk. resources/migrations/embedding-stamp.ts's fix: its OWN writes
 * clear `embedding`/`embeddingModel` to explicit `null` (never
 * undefined/delete), so a failed regen still leaves a QUERYABLE row instead
 * of a permanently-invisible one, and its pending condition ORs
 * `not_equal <current>` with `equals: null` to catch both states. A row
 * whose embeddingModel was NEVER touched by anything at all (truly absent
 * since its very first write) remains a known, narrow gap outside this
 * migration's bounded-query reach — see that file's module doc.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { rm } from "node:fs/promises";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { getModelId } from "../../resources/embeddings-provider.ts";
import { computeContentHash } from "../../resources/memory-feed-lib.ts";

const EMBEDDING_STAMP_ID = "embedding-stamp";
const AGENT_ID = "__flair_embedding_stamp_e2e_test_agent__";
// getModelId() is a pure function of process.env (FLAIR_EMBEDDING_MODEL +
// the prefix gate) — the spawned Harper child inherits this SAME process.env
// (harper-lifecycle.ts's startHarper() spreads process.env as the child's
// base env), so calling it here in the test process yields the IDENTICAL
// value embedding-stamp.ts's getCurrentModelId() computes inside Harper.
const CURRENT_MODEL_ID = getModelId();

let harper: HarperInstance;
let installDir: string;
let authHeader: string;

async function opsCall(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: authHeader },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`ops call failed: HTTP ${res.status} — ${await res.text()}`);
  return res.json();
}

async function healthDetail(): Promise<any> {
  const res = await fetch(`${harper.httpURL}/HealthDetail`, { headers: { Authorization: authHeader } });
  if (!res.ok) return null;
  return res.json();
}

describe("zero-touch migrations — embedding-stamp end-to-end (real Harper, always-active migration)", () => {
  beforeAll(async () => {
    const first = await startHarper();
    installDir = first.installDir;
    authHeader = "Basic " + Buffer.from(`${first.admin.username}:${first.admin.password}`).toString("base64");
    harper = first;

    // Row A: an explicit STALE embeddingModel string (the common case — a
    // model upgrade left old rows behind).
    // Row B: EXPLICIT null (a prior regen attempt failed, or a write raced
    // the embeddings engine's boot probe) — the queryable state
    // embedding-stamp's own writes now guarantee, per the module doc above.
    // Row C (flair#807 regression): ALREADY carries the current model stamp
    // — the exact shape a false positive would wrongly re-touch. Inserted
    // via the ops-API `insert` operation (a fresh write, so its secondary
    // index entry is genuinely in sync — this is the "3/3 success on a
    // healthy store" reference case, not a reproduction of the actual
    // stale-index bug, which requires a cross-version index desync this
    // black-box test can't inject). Proves the fixed `not_equals`-based
    // query has no false positives on real Harper for the common case.
    await opsCall({
      operation: "insert",
      database: "flair",
      table: "Memory",
      records: [
        {
          id: "stamp-stale-model",
          agentId: AGENT_ID,
          content: "embedding-stamp-e2e-marker-alpha",
          embedding: [0.9, 0.9, 0.9],
          embeddingModel: "some-ancient-model-v0",
          createdAt: new Date().toISOString(),
        },
        {
          id: "stamp-explicit-null",
          agentId: AGENT_ID,
          content: "embedding-stamp-e2e-marker-beta",
          embedding: null,
          embeddingModel: null,
          createdAt: new Date().toISOString(),
        },
        {
          id: "stamp-already-current",
          agentId: AGENT_ID,
          content: "embedding-stamp-e2e-marker-gamma",
          embedding: [0.42, 0.42, 0.42],
          embeddingModel: CURRENT_MODEL_ID,
          createdAt: new Date().toISOString(),
        },
        {
          // Row D (flair#2465): a CURRENT stamp but an `embeddedContentHash` that
          // no longer matches the row's text — the shape a text edit leaves behind.
          // The migration's live per-row scan (a query cannot compute the current
          // text's hash) must re-queue it even though the model stamp looks current.
          id: "stamp-hash-mismatch",
          agentId: AGENT_ID,
          content: "embedding-stamp-e2e-marker-delta",
          embedding: [0.13, 0.13, 0.13],
          embeddingModel: CURRENT_MODEL_ID,
          embeddedContentHash: "a-hash-for-different-text",
          createdAt: new Date().toISOString(),
        },
        {
          // Row E (flair#3435): a current plain row whose literal dotted sibling
          // (Row F) is stale. The migration must refresh the literal row by exact
          // key and leave this row's content, vector and model untouched.
          id: "stamp-attr",
          agentId: AGENT_ID,
          content: "embedding-stamp-e2e-marker-epsilon",
          embedding: [0.5, 0.5, 0.5],
          embeddingModel: CURRENT_MODEL_ID,
          embeddedContentHash: computeContentHash(AGENT_ID, "embedding-stamp-e2e-marker-epsilon"),
          createdAt: new Date().toISOString(),
        },
        {
          id: "stamp-attr.meta",
          agentId: AGENT_ID,
          content: "embedding-stamp-e2e-marker-zeta",
          embedding: [0.9, 0.9, 0.9],
          embeddingModel: "some-ancient-model-v0",
          createdAt: new Date().toISOString(),
        },
      ],
    });

    // Boot-keyed — restart so a fresh boot's cycle discovers these seeded rows.
    await stopHarper(first, { keepInstallDir: true });
    harper = await startHarper({ installDir });
  }, 180_000);

  afterAll(async () => {
    if (harper) await stopHarper(harper).catch(() => {});
    await rm(installDir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }, HARPER_STOP_BUDGET_MS);

  test("both the stale-model row and the explicit-null row get re-embedded via Memory.put()'s own regen path", async () => {
    const deadline = Date.now() + 90_000;
    let mig: any = null;
    while (Date.now() < deadline) {
      const detail = await healthDetail();
      mig = detail?.migrations?.migrations?.find((m: any) => m.id === EMBEDDING_STAMP_ID);
      if (mig?.state === "completed") break;
      if (mig?.state === "halted" || mig?.state === "failed") {
        throw new Error(`embedding-stamp ${mig.state}: ${mig.reason}`);
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    expect(mig?.state).toBe("completed");
    expect(mig?.rowsRemaining).toBe(0);

    for (const id of ["stamp-stale-model", "stamp-explicit-null"]) {
      const row = await opsCall({
        operation: "search_by_value",
        database: "flair",
        table: "Memory",
        search_attribute: "id",
        search_value: id,
        get_attributes: ["*"],
      });
      const record = Array.isArray(row) ? row[0] : row;
      // A REAL embedding was computed — not the stub the two synthetic-test
      // files use (those explicitly avoid this to stay fast; this test
      // exists specifically to prove the real regen path works).
      expect(Array.isArray(record.embedding)).toBe(true);
      expect(record.embedding.length).toBeGreaterThan(0);
      expect(typeof record.embeddingModel).toBe("string");
      expect(record.embeddingModel).not.toBe("some-ancient-model-v0");
      // Content untouched — proves the migration is genuinely derived-only.
      expect(record.content).toContain("embedding-stamp-e2e-marker");
    }
  }, 120_000);

  test("flair#807: a row that ALREADY carries the current model stamp is never re-touched (no false positive on real Harper)", async () => {
    // Reuses the SAME completed cycle the test above waits for — this just
    // asserts on the row that was never supposed to be pending in the first
    // place. A false positive on this row would have re-run it through
    // Memory.put()'s regen branch, producing a NEW (different) embedding
    // vector — the byte-for-byte-unchanged assertion below is exactly what
    // would fail if staleCondition()'s not-current leg falsely matched it.
    const deadline = Date.now() + 90_000;
    let mig: any = null;
    while (Date.now() < deadline) {
      const detail = await healthDetail();
      mig = detail?.migrations?.migrations?.find((m: any) => m.id === EMBEDDING_STAMP_ID);
      if (mig?.state === "completed" || mig?.state === "halted" || mig?.state === "failed") break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(mig?.state).toBe("completed");

    const row = await opsCall({
      operation: "search_by_value",
      database: "flair",
      table: "Memory",
      search_attribute: "id",
      search_value: "stamp-already-current",
      get_attributes: ["*"],
    });
    const record = Array.isArray(row) ? row[0] : row;
    expect(record.embeddingModel).toBe(CURRENT_MODEL_ID);
    expect(record.embedding).toEqual([0.42, 0.42, 0.42]); // byte-identical — never regenerated
    expect(record.content).toBe("embedding-stamp-e2e-marker-gamma");
  }, 120_000);

  test("flair#2465: a row whose embeddedContentHash no longer matches its text is re-queued and re-embedded, and the binding is refreshed", async () => {
    // Reuses the SAME completed cycle the tests above wait for.
    const record = await opsCall({
      operation: "search_by_value",
      database: "flair",
      table: "Memory",
      search_attribute: "id",
      search_value: "stamp-hash-mismatch",
      get_attributes: ["*"],
    });
    const row = Array.isArray(record) ? record[0] : record;
    expect(Array.isArray(row.embedding)).toBe(true);
    expect(row.embedding).not.toEqual([0.13, 0.13, 0.13]); // a real re-embed landed
    expect(row.content).toBe("embedding-stamp-e2e-marker-delta");
    // The refreshed write records the hash of the row's current text.
    expect(row.embeddedContentHash).toBe(computeContentHash(AGENT_ID, "embedding-stamp-e2e-marker-delta"));
  }, 120_000);

  test("flair#3435: a stale literal dotted id is refreshed and its base keeps its content, vector and model", async () => {
    const read = async (id: string) => {
      const record = await opsCall({
        operation: "search_by_value",
        database: "flair",
        table: "Memory",
        search_attribute: "id",
        search_value: id,
        get_attributes: ["*"],
      });
      return Array.isArray(record) ? record[0] : record;
    };
    const literal = await read("stamp-attr.meta");
    expect(Array.isArray(literal.embedding)).toBe(true);
    expect(literal.embedding).not.toEqual([0.9, 0.9, 0.9]);
    expect(literal.embeddingModel).toBe(CURRENT_MODEL_ID);
    expect(literal.content).toBe("embedding-stamp-e2e-marker-zeta");

    const base = await read("stamp-attr");
    expect(base.embedding).toEqual([0.5, 0.5, 0.5]);
    expect(base.embeddingModel).toBe(CURRENT_MODEL_ID);
    expect(base.content).toBe("embedding-stamp-e2e-marker-epsilon");
  }, 120_000);
});
