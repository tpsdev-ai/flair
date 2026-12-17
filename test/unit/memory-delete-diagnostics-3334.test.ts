// flair#3334 — Memory DELETE runs the current attempt's dropped-removal
// compensation and any `delete_compensation_failed` refusal before the
// diagnostic store read, and bounds each attempt's wait on
// primaryStore.getEntry (the final 409 `delete_not_applied` still waits for
// the last attempt's diagnostic log).
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DELETE_DIAGNOSTIC_READ_TIMEOUT_MS,
  logDroppedRemoval,
} from "../../resources/memory-delete-diagnostics.js";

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

  test("bounds the wait on a stalled async primaryStore.getEntry and reports uncached=unreadable", async () => {
    const warnings: string[] = [];
    let rejectLate: ((err: Error) => void) | undefined;

    const started = Date.now();
    await logDroppedRemoval("mem-timeout-3334", 1, 12345, {
      primaryStore: {
        // Behave like Harper's PrimaryRocksDatabase.getEntry: return synchronously
        // (getSync) unless async: true is passed, and return a pending promise when it is.
        getEntry: (_id, opts) => {
          if (!opts?.async) return { version: 99 };
          return new Promise((_resolve, reject) => { rejectLate = reject; });
        },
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

  test("uses the 1000ms default timeout when read settles or stalls, and clears the timer on settle", async () => {
    expect(DELETE_DIAGNOSTIC_READ_TIMEOUT_MS).toBe(1_000);
    const scheduled: Array<{ delay: number | undefined; handle: ReturnType<typeof setTimeout> }> = [];
    const cleared: Array<ReturnType<typeof setTimeout>> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, delay?: number, ...args: any[]) => {
      const handle = origSetTimeout(fn, delay, ...args);
      scheduled.push({ delay, handle });
      return handle;
    }) as typeof setTimeout);
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) cleared.push(handle);
      return origClearTimeout(handle);
    }) as typeof clearTimeout);

    try {
      // 1. Settling in time with default timeout clears its 1000ms timer.
      const settleWarnings: string[] = [];
      let settleStarted = false;
      await logDroppedRemoval("mem-default-settle-3334", 1, 100, {
        primaryStore: {
          getEntry: (_id, opts) => {
            settleStarted = true;
            expect(opts).toEqual({ uncachedRead: true, async: true });
            return Promise.resolve({ version: 7 });
          },
        },
        logger: { warn: (msg: string) => settleWarnings.push(msg) },
      });
      expect(settleStarted).toBe(true);
      expect(scheduled.some((s) => s.delay === 1_000)).toBe(true);
      const settleTimer = scheduled.find((s) => s.delay === 1_000)!.handle;
      expect(cleared).toContain(settleTimer);
      expect(settleWarnings[0]).toContain("storedVersion=7");
      expect(settleWarnings[0]).toContain("uncached=present");

      // 2. Stalled read with no override waits for the default 1000ms timeout.
      scheduled.length = 0;
      const stallWarnings: string[] = [];
      let stallStarted = false;
      await logDroppedRemoval("mem-default-stall-3334", 1, 200, {
        primaryStore: {
          getEntry: (_id, opts) => {
            stallStarted = true;
            if (!opts?.async) return { version: 99 };
            return new Promise(() => {});
          },
        },
        logger: { warn: (msg: string) => stallWarnings.push(msg) },
      });
      expect(stallStarted).toBe(true);
      expect(scheduled.some((s) => s.delay === 1_000)).toBe(true);
      expect(stallWarnings).toHaveLength(1);
      expect(stallWarnings[0]).toContain("storedVersion=unknown");
      expect(stallWarnings[0]).toContain("uncached=unreadable");
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});
