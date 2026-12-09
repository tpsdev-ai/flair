// The bench runners set FLAIR_* in their own process env before spawning
// Harper, and the lifecycle filter drops inherited values. These tests replace
// `startHarper` with a recorder and call the runners that can be imported from
// a test; the runners that execute at module load expose their whole options
// object instead. A builder that stops being passed at the call site fails
// here even though its own unit tests stay green.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildHarperServerEnv } from "../helpers/harper-lifecycle.js";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const HELPER = pathToFileURL(join(REPO_ROOT, "test", "helpers", "harper-lifecycle.ts")).href;
const INGEST_MEASURE = pathToFileURL(join(REPO_ROOT, "test", "bench", "ingest-throughput", "measure.ts")).href;
const LME_EVAL = pathToFileURL(join(REPO_ROOT, "test", "bench", "longmemeval", "eval.ts")).href;
const LME_LAUNCH_OPTIONS = pathToFileURL(join(REPO_ROOT, "test", "bench", "longmemeval", "launch-options.ts")).href;
const RECALL_EVAL_ENV = pathToFileURL(join(REPO_ROOT, "test", "bench", "recall-eval", "env.ts")).href;
const RECALL_HARNESS_ENV = pathToFileURL(join(REPO_ROOT, "test", "bench", "recall-harness", "env.ts")).href;

const scratch = mkdtempSync(join(tmpdir(), "flair-bench-launch-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * Run a recorder script in a fresh Bun process. `mock.module` replaces the
 * lifecycle module for the whole process, so a child keeps it out of the other
 * unit files.
 */
function runRecorder(name: string, source: string): { status: number | null; stdout: string; stderr: string } {
  const path = join(scratch, `${name}.ts`);
  writeFileSync(path, source);
  const env = { ...process.env };
  delete env.LME_ARMS;
  const out = spawnSync(process.execPath, [path], {
    encoding: "utf8",
    timeout: 60_000,
    env,
  });
  return { status: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

function resultOf(name: string, source: string): unknown {
  const out = runRecorder(name, source);
  expect(out.status, out.stderr).toBe(0);
  const line = out.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  expect(line).toBeDefined();
  return JSON.parse(line!.slice("RESULT ".length));
}

const RECORDER_PREAMBLE = `
import { mock } from "bun:test";
const HELPER = ${JSON.stringify(HELPER)};
const real = await import(HELPER);
const calls: any[] = [];
class StopAfterStartHarper extends Error {}
mock.module(HELPER, () => ({
  ...real,
  startHarper: async (opts: any) => {
    calls.push(opts);
    throw new StopAfterStartHarper("recorded");
  },
}));
`;

describe("bench launch settings", () => {
  test("ingest-throughput measureSetting passes the cell's threads and gpu layers", () => {
    const data = resultOf(
      "ingest",
      `${RECORDER_PREAMBLE}
const { measureSetting } = await import(${JSON.stringify(INGEST_MEASURE)});
const opts = { repoRoot: ${JSON.stringify(REPO_ROOT)}, concurrency: 1, log: () => {} };
const run = async (cell: any) => {
  try { await measureSetting([], cell, opts); } catch (err) { if (!(err instanceof StopAfterStartHarper)) throw err; }
};
await run({ threads: 3, gpuLayers: 0 });
await run({ threads: "default", gpuLayers: 0 });
console.log("RESULT " + JSON.stringify(calls.map((c) => ({
  hasThreads: "FLAIR_EMBED_THREADS" in (c.serverEnv ?? {}),
  threads: c.serverEnv?.FLAIR_EMBED_THREADS ?? null,
  gpu: c.serverEnv?.FLAIR_EMBED_GPU_LAYERS ?? null,
}))));
`,
    );
    expect(data).toEqual([
      { hasThreads: true, threads: "3", gpu: "0" },
      { hasThreads: true, threads: null, gpu: "0" },
    ]);
  }, 120_000);

  test("longmemeval per-arm runner passes the arm's retrieval mode", () => {
    const data = resultOf(
      "lme-per-arm",
      `${RECORDER_PREAMBLE}
process.env.LME_ARMS = "flair";
delete process.env.LME_RESUME;
delete process.env.LME_RECORDS_JSONL;
delete process.env.LME_PROGRESS_FILE;
const { runOnce } = await import(${JSON.stringify(LME_EVAL)});
try {
  await runOnce(0, [], { repoRoot: ${JSON.stringify(REPO_ROOT)}, host: "http://127.0.0.1:1", log: () => {} });
} catch (err) {
  if (!(err instanceof StopAfterStartHarper)) throw err;
}
console.log("RESULT " + JSON.stringify(calls[0]?.serverEnv ?? null));
`,
    );
    expect(data).toEqual({ FLAIR_RETRIEVAL_MODE: "hybrid" });
  }, 120_000);

  test("longmemeval shared-store restart options carry the next arm's mode", async () => {
    const { sharedStoreRestartHarperOptions } = await import(LME_EVAL);
    const opts = sharedStoreRestartHarperOptions(REPO_ROOT, "vector-only", "/tmp/store");
    expect(opts.serverEnv).toEqual({ FLAIR_RETRIEVAL_MODE: "vector-only" });
    expect(opts.installDir).toBe("/tmp/store");
  });

  test("payload-ab start and installDir restart carry hybrid retrieval", async () => {
    const { payloadAbLaunchOptions } = await import(LME_LAUNCH_OPTIONS);
    const start = payloadAbLaunchOptions(REPO_ROOT);
    expect(start.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(start.installDir).toBeUndefined();
    const restart = payloadAbLaunchOptions(REPO_ROOT, "/tmp/store");
    expect(restart.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(restart.installDir).toBe("/tmp/store");
  });

  test("repro-canary carries the requested hybrid mode", async () => {
    const { reproCanaryLaunchOptions } = await import(LME_LAUNCH_OPTIONS);
    const base = { cwd: "/work", harperBinDir: "/work" };
    const off = reproCanaryLaunchOptions(base, false);
    expect(off.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "false" });
    const on = reproCanaryLaunchOptions(base, true, "/tmp/store");
    expect(on.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(on.installDir).toBe("/tmp/store");
  });

  test("recall-eval passes hybrid retrieval", async () => {
    const { recallEvalLaunchOptions } = await import(RECALL_EVAL_ENV);
    const opts = recallEvalLaunchOptions(REPO_ROOT);
    expect(opts.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
  });
});

describe("recall-harness harnessServerEnv", () => {
  test("passes the strategy flags and only a caller-resolved model path", async () => {
    const { harnessServerEnv } = await import(RECALL_HARNESS_ENV);
    const saved = {
      FLAIR_RETRIEVAL_MODE: process.env.FLAIR_RETRIEVAL_MODE,
      FLAIR_HYBRID_RETRIEVAL: process.env.FLAIR_HYBRID_RETRIEVAL,
      FLAIR_RECALL_HARNESS_FORCE_PREFIX: process.env.FLAIR_RECALL_HARNESS_FORCE_PREFIX,
      FLAIR_RECALL_HARNESS_MODEL_PATH: process.env.FLAIR_RECALL_HARNESS_MODEL_PATH,
    };
    process.env.FLAIR_RETRIEVAL_MODE = "decoy-inherited";
    process.env.FLAIR_HYBRID_RETRIEVAL = "decoy-inherited";
    process.env.FLAIR_RECALL_HARNESS_FORCE_PREFIX = "decoy-inherited";
    process.env.FLAIR_RECALL_HARNESS_MODEL_PATH = "/decoy/inherited.gguf";
    try {
      const inherited = {
        KEEP: "kept",
        FLAIR_RETRIEVAL_MODE: "decoy-inherited",
        FLAIR_HYBRID_RETRIEVAL: "decoy-inherited",
        FLAIR_RECALL_HARNESS_FORCE_PREFIX: "decoy-inherited",
        FLAIR_RECALL_HARNESS_MODEL_PATH: "/decoy/inherited.gguf",
      };

      const prefixesOn = buildHarperServerEnv(inherited, {
        serverEnv: harnessServerEnv({
          FLAIR_HYBRID_RETRIEVAL: "true",
          FLAIR_RECALL_HARNESS_FORCE_PREFIX: undefined,
        }),
      });
      expect(prefixesOn.KEEP).toBe("kept");
      expect(prefixesOn.FLAIR_HYBRID_RETRIEVAL).toBe("true");
      expect(prefixesOn).not.toHaveProperty("FLAIR_RECALL_HARNESS_FORCE_PREFIX");
      expect(prefixesOn).not.toHaveProperty("FLAIR_RECALL_HARNESS_MODEL_PATH");

      const prefixesOff = buildHarperServerEnv(inherited, {
        serverEnv: harnessServerEnv({
          FLAIR_HYBRID_RETRIEVAL: "false",
          FLAIR_RECALL_HARNESS_FORCE_PREFIX: "false",
        }),
      });
      expect(prefixesOff.FLAIR_HYBRID_RETRIEVAL).toBe("false");
      expect(prefixesOff.FLAIR_RECALL_HARNESS_FORCE_PREFIX).toBe("false");

      const withModel = buildHarperServerEnv(inherited, {
        serverEnv: harnessServerEnv({ FLAIR_HYBRID_RETRIEVAL: "true" }, "/resolved/model.gguf"),
      });
      expect(withModel.FLAIR_RECALL_HARNESS_MODEL_PATH).toBe("/resolved/model.gguf");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
