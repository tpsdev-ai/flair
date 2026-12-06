/**
 * both-legs-ready-3263.test.ts: the readiness wait of the flair#1357
 * equivalence test (test/helpers/both-legs-ready.ts) on a controlled clock.
 * No Harper: fetch, the clock, sleep and request timeouts are injected.
 */
import { describe, expect, it } from "bun:test";
import { untilBothLegsServed, type BothLegsDeps } from "../helpers/both-legs-ready";

type Step = { ms: number; status?: number; body: unknown };

/** Scripted answers; each request advances the clock by its step's `ms`. The last step repeats. */
function scripted(search: Step[], health: Step[] = []) {
  let t = 0;
  let s = 0;
  let h = 0;
  const calls: string[] = [];
  const timeouts: { at: number; ms: number }[] = [];
  const deps: BothLegsDeps = {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    timeoutSignal: (ms) => { timeouts.push({ at: t, ms }); return new AbortController().signal; },
    fetch: async (url) => {
      const isHealth = url.endsWith("/Health");
      calls.push(isHealth ? "health" : "search");
      const steps = isHealth ? health : search;
      const step = steps[Math.min(isHealth ? h++ : s++, steps.length - 1)]!;
      t += step.ms;
      return new Response(JSON.stringify(step.body), { status: step.status ?? 200 });
    },
  };
  return { deps, calls, timeouts, clock: () => t };
}

const opts = { httpURL: "http://host-a.test", probe: () => ({ headers: {}, body: "{}" }) };
const WARNING = "semantic search unavailable — embedding space not yet verified; results are keyword-only.";
const KEYWORD_ONLY = { results: [], _warning: WARNING };
const BOTH_LEGS = { results: [] };
const UNIFORM = { embeddingSpace: { state: "uniform" } };

describe("untilBothLegsServed keeps one deadline (flair#3263)", () => {
  it("refuses readiness that is read after the deadline, even when every request beat its own timeout", async () => {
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

  it("stops at the pass cap when the clock does not advance", async () => {
    const { deps, calls } = scripted([{ ms: 0, body: KEYWORD_ONLY }]);
    deps.sleep = async () => {};
    await expect(untilBothLegsServed({ ...opts, budgetMs: 1_000, intervalMs: 100 }, deps)).rejects.toThrow("within 1000 ms");
    expect(calls.length).toBe(11);
  });
});
