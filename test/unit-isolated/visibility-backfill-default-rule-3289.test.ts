/**
 * visibility-backfill-default-rule-3289.test.ts —
 * when resources/migrations/visibility-backfill.ts's run() plans a backfill
 * for an eligible row with absent visibility, it calls
 * resources/memory-visibility.ts's defaultVisibilityForDurability. Its own
 * process so the module mock below stays local to this file.
 */
import { describe, it, expect, mock } from "bun:test";

// Import the real module first so its other exports stay the real ones; only
// the named function is replaced, with a value the real rule does not give for
// "standard" ("shared" here, "private" from the real rule).
const realVisibility = await import("../../resources/memory-visibility.ts");
const realDefaultVisibilityForDurability = realVisibility.defaultVisibilityForDurability;
mock.module("../../resources/memory-visibility.ts", () => ({
  ...realVisibility,
  defaultVisibilityForDurability: (durability: unknown): "private" | "shared" =>
    durability === "standard" ? "shared" : "private",
}));

// visibility-backfill.ts imports `{ databases } from "harper"` for its default
// Memory table and lock-store accessors; this file uses neither: each
// migration below is given its own fake table and lock store.
mock.module("harper", () => ({
  server: { http: () => {}, getUser: async () => null },
  databases: {},
  Resource: class {},
}));

const { createVisibilityBackfillMigration } = await import(
  "../../resources/migrations/visibility-backfill.ts"
);
const { makeFakeWriteBack } = await import("../helpers/fake-write-back.ts");

type Row = Record<string, unknown> & { id: string };

function matchesCondition(row: Row, cond: any): boolean {
  const value = row[cond.attribute];
  switch (cond.comparator) {
    case "not_equals":
    case "not_equal":
      return value !== cond.value;
    case "equals":
      return value === cond.value;
    default:
      return true;
  }
}

function makeFakeMemoryTable(seed: Row[]) {
  const store = new Map<string, Row>(seed.map((r) => [r.id, { ...r }]));
  return {
    store,
    table: {
      async get(id: string) {
        return store.has(id) ? { ...store.get(id)! } : null;
      },
      async put(content: Row) {
        store.set(content.id, { ...content });
        return content;
      },
      async update(id: string, patch: Record<string, unknown>) {
        const current = store.get(id);
        if (!current) throw new Error(`fake table: no row ${id}`);
        store.set(id, { ...current, ...patch });
        return store.get(id);
      },
      search(query: any): AsyncIterable<Row> {
        const conditions = Array.isArray(query?.conditions) ? query.conditions : [];
        const limit = typeof query?.limit === "number" ? query.limit : Infinity;
        const rows = Array.from(store.values())
          .filter((r) => conditions.every((c: any) => matchesCondition(r, c)))
          .slice(0, limit);
        // Real Harper's select (`*`, then `$id`) also returns the row's key
        // as `$id`; run() addresses each row by it.
        async function* gen() {
          for (const r of rows) yield { ...r, $id: r.id };
        }
        return gen();
      },
    },
  };
}

describe("visibility-backfill run() derives through memory-visibility.ts", () => {
  it("stores the value defaultVisibilityForDurability returns for a standard row", async () => {
    expect(realDefaultVisibilityForDurability("standard")).toBe("private");

    const { table, store } = makeFakeMemoryTable([
      { id: "m1", content: "a", durability: "standard" },
    ]);
    const lockStore = { tryLock: () => true, unlock: () => {} };
    const m = createVisibilityBackfillMigration(() => table, makeFakeWriteBack(), () => lockStore);

    const result = await m.run(50);

    expect(result.processed).toBe(1);
    expect(store.get("m1")!.visibility).toBe("shared");
  });
});
