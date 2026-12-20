/**
 * agent-write-lock-3489.test.ts — flair#3489 slice 1: the shared Agent write
 * lock helper, against a fake lock store.
 *
 * Covers exclusion, the busy/unavailable refusals, re-entrancy, release on a
 * thrown callback, the refusal bodies, administrator pre-emption, the hold-limit
 * signal, the outcome fence, and a negative control that proves the exclusion
 * oracle can fail (a store whose tryLock always succeeds admits the second
 * writer during the hold).
 */
import { afterEach, describe, expect, it, spyOn, test } from "bun:test";
import {
  type AgentLockOutcome,
  AGENT_LOCK_ATTEMPTS,
  AGENT_LOCK_HOLD_LIMIT_MS,
  AGENT_LOCK_WAIT_MS,
  agentLockKey,
  agentLockRefusal,
  agentWriteOutcomeUnknown,
  markAgentWriteOutcomeUnknown,
  resetAgentWriteOutcomeUnknownForTest,
  withAgentWriteLock,
} from "../../resources/agent-write-lock.js";

class FakeStore {
  readonly held = new Set<string>();
  /** Every tryLock call, in order. */
  probes = 0;
  tryLock(key: unknown[]): boolean {
    this.probes++;
    const k = JSON.stringify(key);
    if (this.held.has(k)) return false;
    this.held.add(k);
    return true;
  }
  unlock(key: unknown[]): void {
    this.held.delete(JSON.stringify(key));
  }
  holdForTest(key: unknown[]): void {
    this.held.add(JSON.stringify(key));
  }
  releaseForTest(key: unknown[]): void {
    this.held.delete(JSON.stringify(key));
  }
}

/** A store that never refuses: the negative control. */
class AlwaysFreeStore extends FakeStore {
  override tryLock(): boolean {
    return true;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ID = "agent-a";

afterEach(() => {
  resetAgentWriteOutcomeUnknownForTest(ID);
});

test("agentLockKey is registration's exact key", () => {
  expect(agentLockKey("a")).toEqual(["flair-agent-key-register", "a"]);
});

test("the budget is Memory's and the hold limit is under the waiters' spacing", () => {
  expect(AGENT_LOCK_ATTEMPTS).toBe(200);
  expect(AGENT_LOCK_WAIT_MS).toBe(10);
  expect(AGENT_LOCK_HOLD_LIMIT_MS).toBe(1500);
  // 200 attempts have 199 waits between them: 1,990 ms of scheduled spacing.
  expect((AGENT_LOCK_ATTEMPTS - 1) * AGENT_LOCK_WAIT_MS).toBe(1990);
  expect(AGENT_LOCK_HOLD_LIMIT_MS).toBeLessThan((AGENT_LOCK_ATTEMPTS - 1) * AGENT_LOCK_WAIT_MS);
});

describe("exclusion", () => {
  it("admits a same-id writer only after the first settles", async () => {
    const store = new FakeStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let firstRunning = false;
    const first = withAgentWriteLock(store, ID, async () => {
      firstRunning = true;
      await gate;
      return "first";
    });
    while (!firstRunning) await sleep(1);
    const second = await withAgentWriteLock(store, ID, async () => "second", { attempts: 3, waitMs: 5 });
    expect(second).toEqual({ kind: "busy" });
    release();
    expect(await first).toEqual({ kind: "done", value: "first" });
    const after = await withAgentWriteLock(store, ID, async () => "after", { attempts: 3, waitMs: 5 });
    expect(after).toEqual({ kind: "done", value: "after" });
  });

  it("runs a different id while one id is held", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    const other = await withAgentWriteLock(store, "agent-b", async () => "other", { attempts: 1 });
    expect(other).toEqual({ kind: "done", value: "other" });
    expect(store.held.has(JSON.stringify(agentLockKey(ID)))).toBe(true);
  });
});

describe("refusals", () => {
  it("answers busy after the injected budget with the callback never run", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    let ran = false;
    const outcome = await withAgentWriteLock(store, ID, async () => {
      ran = true;
      return "x";
    }, { attempts: 3, waitMs: 1 });
    expect(outcome).toEqual({ kind: "busy" });
    expect(ran).toBe(false);
  });

  it("answers unavailable on a store with no lock, callback never run", async () => {
    let ran = false;
    expect(await withAgentWriteLock({}, ID, async () => {
      ran = true;
      return "x";
    })).toEqual({ kind: "unavailable" });
    expect(await withAgentWriteLock(null, ID, async () => "x")).toEqual({ kind: "unavailable" });
    expect(ran).toBe(false);
  });

  it("throws when the same id is acquired again in the call chain", async () => {
    const store = new FakeStore();
    const outer = withAgentWriteLock(store, ID, async () => {
      await withAgentWriteLock(store, ID, async () => "inner");
      return "outer";
    });
    await expect(outer).rejects.toThrow("re-entered");
  });

  it("releases the key when the callback throws", async () => {
    const store = new FakeStore();
    const failed = withAgentWriteLock(store, ID, async () => {
      throw new Error("boom");
    });
    await expect(failed).rejects.toThrow("boom");
    const again = await withAgentWriteLock(store, ID, async () => "again", { attempts: 1 });
    expect(again).toEqual({ kind: "done", value: "again" });
  });

  it("maps outcomes to the exact refusal bodies", async () => {
    const bodies: Record<string, string> = {};
    for (const outcome of [{ kind: "busy" }, { kind: "unavailable" }, { kind: "outcome_unknown" }] as const) {
      const response = agentLockRefusal(outcome);
      expect(response).not.toBeNull();
      expect(response!.status).toBe(503);
      const json: Record<string, string> = await response!.json();
      expect(Object.keys(json)).toEqual(["error"]);
      bodies[outcome.kind] = json.error;
    }
    expect(bodies).toEqual({
      busy: "agent_busy",
      unavailable: "agent_lock_unavailable",
      outcome_unknown: "write_outcome_unknown",
    });
    expect(agentLockRefusal({ kind: "done", value: 1 })).toBeNull();
  });
});

/** Settle a promise into a value or the rejection's message, for assertions. */
function settled<T>(p: Promise<T>): Promise<{ ok: T } | { err: string }> {
  return p.then((ok) => ({ ok }), (e: unknown) => ({ err: e instanceof Error ? e.message : String(e) }));
}

describe("re-entrancy ownership", () => {
  it("the signal's abort listener is an owner: its nested same-id acquisition rejects without probing", async () => {
    const store = new FakeStore();
    let probesAtAbort = -1;
    const outcome = await withAgentWriteLock(store, ID, async (signal) => {
      return await new Promise<{ ok: unknown } | { err: string }>((resolve) => {
        signal.addEventListener("abort", () => {
          probesAtAbort = store.probes;
          resolve(settled(withAgentWriteLock(store, ID, async () => "nested", { attempts: 3, waitMs: 1 })));
        }, { once: true });
      });
    });
    expect(outcome.kind).toBe("done");
    const nested = (outcome as { value: { ok: unknown } | { err: string } }).value;
    expect(nested).toEqual({ err: "agent write lock re-entered for id agent-a" });
    expect(probesAtAbort).toBe(1);
    expect(store.probes).toBe(1);
  }, 10_000);

  it("a descendant that outlives the hold is not an owner after release", async () => {
    const store = new FakeStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let descendant!: Promise<{ ok: AgentLockOutcome<string> } | { err: string }>;
    const first = await withAgentWriteLock(store, ID, async () => {
      descendant = settled(gate.then(() => withAgentWriteLock(store, ID, async () => "late", { attempts: 1 })));
      return "first";
    });
    expect(first).toEqual({ kind: "done", value: "first" });
    release();
    expect(await descendant).toEqual({ ok: { kind: "done", value: "late" } });
  }, 10_000);
});

describe("administrator pre-emption", () => {
  it("admits one admin within its budget while 64 non-admin contenders are refused", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    let adminAdmitted = false;
    const admin = withAgentWriteLock(store, ID, async () => {
      adminAdmitted = true;
      return "admin";
    }, { admin: true, establishes: true, attempts: 100, waitMs: 50 });
    // The admin's mark is set synchronously at the start of its acquisition.
    const contenders = Array.from({ length: 64 }, () =>
      withAgentWriteLock(store, ID, async () => "non-admin", { attempts: 4, waitMs: 5 }));
    const outcomes = await Promise.all(contenders);
    expect(outcomes.every((o) => o.kind === "busy")).toBe(true);
    expect(adminAdmitted).toBe(false);
    // Free the key while the admin is between attempts: without the
    // pre-emption mark this next non-admin attempt would take it.
    store.releaseForTest(agentLockKey(ID));
    const duringAdminWait = await withAgentWriteLock(store, ID, async () => "non-admin", { attempts: 1 });
    expect(duringAdminWait).toEqual({ kind: "busy" });
    expect(await admin).toEqual({ kind: "done", value: "admin" });
    expect(adminAdmitted).toBe(true);
  });
});

describe("hold limit", () => {
  it("fires the signal at the limit and keeps the key held until the callback settles", async () => {
    const store = new FakeStore();
    const started = performance.now();
    let abortedAt = 0;
    let releaseHold!: () => void;
    const heldUntil = new Promise<void>((resolve) => (releaseHold = resolve));
    const warnings: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warnings.push(args.join(" ")); });
    try {
      const first = withAgentWriteLock(store, ID, async (signal) => {
        signal.addEventListener("abort", () => { abortedAt = performance.now(); }, { once: true });
        await heldUntil;
        return "held";
      });
      const deadline = Date.now() + 6_000;
      while (abortedAt === 0 && Date.now() < deadline) await sleep(25);
      expect(abortedAt, "the hold-limit signal did not fire").toBeGreaterThan(0);
      expect(abortedAt - started).toBeGreaterThanOrEqual(AGENT_LOCK_HOLD_LIMIT_MS - 100);
      const during = await withAgentWriteLock(store, ID, async () => "second", { attempts: 1 });
      expect(during).toEqual({ kind: "busy" });
      releaseHold();
      expect(await first).toEqual({ kind: "done", value: "held" });
    } finally {
      warn.mockRestore();
    }
    const lines = warnings.filter((w) => w.startsWith("[agent-write-lock] hold exceeded 1500ms:"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain(" id=agent-a ");
    const elapsed = Number(/ elapsed=(\d+)ms$/.exec(lines[0])?.[1]);
    expect(elapsed).toBeGreaterThanOrEqual(AGENT_LOCK_HOLD_LIMIT_MS);
    const after = await withAgentWriteLock(store, ID, async () => "after", { attempts: 1 });
    expect(after).toEqual({ kind: "done", value: "after" });
  }, 10_000);

  it("a callback that holds the event loop past the limit ends with the signal aborted, as the owner", async () => {
    const store = new FakeStore();
    const key = JSON.stringify(agentLockKey(ID));
    const warnings: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warnings.push(args.join(" ")); });
    let seen: AbortSignal | undefined;
    let heldAtAbort: boolean | undefined;
    let nestedAtAbort: Promise<{ ok: unknown } | { err: string }> | undefined;
    try {
      const outcome = await withAgentWriteLock(store, ID, async (signal) => {
        seen = signal;
        signal.addEventListener("abort", () => {
          heldAtAbort = store.held.has(key);
          nestedAtAbort = settled(withAgentWriteLock(store, ID, async () => "nested", { attempts: 1 }));
        }, { once: true });
        const until = performance.now() + AGENT_LOCK_HOLD_LIMIT_MS + 150;
        while (performance.now() < until) {
          // Hold the event loop: the hold-limit timer cannot fire.
        }
        return "sync";
      });
      expect(outcome).toEqual({ kind: "done", value: "sync" });
    } finally {
      warn.mockRestore();
    }
    expect(seen?.aborted).toBe(true);
    expect(heldAtAbort).toBe(true);
    expect(await nestedAtAbort).toEqual({ err: "agent write lock re-entered for id agent-a" });
    expect(store.held.has(key)).toBe(false);
    const lines = warnings.filter((w) => w.startsWith("[agent-write-lock] hold exceeded 1500ms:"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain(" id=agent-a ");
    expect(Number(/ elapsed=(\d+)ms$/.exec(lines[0])?.[1])).toBeGreaterThanOrEqual(AGENT_LOCK_HOLD_LIMIT_MS + 150);
  }, 10_000);
});

describe("outcome fence", () => {
  it("refuses non-admin and non-establishing admin, runs an establishing admin, keeps the fence", async () => {
    const store = new FakeStore();
    markAgentWriteOutcomeUnknown(ID);
    let ran = 0;
    const nonAdmin = await withAgentWriteLock(store, ID, async () => { ran++; return "x"; }, { attempts: 1 });
    expect(nonAdmin).toEqual({ kind: "outcome_unknown" });
    const adminNonEstablishing = await withAgentWriteLock(store, ID, async () => { ran++; return "x"; },
      { admin: true, establishes: false, attempts: 1 });
    expect(adminNonEstablishing).toEqual({ kind: "outcome_unknown" });
    const adminEstablishing = await withAgentWriteLock(store, ID, async () => { ran++; return "x"; },
      { admin: true, establishes: true, attempts: 1 });
    expect(adminEstablishing).toEqual({ kind: "done", value: "x" });
    expect(ran).toBe(1);
    expect(agentWriteOutcomeUnknown(ID)).toBe(true);
  });
});

describe("negative control (the exclusion oracle can fail)", () => {
  it("admits the second same-id writer during the hold when tryLock always succeeds", async () => {
    const store = new AlwaysFreeStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let firstRunning = false;
    const first = withAgentWriteLock(store, ID, async () => {
      firstRunning = true;
      await gate;
      return "first";
    });
    while (!firstRunning) await sleep(1);
    const second = await withAgentWriteLock(store, ID, async () => "second", { attempts: 1 });
    expect(second).toEqual({ kind: "done", value: "second" });
    release();
    expect(await first).toEqual({ kind: "done", value: "first" });
  });
});
