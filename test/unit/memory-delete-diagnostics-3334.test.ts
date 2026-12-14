// flair#3334 — Memory DELETE runs dropped-removal compensation before
// diagnostic store reads, and bounds the diagnostic read so a stalled
// primaryStore.getEntry never blocks cleanup or refusal.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logDroppedRemoval } from "../../resources/memory-delete-diagnostics.js";

const MEMORY_TS = join(import.meta.dir, "..", "..", "resources", "Memory.ts");

describe("flair#3334 — Memory DELETE diagnostic ordering and read budget", () => {
  test("runs compensateDroppedRemoval before logDroppedRemoval in Memory.ts", () => {
    const src = readFileSync(MEMORY_TS, "utf8");
    const marker = "if (!after) {";
    const idx = src.indexOf(marker);
    expect(idx).toBeGreaterThan(-1);
    const block = src.slice(idx, src.indexOf("if (attempt < DELETE_APPLY_ATTEMPTS)", idx));
    const compAt = block.indexOf("await compensateDroppedRemoval(");
    const diagAt = block.indexOf("await logDroppedRemoval(");
    const returnAt = block.indexOf("if (compensation) return compensation;");
    expect(compAt).toBeGreaterThan(-1);
    expect(diagAt).toBeGreaterThan(-1);
    expect(returnAt).toBeGreaterThan(-1);
    expect(compAt).toBeLessThan(returnAt);
    expect(returnAt).toBeLessThan(diagAt);
  });

  test("bounds stalled primaryStore.getEntry and reports uncached=unreadable", async () => {
    const warnings: string[] = [];
    let rejectLate: ((err: Error) => void) | undefined;

    const started = Date.now();
    await logDroppedRemoval("mem-timeout-3334", 1, 12345, {
      primaryStore: {
        getEntry: () => new Promise((_resolve, reject) => { rejectLate = reject; }),
      },
      logger: { warn: (msg: string) => warnings.push(msg) },
      readTimeoutMs: 25,
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(500);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("id=mem-timeout-3334");
    expect(warnings[0]).toContain("txnTime=12345");
    expect(warnings[0]).toContain("storedVersion=unknown");
    expect(warnings[0]).toContain("uncached=unreadable");

    // Late rejection after timeout must not cause an unhandled rejection.
    rejectLate?.(new Error("late store failure"));
    await new Promise((r) => setTimeout(r, 10));
  });

  test("reports storedVersion and uncached=present when primaryStore.getEntry resolves in time", async () => {
    const warnings: string[] = [];

    await logDroppedRemoval("mem-present-3334", 2, 99999, {
      primaryStore: {
        getEntry: async () => ({ version: 42 }),
      },
      logger: { warn: (msg: string) => warnings.push(msg) },
      readTimeoutMs: 200,
    });

    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("id=mem-present-3334");
    expect(warnings[0]).toContain("attempt=2/");
    expect(warnings[0]).toContain("txnTime=99999");
    expect(warnings[0]).toContain("storedVersion=42");
    expect(warnings[0]).toContain("uncached=present");
  });
});
