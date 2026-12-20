/**
 * agent-write-lock-3489.test.ts — flair#3489 slice 1: the shared Agent write
 * lock helper, against a fake lock store.
 *
 * Covers exclusion, the busy/unavailable refusals, re-entrancy, release on a
 * thrown callback, the refusal bodies, administrator pre-emption, the default
 * retry schedule, the hold-limit signal, the outcome fence, the admission
 * markers through real pause points, and a negative control that proves the
 * exclusion oracle can fail (a store whose tryLock always succeeds admits the
 * second writer during the hold).
 */
import { afterEach, describe, expect, it, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { TEST_FAULT_INJECTION_ENV, TEST_PAUSE_DIR_ENV, TEST_PAUSE_LIMIT_ENV } from "../../resources/txn-pause-point.js";

class FakeStore {
  readonly held = new Set<string>();
  /** Number of tryLock calls. */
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

describe("per-id scope", () => {
  const OTHER = "agent-b";

  it("a fence on one id leaves another id unmarked and free", async () => {
    const store = new FakeStore();
    markAgentWriteOutcomeUnknown(ID);
    expect(agentWriteOutcomeUnknown(OTHER)).toBe(false);
    expect(await withAgentWriteLock(store, OTHER, async () => "other", { attempts: 1 })).toEqual({ kind: "done", value: "other" });
    expect(await withAgentWriteLock(store, ID, async () => "x", { attempts: 1 })).toEqual({ kind: "outcome_unknown" });
  });

  it("an administrator waiting on one id does not block an ordinary writer on another", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    const admin = withAgentWriteLock(store, ID, async () => "admin", { admin: true, establishes: true, attempts: 3, waitMs: 20 });
    let adminOutcome: AgentLockOutcome<string> | undefined;
    try {
      expect(await withAgentWriteLock(store, OTHER, async () => "other", { attempts: 1 })).toEqual({ kind: "done", value: "other" });
      expect(await withAgentWriteLock(store, ID, async () => "x", { attempts: 1 })).toEqual({ kind: "busy" });
    } finally {
      // Settle the administrator even when an assertion failed, so its mark does not outlive this test.
      adminOutcome = await admin;
    }
    expect(adminOutcome).toEqual({ kind: "busy" });
  }, 10_000);

  it("inside one id's callback another id is acquired while same-id re-entry still throws", async () => {
    const store = new FakeStore();
    const outcome = await withAgentWriteLock(store, ID, async () => {
      const nested = await withAgentWriteLock(store, OTHER, async () => "other", { attempts: 1 });
      const again = await settled(withAgentWriteLock(store, ID, async () => "again", { attempts: 1 }));
      return { nested, again };
    });
    expect(outcome).toEqual({
      kind: "done",
      value: { nested: { kind: "done", value: "other" }, again: { err: "agent write lock re-entered for id agent-a" } },
    });
  });
});

describe("evaluation order", () => {
  const REENTERED = "agent write lock re-entered for id agent-a";

  it("same-id re-entry while fenced throws", async () => {
    const store = new FakeStore();
    let nestedRuns = 0;
    const outcome = await withAgentWriteLock(store, ID, async () => {
      markAgentWriteOutcomeUnknown(ID);
      return settled(withAgentWriteLock(store, ID, async () => { nestedRuns++; return "nested"; }, { attempts: 1 }));
    });
    expect(outcome).toEqual({ kind: "done", value: { err: REENTERED } });
    expect(nestedRuns).toBe(0);
  });

  it("same-id re-entry while an independent admin waits throws", async () => {
    const store = new FakeStore();
    let nestedRuns = 0;
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    let reenter!: () => void;
    const reenterGate = new Promise<void>((resolve) => (reenter = resolve));
    const holder = withAgentWriteLock(store, ID, async () => {
      holding();
      await reenterGate;
      return settled(withAgentWriteLock(store, ID, async () => { nestedRuns++; return "nested"; }, { attempts: 1 }));
    });
    await held;
    // Started outside the holder's call chain, so it waits on the key instead of re-entering.
    const admin = withAgentWriteLock(store, ID, async () => "admin", { admin: true, establishes: true, attempts: 50, waitMs: 20 });
    let adminOutcome: AgentLockOutcome<string> | undefined;
    try {
      reenter();
      expect(await holder).toEqual({ kind: "done", value: { err: REENTERED } });
      expect(nestedRuns).toBe(0);
    } finally {
      // Settle the administrator even when an assertion failed, so its mark does not outlive this test.
      reenter();
      adminOutcome = await admin;
    }
    expect(adminOutcome).toEqual({ kind: "done", value: "admin" });
  }, 10_000);

  it("a fenced ordinary call on a store with no lock returns outcome_unknown", async () => {
    markAgentWriteOutcomeUnknown(ID);
    let runs = 0;
    expect(await withAgentWriteLock({}, ID, async () => { runs++; return "x"; }, { attempts: 1 })).toEqual({ kind: "outcome_unknown" });
    expect(runs).toBe(0);
  });

  it("an ordinary call on a store with no lock behind a waiting admin returns busy", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    const admin = withAgentWriteLock(store, ID, async () => "admin", { admin: true, establishes: true, attempts: 50, waitMs: 20 });
    let runs = 0;
    let adminOutcome: AgentLockOutcome<string> | undefined;
    try {
      expect(await withAgentWriteLock({}, ID, async () => { runs++; return "x"; }, { attempts: 1 })).toEqual({ kind: "busy" });
      expect(runs).toBe(0);
    } finally {
      // Settle the administrator even when an assertion failed, so its mark does not outlive this test.
      store.releaseForTest(agentLockKey(ID));
      adminOutcome = await admin;
    }
    expect(adminOutcome).toEqual({ kind: "done", value: "admin" });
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

  it("refuses pollers already retrying without another probe, and probing resumes during the admin's hold", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    let pollerRuns = 0;
    const pollers = Array.from({ length: 8 }, () =>
      withAgentWriteLock(store, ID, async () => { pollerRuns++; return "poller"; }, { attempts: 50, waitMs: 20 }));
    await sleep(5);
    // Each poller made its first attempt against the held key and is now waiting to retry.
    expect(store.probes).toBe(8);
    let adminRunning = false;
    let releaseAdmin!: () => void;
    const adminGate = new Promise<void>((resolve) => (releaseAdmin = resolve));
    const admin = withAgentWriteLock(store, ID, async () => {
      adminRunning = true;
      await adminGate;
      return "admin";
    }, { admin: true, establishes: true, attempts: 20, waitMs: 200 });
    expect(store.probes).toBe(9);
    // Free the key while the admin waits out its 200 ms spacing; the pollers retry first.
    store.releaseForTest(agentLockKey(ID));
    const outcomes = await Promise.all(pollers);
    expect(outcomes.every((o) => o.kind === "busy")).toBe(true);
    expect(pollerRuns).toBe(0);
    expect(store.probes, "a poller probed the store while the admin was waiting").toBe(9);
    expect(adminRunning, "the admin was admitted before the pollers settled").toBe(false);
    const deadline = Date.now() + 5_000;
    while (!adminRunning && Date.now() < deadline) await sleep(5);
    expect(adminRunning).toBe(true);
    // Admitted, the admin's mark is gone: an ordinary attempt probes again (and finds the key held).
    const probes = store.probes;
    expect(await withAgentWriteLock(store, ID, async () => "during", { attempts: 1 })).toEqual({ kind: "busy" });
    expect(store.probes - probes).toBe(1);
    releaseAdmin();
    expect(await admin).toEqual({ kind: "done", value: "admin" });
  }, 10_000);

  it("pre-empts for a non-establishing admin on an unfenced id the same way", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    let adminRunning = false;
    let releaseAdmin!: () => void;
    const adminGate = new Promise<void>((resolve) => (releaseAdmin = resolve));
    const admin = withAgentWriteLock(store, ID, async () => {
      adminRunning = true;
      await adminGate;
      return "admin";
    }, { admin: true, establishes: false, attempts: 20, waitMs: 100 });
    let adminOutcome: AgentLockOutcome<string> | undefined;
    try {
      expect(store.probes).toBe(1);
      // Free the key while the admin waits out its spacing: the non-admin is refused without probing.
      store.releaseForTest(agentLockKey(ID));
      expect(await withAgentWriteLock(store, ID, async () => "non-admin", { attempts: 1 })).toEqual({ kind: "busy" });
      expect(store.probes).toBe(1);
      const deadline = Date.now() + 5_000;
      while (!adminRunning && Date.now() < deadline) await sleep(5);
      expect(adminRunning).toBe(true);
      // Admitted: the mark is gone, so an ordinary attempt probes again (and finds the key held).
      const probes = store.probes;
      expect(await withAgentWriteLock(store, ID, async () => "during", { attempts: 1 })).toEqual({ kind: "busy" });
      expect(store.probes - probes).toBe(1);
    } finally {
      // Settle the administrator even when an assertion failed, so its mark does not outlive this test.
      releaseAdmin();
      adminOutcome = await admin;
    }
    expect(adminOutcome).toEqual({ kind: "done", value: "admin" });
  }, 10_000);

  it("clears the mark when the admin gives up, so ordinary attempts probe and acquire", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    const admin = await withAgentWriteLock(store, ID, async () => "admin", { admin: true, establishes: true, attempts: 3, waitMs: 1 });
    expect(admin).toEqual({ kind: "busy" });
    store.releaseForTest(agentLockKey(ID));
    const probes = store.probes;
    expect(await withAgentWriteLock(store, ID, async () => "after", { attempts: 1 })).toEqual({ kind: "done", value: "after" });
    expect(store.probes - probes).toBe(1);
  }, 10_000);
});

describe("default retry schedule", () => {
  it("makes 200 attempts with 199 waits of 10 ms against a key that stays held", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(handler, ms);
    }) as typeof setTimeout);
    let outcome: AgentLockOutcome<string>;
    try {
      outcome = await withAgentWriteLock(store, ID, async () => "never");
    } finally {
      spy.mockRestore();
    }
    expect(outcome).toEqual({ kind: "busy" });
    expect(store.probes).toBe(200);
    expect(delays.length).toBe(199);
    expect(delays.every((ms) => ms === 10)).toBe(true);
  }, 15_000);

  it("acquires with the default options after a short hold", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    const pending = withAgentWriteLock(store, ID, async () => "acquired");
    await sleep(100);
    store.releaseForTest(agentLockKey(ID));
    expect(await pending).toEqual({ kind: "done", value: "acquired" });
  }, 10_000);
});

describe("hold limit", () => {
  it("schedules the hold-limit timer for exactly 1500 ms at admission", async () => {
    const store = new FakeStore();
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(handler, ms);
    }) as typeof setTimeout);
    let outcome: AgentLockOutcome<string>;
    try {
      outcome = await withAgentWriteLock(store, ID, async () => "quick", { attempts: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(outcome).toEqual({ kind: "done", value: "quick" });
    expect(delays).toEqual([1500]);
  }, 10_000);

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
  for (const [admin, establishes] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    const runs = admin && establishes;
    it(`admin ${admin}, establishes ${establishes}: ${runs ? "runs" : "refused outcome_unknown"}, fence kept`, async () => {
      const store = new FakeStore();
      markAgentWriteOutcomeUnknown(ID);
      let ran = 0;
      const outcome = await withAgentWriteLock(store, ID, async () => { ran++; return "x"; }, { admin, establishes, attempts: 1 });
      expect(outcome).toEqual(runs ? { kind: "done", value: "x" } : { kind: "outcome_unknown" });
      expect(ran).toBe(runs ? 1 : 0);
      expect(store.probes).toBe(runs ? 1 : 0);
      expect(agentWriteOutcomeUnknown(ID)).toBe(true);
    });
  }

  it("the exemption passes the fence check alone: an exempt call still needs the key, callback never run otherwise", async () => {
    markAgentWriteOutcomeUnknown(ID);
    const exempt = { admin: true, establishes: true } as const;
    let ran = 0;
    expect(await withAgentWriteLock({}, ID, async () => { ran++; return "x"; }, { ...exempt, attempts: 1 })).toEqual({ kind: "unavailable" });
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    expect(await withAgentWriteLock(store, ID, async () => { ran++; return "x"; }, { ...exempt, attempts: 2, waitMs: 10 })).toEqual({ kind: "busy" });
    expect(store.probes).toBe(2);
    expect(ran).toBe(0);
    expect(agentWriteOutcomeUnknown(ID)).toBe(true);
  }, 10_000);

  it("refuses a writer already polling at its next attempt once the id is marked", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    let ran = 0;
    const poller = withAgentWriteLock(store, ID, async () => { ran++; return "x"; }, { attempts: 50, waitMs: 10 });
    await sleep(25);
    markAgentWriteOutcomeUnknown(ID);
    const probes = store.probes;
    expect(probes).toBeGreaterThan(0);
    store.releaseForTest(agentLockKey(ID));
    expect(await poller).toEqual({ kind: "outcome_unknown" });
    expect(ran).toBe(0);
    expect(store.probes).toBe(probes);
    expect(agentWriteOutcomeUnknown(ID)).toBe(true);
  }, 10_000);

  it("answers a fenced non-admin outcome_unknown, not busy, while an administrator waits", async () => {
    const store = new FakeStore();
    store.holdForTest(agentLockKey(ID));
    markAgentWriteOutcomeUnknown(ID);
    const admin = withAgentWriteLock(store, ID, async () => "admin", { admin: true, establishes: true, attempts: 3, waitMs: 20 });
    expect(await withAgentWriteLock(store, ID, async () => "x", { attempts: 1 })).toEqual({ kind: "outcome_unknown" });
    expect(await admin).toEqual({ kind: "busy" });
  }, 10_000);
});

/** The file's text, or null when it does not exist (ENOENT); any other read error is thrown (read only: no stat). */
function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Wait for `path` to hold non-empty text; fail naming it when the deadline passes. */
async function waitForText(path: string, label: string, ms = 5_000): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    const text = readOrNull(path);
    if (text) return text;
    if (Date.now() > deadline) throw new Error(`${label}: ${path} never appeared`);
    await sleep(5);
  }
}

describe("admission markers (real pause points)", () => {
  it("the marker read is null only for a missing file: a directory at the path throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "flair-3489-markers-read-"));
    try {
      expect(readOrNull(join(dir, "absent"))).toBeNull();
      let code: string | undefined;
      try {
        readOrNull(dir);
      } catch (error) {
        code = (error as NodeJS.ErrnoException).code;
      }
      expect(code).toBe("EISDIR");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pauses at arrival before acquisition and at admission with the key held; a competitor does not reach admission during the hold", async () => {
    const saved = [TEST_FAULT_INJECTION_ENV, TEST_PAUSE_DIR_ENV, TEST_PAUSE_LIMIT_ENV].map((k) => [k, process.env[k]] as const);
    const holderDir = mkdtempSync(join(tmpdir(), "flair-3489-markers-holder-"));
    const competitorDir = mkdtempSync(join(tmpdir(), "flair-3489-markers-competitor-"));
    const store = new FakeStore();
    const key = JSON.stringify(agentLockKey(ID));
    try {
      process.env[TEST_FAULT_INJECTION_ENV] = "1";
      process.env[TEST_PAUSE_LIMIT_ENV] = "4000";
      process.env[TEST_PAUSE_DIR_ENV] = holderDir;
      writeFileSync(join(holderDir, "arm.agent-lock-arrived"), "");
      writeFileSync(join(holderDir, "arm.agent-lock-admitted"), "");
      let ran = false;
      const holder = withAgentWriteLock(store, ID, async () => { ran = true; return "held"; });

      await waitForText(join(holderDir, "paused.agent-lock-arrived"), "arrival marker");
      expect(store.probes, "arrival must precede the first acquisition attempt").toBe(0);
      writeFileSync(join(holderDir, "go.agent-lock-arrived"), "");

      await waitForText(join(holderDir, "paused.agent-lock-admitted"), "admission marker");
      expect(store.held.has(key), "admission must happen with the key held").toBe(true);
      expect(ran).toBe(false);

      // A competitor whose own admission point is armed elsewhere cannot reach it during the hold.
      process.env[TEST_PAUSE_DIR_ENV] = competitorDir;
      writeFileSync(join(competitorDir, "arm.agent-lock-admitted"), "");
      expect(await withAgentWriteLock(store, ID, async () => "competitor", { attempts: 3, waitMs: 5 })).toEqual({ kind: "busy" });
      expect(readOrNull(join(competitorDir, "paused.agent-lock-admitted"))).toBeNull();

      writeFileSync(join(holderDir, "go.agent-lock-admitted"), "");
      expect(await holder).toEqual({ kind: "done", value: "held" });
      expect(ran).toBe(true);
      expect(await waitForText(join(holderDir, "released.agent-lock-arrived"), "arrival release")).toBe("go");
      expect(await waitForText(join(holderDir, "released.agent-lock-admitted"), "admission release")).toBe("go");
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(holderDir, { recursive: true, force: true });
      rmSync(competitorDir, { recursive: true, force: true });
    }
  }, 15_000);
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
