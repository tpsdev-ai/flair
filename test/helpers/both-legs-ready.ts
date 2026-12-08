/**
 * both-legs-ready.ts (flair#3263): wait until SemanticSearch answers a text
 * query with both retrieval legs.
 *
 * Until the embedding backend is registered and the embedding-space guard reads
 * `uniform`, SemanticSearch can answer a text query keyword-only, with `_warning`
 * (flair#2530). The wait ends at a probe answered without `_warning`, followed
 * by a 200 /Health whose guard state is `uniform`.
 *
 * One deadline bounds the whole wait. Each request, body read included, gets at
 * most the time left (and at most `requestMs`), an answer read after the
 * deadline is refused, and each sleep is cut to the time left. The number of
 * passes is capped as well, so a clock that does not advance cannot loop
 * forever. The real clock is `performance.now()`, so a wall-clock step cannot
 * stretch the wait. A request whose own deadline-capped signal fired ends with
 * the deadline error, whatever the clock reads at that moment: the timer behind
 * `AbortSignal.timeout` can fire a fraction of a millisecond before the clock
 * reaches the deadline.
 */

export type BothLegsDeps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutSignal: (ms: number) => AbortSignal;
};

export const realBothLegsDeps: BothLegsDeps = {
  fetch: (url, init) => fetch(url, init),
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutSignal: (ms) => AbortSignal.timeout(ms),
};

export const BOTH_LEGS_BUDGET_MS = 90_000;

export type BothLegsOptions = {
  httpURL: string;
  /** One signed probe: a text query whose filter matches no row. */
  probe: () => { headers: Record<string, string>; body: string };
  budgetMs?: number;
  requestMs?: number;
  intervalMs?: number;
};

/** Resolves with the `_warning` of each keyword-only answer, in order. */
export async function untilBothLegsServed(opts: BothLegsOptions, deps: BothLegsDeps = realBothLegsDeps): Promise<string[]> {
  const budgetMs = opts.budgetMs ?? BOTH_LEGS_BUDGET_MS;
  const requestMs = opts.requestMs ?? 30_000;
  const intervalMs = opts.intervalMs ?? 100;
  const deadline = deps.now() + budgetMs;
  const warnings: string[] = [];
  let last = "no answer yet";
  const expired = () => new Error(`SemanticSearch was not served by both legs within ${budgetMs} ms (last: ${last})`);

  const within = async (url: string, init: RequestInit): Promise<{ status: number; text: string }> => {
    const left = deadline - deps.now();
    if (left <= 0) throw expired();
    const cap = Math.min(requestMs, left);
    const signal = deps.timeoutSignal(cap);
    let status: number;
    let text: string;
    try {
      const res = await deps.fetch(url, { ...init, signal });
      status = res.status;
      text = await res.text();
    } catch (err) {
      if ((cap === left && signal.aborted) || deps.now() >= deadline) throw expired();
      throw err;
    }
    if (deps.now() > deadline) throw expired();
    return { status, text };
  };

  const maxPasses = Math.ceil(budgetMs / intervalMs) + 1;
  for (let pass = 0; pass < maxPasses; pass++) {
    const { headers, body } = opts.probe();
    const search = await within(`${opts.httpURL}/SemanticSearch`, { method: "POST", headers, body });
    if (search.status !== 200) throw new Error(`readiness probe → ${search.status}: ${search.text.slice(0, 200)}`);
    const answer = JSON.parse(search.text);
    if (!Array.isArray(answer.results) || answer.results.length !== 0) {
      throw new Error(`readiness probe returned rows: ${search.text.slice(0, 200)}`);
    }
    if (answer._warning === undefined) {
      const health = await within(`${opts.httpURL}/Health`, { method: "GET" });
      if (health.status !== 200) throw new Error(`/Health → ${health.status}: ${health.text.slice(0, 200)}`);
      const guard = JSON.parse(health.text)?.embeddingSpace?.state;
      if (guard === "uniform") return warnings;
      last = `no _warning, but /Health embeddingSpace.state is ${String(guard)}`;
    } else {
      last = String(answer._warning);
      warnings.push(last);
    }
    const left = deadline - deps.now();
    if (left <= 0) throw expired();
    await deps.sleep(Math.min(intervalMs, left));
  }
  throw expired();
}
