// flair#3331 acceptance 1 — a real Harper started with flair's managed
// configuration reads threads.debug false.
//
// The payload comes from the production builder chain `flair init` uses for its
// launchd HARPER_SET_CONFIG (initHarperSetConfig over buildInitLaunchdConfig),
// not from the test helper's own environment. This test opts out of the
// helper's THREADS_DEBUG guard, so the readback exercises the configuration
// flair writes.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle.ts";
import { buildInitLaunchdConfig, initHarperSetConfig } from "../../src/lib/init-launch-auth.ts";
import { HARPER_CONFIG_ENV_VARS } from "../../src/cli.ts";

let harper: HarperInstance | undefined;
let installDir: string | undefined;

afterAll(async () => {
  if (harper) await stopHarper(harper, { timeoutMs: HARPER_STOP_BUDGET_MS });
  if (installDir) rmSync(installDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

test(
  "a started Harper reads threads.debug false from flair's managed configuration",
  async () => {
    installDir = mkdtempSync(join(tmpdir(), "flair-3331-"));
    const setConfig = initHarperSetConfig(buildInitLaunchdConfig({ rootPath: installDir }));
    // The readback must not depend on the runner's environment: the helper merges
    // the inherited process.env, so every inherited key that could decide it is
    // removed explicitly — DEV_MODE and THREADS_DEBUG, plus each Harper
    // configuration-variable name, matched case-insensitively — before flair's
    // payload is applied.
    const closedNames = new Set(["DEV_MODE", "THREADS_DEBUG", ...HARPER_CONFIG_ENV_VARS].map((name) => name.toUpperCase()));
    const serverEnv: Record<string, string | undefined> = {};
    for (const key of Object.keys(process.env)) {
      if (closedNames.has(key.toUpperCase())) serverEnv[key] = undefined;
    }
    serverEnv.HARPER_SET_CONFIG = setConfig;
    harper = await startHarper({
      installDir,
      omitThreadsDebugGuard: true,
      serverEnv,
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
