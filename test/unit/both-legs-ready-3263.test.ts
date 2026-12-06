/**
 * both-legs-ready-3263.test.ts: the readiness wait of the flair#1357
 * equivalence test (test/helpers/both-legs-ready.ts). Most cases run on a
 * controlled clock, with fetch, the clock, sleep and request timeouts injected;
 * the cases in the last block use the real fetch and AbortSignal.timeout against a local
 * server. No Harper.
 */
import { describe, expect, it } from "bun:test";
import { realBothLegsDeps, untilBothLegsServed, type BothLegsDeps } from "../helpers/both-legs-ready";

/** `ms` passes before the response headers; `bodyMs` passes while the body is read. */
type Step = { ms: number; bodyMs?: number; status?: number; body: unknown };

/** Scripted answers on a controlled clock. The last step repeats. */
function scripted(search: Step[], health: Step[] = []) {
  let t = 0;
  let s = 0;
  let h = 0;
  const calls: string[] = [];
  const sleeps: number[] = [];
  const timeouts: { at: number; ms: number }[] = [];
  const deps: BothLegsDeps = {
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    timeoutSignal: (ms) => { timeouts.push({ at: t, ms }); return new AbortController().signal; },
    fetch: async (url) => {
      const isHealth = url.endsWith("/Health");
      calls.push(isHealth ? "health" : "search");
      const steps = isHealth ? health : search;
      const step = steps[Math.min(isHealth ? h++ : s++, steps.length - 1)]!;
      t += step.ms;
      const payload = new TextEncoder().encode(JSON.stringify(step.body));
      const bodyMs = step.bodyMs;
      const body = bodyMs === undefined ? payload : new ReadableStream<Uint8Array>({
        // Called only when the body is read (highWaterMark 0).
        pull(controller) {
          t += bodyMs;
          controller.enqueue(payload);
          controller.close();
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status: step.status ?? 200 });
    },
  };
  return { deps, calls, sleeps, timeouts, clock: () => t };
}

const opts = { httpURL: "http://host-a.test", probe: () => ({ headers: {}, body: "{}" }) };
const WARNING = "semantic search unavailable — embedding space not yet verified; results are keyword-only.";
const KEYWORD_ONLY = { results: [], _warning: WARNING };
const BOTH_LEGS = { results: [] };
const UNIFORM = { embeddingSpace: { state: "uniform" } };

describe("untilBothLegsServed keeps one deadline (flair#3263)", () => {
  it("refuses readiness that is read after the deadline, even when every request took under 30 s", async () => {
    const { deps, clock } = scripted(
      [{ ms: 29_900, body: KEYWORD_ONLY }, { ms: 29_900, body: KEYWORD_ONLY }, { ms: 29_950, body: BOTH_LEGS }],
      [{ ms: 29_550, body: UNIFORM }],
    );
    await expect(untilBothLegsServed(opts, deps)).rejects.toThrow("SemanticSearch was not served by both legs within 90000 ms");
    expect(clock()).toBeGreaterThan(90_000);
  });

  it("accepts readiness that is read before the deadline", async () => {
    const { deps, calls, clock } = scripted(
      [{ ms: 29_900, body: KEYWORD_ONLY }, { ms: 29_900, body: BOTH_LEGS }],
      [{ ms: 29_000, body: UNIFORM }],
    );
    expect(await untilBothLegsServed(opts, deps)).toEqual([WARNING]);
    expect(calls).toEqual(["search", "search", "health"]);
    expect(clock()).toBeLessThanOrEqual(90_000);
  });

  it("gives each request the time left, capped at 30 s", async () => {
    const { deps, timeouts } = scripted(
      [{ ms: 29_900, body: KEYWORD_ONLY }, { ms: 29_900, body: KEYWORD_ONLY }, { ms: 29_950, body: BOTH_LEGS }],
      [{ ms: 29_550, body: UNIFORM }],
    );
    await untilBothLegsServed(opts, deps).catch(() => {});
    expect(timeouts.length).toBe(4);
    for (const { at, ms } of timeouts) expect(ms).toBe(Math.min(30_000, 90_000 - at));
    expect(timeouts[3]!.ms).toBe(50);
  });

  it("keeps waiting while /Health reports a guard state other than uniform", async () => {
    const { deps, calls } = scripted(
      [{ ms: 10, body: BOTH_LEGS }],
      [{ ms: 10, body: { embeddingSpace: { state: "unverified" } } }, { ms: 10, body: UNIFORM }],
    );
    expect(await untilBothLegsServed(opts, deps)).toEqual([]);
    expect(calls).toEqual(["search", "health", "search", "health"]);
  });

  it("ends the wait on a /Health status other than 200", async () => {
    const { deps } = scripted([{ ms: 10, body: BOTH_LEGS }], [{ ms: 10, status: 503, body: UNIFORM }]);
    await expect(untilBothLegsServed(opts, deps)).rejects.toThrow("/Health → 503");
  });

  it("cuts the sleep to the time left, and stops at the deadline", async () => {
    const { deps, sleeps, clock } = scripted([{ ms: 89_960, body: KEYWORD_ONLY }]);
    await expect(untilBothLegsServed(opts, deps)).rejects.toThrow("within 90000 ms");
    expect(sleeps).toEqual([40]);
    expect(clock()).toBe(90_000);
  });

  it("does not sleep when a keyword-only answer arrives at the deadline", async () => {
    const { deps, sleeps, clock } = scripted([{ ms: 90_000, body: KEYWORD_ONLY }]);
    await expect(untilBothLegsServed(opts, deps)).rejects.toThrow("within 90000 ms");
    expect(sleeps).toEqual([]);
    expect(clock()).toBe(90_000);
  });

  it("refuses an answer whose body read ends after the deadline", async () => {
    const { deps, calls, clock } = scripted(
      [{ ms: 10, body: BOTH_LEGS }],
      [{ ms: 10, bodyMs: 90_000, body: UNIFORM }],
    );
    await expect(untilBothLegsServed(opts, deps)).rejects.toThrow("within 90000 ms");
    expect(calls).toEqual(["search", "health"]);
    expect(clock()).toBe(90_020);
  });

  it("stops at the pass cap when the clock does not advance", async () => {
    const { deps, calls } = scripted([{ ms: 0, body: KEYWORD_ONLY }]);
    deps.sleep = async () => {};
    await expect(untilBothLegsServed({ ...opts, budgetMs: 1_000, intervalMs: 100 }, deps)).rejects.toThrow("within 1000 ms");
    expect(calls.length).toBe(11);
  });
});

describe("untilBothLegsServed ends a failed request with the deadline error only when that request's own deadline-capped signal fired (flair#3269)", () => {
  /** One request that fails at clock `at`, before the deadline; `abort` says whether its own signal fired first. */
  function failingRequest(at: number, abort: boolean, error: Error) {
    let t = 0;
    const caps: number[] = [];
    let controller: AbortController | undefined;
    const deps: BothLegsDeps = {
      now: () => t,
      sleep: async (ms) => { t += ms; },
      timeoutSignal: (ms) => { caps.push(ms); controller = new AbortController(); return controller.signal; },
      fetch: async () => {
        t = at;
        if (abort) controller!.abort(error);
        throw error;
      },
    };
    return { deps, caps };
  }
  const timedOut = () => new DOMException("The operation timed out.", "TimeoutError");

  it("throws the deadline error when the signal capped at the time left fired before the clock reached the deadline", async () => {
    const { deps, caps } = failingRequest(199.5, true, timedOut());
    await expect(untilBothLegsServed({ ...opts, budgetMs: 200 }, deps)).rejects.toThrow("within 200 ms");
    expect(caps).toEqual([200]);
  });

  it("rethrows a per-request timeout that fired while budget remained", async () => {
    const { deps, caps } = failingRequest(50, true, timedOut());
    await expect(untilBothLegsServed({ ...opts, budgetMs: 200, requestMs: 50 }, deps)).rejects.toThrow("The operation timed out.");
    expect(caps).toEqual([50]);
  });

  it("rethrows a request error whose signal had not fired, even when the signal was capped at the time left", async () => {
    const { deps, caps } = failingRequest(10, false, new Error("connect ECONNREFUSED 127.0.0.1:1"));
    await expect(untilBothLegsServed({ ...opts, budgetMs: 200 }, deps)).rejects.toThrow("ECONNREFUSED");
    expect(caps).toEqual([200]);
  });
});

describe("untilBothLegsServed with the real fetch and AbortSignal.timeout (flair#3263)", () => {
  const BUDGET_MS = 200;
  const STALL_MS = 2_500;
  const realOpts = (url: string) => ({ httpURL: url, probe: () => ({ headers: {}, body: "{}" }), budgetMs: BUDGET_MS });
  /** The stalled handlers' timers; cleared when each server stops, so none outlives its test. */
  const stallTimers = new Set<ReturnType<typeof setTimeout>>();
  let stallsScheduled = 0;
  let stallsFired = 0;
  const stall = (ms = STALL_MS) => new Promise<void>((resolve) => {
    stallsScheduled++;
    const timer = setTimeout(() => { stallsFired++; stallTimers.delete(timer); resolve(); }, ms);
    stallTimers.add(timer);
  });

  /** Rejects with the deadline error well before the stalled server would answer. */
  async function expectAbortedAtDeadline(handler: (req: Request) => Response | Promise<Response>) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    const started = performance.now();
    try {
      await expect(untilBothLegsServed(realOpts(`http://127.0.0.1:${server.port}`), realBothLegsDeps))
        .rejects.toThrow(`within ${BUDGET_MS} ms`);
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      server.stop(true);
      for (const timer of stallTimers) clearTimeout(timer);
      stallTimers.clear();
    }
  }

  it("aborts a request whose answer is late", async () => {
    await expectAbortedAtDeadline(async () => {
      await stall();
      return Response.json(BOTH_LEGS);
    });
  });

  it("clears the stalled handlers' timers when the server stops, so none fires after its test", async () => {
    const SHORT_STALL_MS = 1_200;
    const scheduledBefore = stallsScheduled;
    const firedBefore = stallsFired;
    const started = performance.now();
    await expectAbortedAtDeadline(async () => {
      await stall(SHORT_STALL_MS);
      return Response.json(BOTH_LEGS);
    });
    expect(stallsScheduled - scheduledBefore).toBeGreaterThan(0);
    // Wait past the stall's original due time; a timer left pending would fire in this window.
    await new Promise((r) => setTimeout(r, Math.max(0, SHORT_STALL_MS + 300 - (performance.now() - started))));
    expect(stallsFired - firedBefore).toBe(0);
  });

  it("keeps the deadline error when the wall clock steps back during the wait", async () => {
    const realDateNow = Date.now;
    let calls = 0;
    Date.now = () => (calls++ === 0 ? realDateNow() : realDateNow() - 60_000);
    try {
      await expectAbortedAtDeadline(async () => {
        await stall();
        return Response.json(BOTH_LEGS);
      });
    } finally {
      Date.now = realDateNow;
    }
  });

  it("aborts a body read that stalls after the headers", async () => {
    await expectAbortedAtDeadline(() => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('{"results":'));
        await stall();
        controller.enqueue(new TextEncoder().encode("[]}"));
        controller.close();
      },
    }), { headers: { "Content-Type": "application/json" } }));
  });
});
