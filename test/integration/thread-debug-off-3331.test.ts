// flair#3331 acceptance 1 — a real Harper started with flair's managed
// configuration reads threads.debug false.
//
// The helper normally pins THREADS_DEBUG=false so its test instances stay off
// the shared inspector port. This test opts out of that guard and supplies
// flair's real HARPER_SET_CONFIG payload instead, so the assertion exercises
// the configuration flair writes rather than the helper's own environment.
import { afterAll, expect, test } from "bun:test";
import { HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle.ts";
import { MANAGED_HARPER_CONFIG } from "../../src/lib/harper-managed-config.ts";

let harper: HarperInstance | undefined;

afterAll(async () => {
  if (harper) await stopHarper(harper, { timeoutMs: HARPER_STOP_BUDGET_MS });
}, HARPER_STOP_BUDGET_MS);

test(
  "a started Harper reads threads.debug false from flair's managed configuration",
  async () => {
    harper = await startHarper({
      omitThreadsDebugGuard: true,
      serverEnv: { HARPER_SET_CONFIG: JSON.stringify(MANAGED_HARPER_CONFIG) },
    });

    const res = await fetch(harper.opsURL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
      },
      body: JSON.stringify({ operation: "get_configuration" }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    expect(res.status, text.slice(0, 300)).toBe(200);
    expect(JSON.parse(text).threads?.debug).toBe(false);
  },
  300_000,
);
