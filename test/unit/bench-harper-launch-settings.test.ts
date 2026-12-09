// The bench runners set FLAIR_* in their own process env before spawning
// Harper; startHarper drops inherited non-allowlisted `FLAIR_*` values
// (FLAIR_MODELS_DIR and non-FLAIR_* variables still pass). These tests replace
// startHarper with a recorder and drive the real runners to each launch site:
// ingest measureSetting; longmemeval per-arm runOnce, the shared-store initial
// start and both restarts (same-mode and mode-flip); payload-ab start and
// installDir restart; repro-canary both modes; recall-eval oneRun;
// recall-harness runOnce, runUsageRematch and both mixed-space-canary starts.
// A call site that stops forwarding its options fails here even though the
// builder's own test stays green.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildHarperServerEnv } from "../helpers/harper-lifecycle.js";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const url = (...parts: string[]) => pathToFileURL(join(REPO_ROOT, ...parts)).href;
const HELPER = url("test", "helpers", "harper-lifecycle.ts");
const LIB = url("packages", "flair-bench", "lib", "index.ts");
const OLLAMA = url("test", "bench", "longmemeval", "ollama.ts");
const LME_DATASET = url("test", "bench", "longmemeval", "dataset.ts");
const EVIDENCE = url("test", "bench", "longmemeval", "evidence-coverage.ts");
const GIT_COMMIT = url("test", "bench", "git-commit.ts");
const INGEST_MEASURE = url("test", "bench", "ingest-throughput", "measure.ts");
const LME_EVAL = url("test", "bench", "longmemeval", "eval.ts");
const LME_PAYLOAD_AB = url("test", "bench", "longmemeval", "payload-ab.ts");
const LME_REPRO = url("test", "bench", "longmemeval", "repro-canary.ts");
const RECALL_EVAL_RUN = url("test", "bench", "recall-eval", "run.ts");
const RECALL_HARNESS_RUN = url("test", "bench", "recall-harness", "run.ts");

const scratch = mkdtempSync(join(tmpdir(), "flair-bench-launch-"));
let dirNo = 0;
/** A fresh installDir under the scratch root; runners that own it may remove it. */
function fakeDir(): string {
  const d = join(scratch, `install-${dirNo++}`);
  mkdirSync(d, { recursive: true });
  return d;
}

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

interface ChildResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run a recorder script in a fresh Bun process. `mock.module` replaces a
 *  module for the whole process, so a child keeps it out of the other unit
 *  files. `env` values override the inherited environment. */
function runChild(name: string, source: string, env: Record<string, string> = {}): ChildResult {
  const path = join(scratch, `${name}.ts`);
  writeFileSync(path, source);
  const childEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of ["LME_ARMS", "LME_RESUME", "LME_RECORDS_JSONL", "LME_PROGRESS_FILE", "LME_FLAIR_PKG_DIR", "LME_HARPER_BIN_DIR"]) {
    delete childEnv[key];
  }
  Object.assign(childEnv, env);
  const out = spawnSync(process.execPath, [path], {
    encoding: "utf8",
    timeout: 120_000,
    env: childEnv as NodeJS.ProcessEnv,
  });
  return { status: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

interface LaunchCall {
  serverEnv: Record<string, string> | null;
  installDir: string | null;
  cwd: string | null;
  harperBinDir: string | null;
}

/** A recorder that captures every startHarper options object and either throws
 *  on the Nth call (leaving earlier calls to return a fake instance) or on
 *  every call. Network-free: the returned fake is only used to reach a restart
 *  before the next recorded call throws. */
function recorder(stop: "always" | number): string {
  const stopLine = stop === "always" ? `throw new Stop("recorded");` : `if (n === ${stop}) throw new Stop("recorded");`;
  return `
import { mock } from "bun:test";
const HELPER = ${JSON.stringify(HELPER)};
const real = await import(HELPER);
const calls: any[] = [];
let n = 0;
class Stop extends Error {}
const FAKE_DIR = process.env.FAKE_DIR!;
const fake = (opts: any) => ({
  installDir: opts && opts.installDir ? opts.installDir : FAKE_DIR,
  httpURL: "http://127.0.0.1:1",
  opsURL: "http://127.0.0.1:1/",
  admin: { username: "u", password: "p" },
});
mock.module(HELPER, () => ({
  ...real,
  startHarper: async (opts: any) => {
    calls.push(opts);
    n += 1;
    ${stopLine}
    return fake(opts);
  },
  stopHarper: async () => {},
  stopHarpers: async () => {},
}));
const summarize = (): LaunchCall[] => calls.map((c) => ({
  serverEnv: c.serverEnv ?? null,
  installDir: c.installDir ?? null,
  cwd: c.cwd ?? null,
  harperBinDir: c.harperBinDir ?? null,
}));
const emit = () => console.log("RESULT " + JSON.stringify(summarize()));
`;
}

/** Mock the flair-bench client: no network, no sockets. */
function libMock(): string {
  return `
const lib = await import(${JSON.stringify(LIB)});
mock.module(${JSON.stringify(LIB)}, () => ({
  ...lib,
  mkAgent: (id: string) => ({ id, publicKey: "pk", secretKey: new Uint8Array(64) }),
  registerAgent: async () => {},
  ingestSessionHistory: async () => ({ written: 0, elapsedMs: 0 }),
  retrieveContext: async () => ({ items: [], rankedIds: [], legs: { bm25: [], hnsw: [], fused: [] } }),
  adminOp: async () => ({ ok: true, status: 200, json: async () => [{ id: "x", embeddingModel: "m" }], text: async () => "" }),
  signedFetch: async () => ({ ok: false, status: 500, json: async () => null, text: async () => "" }),
  runRecallEval: async () => ({ aggregate: { recallAt1: 1, recallAt5: 1, recallAt10: 1, ndcgAt10: 1, mrr: 1 }, ingest: { elapsedMs: 0, syntheticTimestamps: false }, retrievalLatencyMeanMs: 0 }),
  LABELLED_QUERIES: [],
}));
`;
}

/** Mock the LongMemEval dataset: one neutral entry, no sessions, no gold ids. */
function datasetMock(): string {
  return `
const ds = await import(${JSON.stringify(LME_DATASET)});
const ENTRY = { question_id: "q-neutral", question: "Q?", question_date: "2020-01-01", question_type: "single-session-preference", answer: "A", haystack_sessions: [] };
mock.module(${JSON.stringify(LME_DATASET)}, () => ({
  ...ds,
  loadDataset: () => [ENTRY],
  selectAbilitySlice: () => [ENTRY],
  goldEvidenceFor: () => ({ answerEventIds: [], sessionEventIds: [], unresolvedSessionIds: [] }),
  entryToSessions: () => [],
  toSessionHistories: () => [],
  abilityOf: () => "single-session-preference",
}));
`;
}

function ollamaMock(): string {
  return `
const ollama = await import(${JSON.stringify(OLLAMA)});
mock.module(${JSON.stringify(OLLAMA)}, () => ({
  ...ollama,
  pingOllama: async () => [],
  assertModelPinned: async () => ({ actualDigest: "d" }),
  generate: async () => ({ response: "A", promptTokens: 1, latencyMs: 1 }),
}));
`;
}

function evidenceMock(): string {
  return `
const ev = await import(${JSON.stringify(EVIDENCE)});
mock.module(${JSON.stringify(EVIDENCE)}, () => ({ ...ev, measureEvidenceCoverage: () => ({}) }));
`;
}

function gitMock(): string {
  return `
const git = await import(${JSON.stringify(GIT_COMMIT)});
mock.module(${JSON.stringify(GIT_COMMIT)}, () => ({
  ...git,
  resolveBenchGitCommit: () => "a".repeat(40),
  assertBenchGitCommit: (c: string) => c,
}));
`;
}

function resultOf(name: string, source: string, env: Record<string, string> = {}): LaunchCall[] {
  const out = runChild(name, source, env);
  expect(out.status, out.stderr).toBe(0);
  const line = out.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  expect(line).toBeDefined();
  return JSON.parse(line!.slice("RESULT ".length)) as LaunchCall[];
}

describe("bench launch settings", () => {
  test("ingest-throughput measureSetting passes the cell's threads and gpu layers", () => {
    const calls = resultOf(
      "ingest",
      `${recorder("always")}
const { measureSetting } = await import(${JSON.stringify(INGEST_MEASURE)});
const opts = { repoRoot: ${JSON.stringify(REPO_ROOT)}, concurrency: 1, log: () => {} };
const run = async (cell: any) => {
  try { await measureSetting([], cell, opts); } catch (err) { if (!(err instanceof Stop)) throw err; }
};
await run({ threads: 3, gpuLayers: 0 });
await run({ threads: "default", gpuLayers: 0 });
emit();
`,
      { FAKE_DIR: fakeDir() },
    );
    expect(calls[0]?.serverEnv).toEqual({ FLAIR_EMBED_THREADS: "3", FLAIR_EMBED_GPU_LAYERS: "0" });
    expect(calls[1]?.serverEnv).toEqual({ FLAIR_EMBED_GPU_LAYERS: "0" });
  }, 120_000);

  test("longmemeval per-arm runner passes the arm's retrieval mode", () => {
    const calls = resultOf(
      "lme-per-arm",
      `${recorder("always")}
process.env.LME_ARMS = "flair";
const { runOnce } = await import(${JSON.stringify(LME_EVAL)});
const entry = { question_id: "q-neutral", question: "Q?", question_date: "2020-01-01", question_type: "single-session-preference", answer: "A", haystack_sessions: [] };
try {
  await runOnce(0, [entry], { repoRoot: ${JSON.stringify(REPO_ROOT)}, host: "http://127.0.0.1:1", log: () => {} });
} catch (err) {
  if (!(err instanceof Stop)) throw err;
}
emit();
`,
      { FAKE_DIR: fakeDir() },
    );
    expect(calls[0]?.serverEnv).toEqual({ FLAIR_RETRIEVAL_MODE: "hybrid" });
  }, 120_000);

  test("longmemeval shared-store initial start and same-mode restart carry the mode and installDir", () => {
    const fake = fakeDir();
    const calls = resultOf(
      "lme-shared-restart-same-mode",
      `${recorder(2)}
${libMock()}
${datasetMock()}
${ollamaMock()}
${evidenceMock()}
process.env.LME_ARMS = "flair,vector-only";
let clock = Date.now();
Date.now = () => (clock += 200_000); // force the readiness poll to time out at once
const { runOnce } = await import(${JSON.stringify(LME_EVAL)});
const entry = { question_id: "q-neutral", question: "Q?", question_date: "2020-01-01", question_type: "single-session-preference", answer: "A", haystack_sessions: [] };
try {
  await runOnce(0, [entry], { repoRoot: ${JSON.stringify(REPO_ROOT)}, host: "http://127.0.0.1:1", log: () => {} });
} catch (err) {
  if (!(err instanceof Stop)) throw err;
}
emit();
`,
      { FAKE_DIR: fake },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.serverEnv).toEqual({ FLAIR_RETRIEVAL_MODE: "hybrid" });
    expect(calls[0]?.installDir).toBeNull();
    expect(calls[1]?.serverEnv).toEqual({ FLAIR_RETRIEVAL_MODE: "hybrid" });
    expect(calls[1]?.installDir).toBe(fake);
  }, 120_000);

  test("longmemeval shared-store mode-flip restart carries the next arm's mode and installDir", () => {
    const fake = fakeDir();
    const calls = resultOf(
      "lme-shared-mode-flip",
      `${recorder(2)}
${libMock()}
${datasetMock()}
${ollamaMock()}
${evidenceMock()}
process.env.LME_ARMS = "flair,vector-only";
const { runOnce } = await import(${JSON.stringify(LME_EVAL)});
const entry = { question_id: "q-neutral", question: "Q?", question_date: "2020-01-01", question_type: "single-session-preference", answer: "A", haystack_sessions: [] };
try {
  await runOnce(0, [entry], { repoRoot: ${JSON.stringify(REPO_ROOT)}, host: "http://127.0.0.1:1", log: () => {} });
} catch (err) {
  if (!(err instanceof Stop)) throw err;
}
emit();
`,
      { FAKE_DIR: fake },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.serverEnv).toEqual({ FLAIR_RETRIEVAL_MODE: "hybrid" });
    expect(calls[0]?.installDir).toBeNull();
    expect(calls[1]?.serverEnv).toEqual({ FLAIR_RETRIEVAL_MODE: "vector-only" });
    expect(calls[1]?.installDir).toBe(fake);
  }, 120_000);

  test("payload-ab start and installDir restart carry hybrid retrieval", () => {
    const fake = fakeDir();
    const calls = resultOf(
      "payload-ab",
      `${recorder(2)}
${libMock()}
${datasetMock()}
${ollamaMock()}
${gitMock()}
process.argv = [process.execPath, "payload-ab.ts", "--dataset", "/nonexistent/dataset.json"];
let clock = Date.now();
Date.now = () => (clock += 200_000); // one readiness timeout reaches the restart
const { main } = await import(${JSON.stringify(LME_PAYLOAD_AB)});
try {
  await main();
} catch (err) {
  if (!(err instanceof Stop)) throw err;
}
emit();
`,
      { FAKE_DIR: fake },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(calls[0]?.installDir).toBeNull();
    expect(calls[1]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(calls[1]?.installDir).toBe(fake);
  }, 120_000);

  test("repro-canary testMode carries both hybrid values", () => {
    const fake = fakeDir();
    const calls = resultOf(
      "repro-canary",
      `${recorder("always")}
${libMock()}
${datasetMock()}
const { testMode } = await import(${JSON.stringify(LME_REPRO)});
const entry = { question_id: "q-neutral", question: "Q?", question_date: "2020-01-01", question_type: "single-session-preference", answer: "A", haystack_sessions: [] };
try { await testMode(entry, false); } catch (err) { if (!(err instanceof Stop)) throw err; }
try { await testMode(entry, true, process.env.FAKE_DIR!); } catch (err) { if (!(err instanceof Stop)) throw err; }
emit();
`,
      { FAKE_DIR: fake },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "false" });
    expect(calls[0]?.installDir).toBeNull();
    expect(calls[1]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(calls[1]?.installDir).toBe(fake);
  }, 120_000);

  test("recall-eval oneRun passes hybrid retrieval", () => {
    const calls = resultOf(
      "recall-eval",
      `${recorder("always")}
${libMock()}
const { oneRun } = await import(${JSON.stringify(RECALL_EVAL_RUN)});
try { await oneRun(1); } catch (err) { if (!(err instanceof Stop)) throw err; }
emit();
`,
      { FAKE_DIR: fakeDir() },
    );
    expect(calls[0]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(calls[0]?.cwd).toBe(REPO_ROOT);
    expect(calls[0]?.harperBinDir).toBe(REPO_ROOT);
  }, 120_000);
});

describe("recall-harness launch paths", () => {
  test("runOnce and runUsageRematch carry their strategy flags and the resolved model path", () => {
    const model = join(fakeDir(), "model.gguf");
    writeFileSync(model, "model");
    const calls = resultOf(
      "recall-harness-run-once",
      `${recorder("always")}
process.argv = [process.execPath, "run.ts", "--model-file", ${JSON.stringify(model)}];
const { runOnce, runUsageRematch } = await import(${JSON.stringify(RECALL_HARNESS_RUN)});
try { await runOnce(true, true, 1, 1); } catch (err) { if (!(err instanceof Stop)) throw err; }
try { await runOnce(false, false, 1, 1); } catch (err) { if (!(err instanceof Stop)) throw err; }
try { await runUsageRematch(); } catch (err) { if (!(err instanceof Stop)) throw err; }
emit();
`,
      { FAKE_DIR: fakeDir() },
    );
    expect(calls).toHaveLength(3);
    expect(calls[0]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true", FLAIR_RECALL_HARNESS_MODEL_PATH: model });
    expect(calls[1]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "false", FLAIR_RECALL_HARNESS_FORCE_PREFIX: "false", FLAIR_RECALL_HARNESS_MODEL_PATH: model });
    expect(calls[2]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true", FLAIR_RECALL_HARNESS_MODEL_PATH: model });
  }, 120_000);

  test("runMixedSpaceCanary's both starts carry hybrid, the prefix flag and the resolved model path", () => {
    const fake = fakeDir();
    const model = join(fakeDir(), "model.gguf");
    writeFileSync(model, "model");
    const calls = resultOf(
      "recall-harness-canary",
      `${recorder(2)}
process.argv = [process.execPath, "run.ts", "--model-file", ${JSON.stringify(model)}];
globalThis.fetch = (async () => ({ ok: true, status: 200, text: async () => "", json: async () => [] })) as any;
const { runMixedSpaceCanary } = await import(${JSON.stringify(RECALL_HARNESS_RUN)});
try { await runMixedSpaceCanary(); } catch (err) { if (!(err instanceof Stop)) throw err; }
emit();
`,
      { FAKE_DIR: fake },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.serverEnv).toEqual({
      FLAIR_HYBRID_RETRIEVAL: "true",
      FLAIR_RECALL_HARNESS_FORCE_PREFIX: "false",
      FLAIR_RECALL_HARNESS_MODEL_PATH: model,
    });
    expect(calls[0]?.installDir).toBeNull();
    expect(calls[1]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true", FLAIR_RECALL_HARNESS_MODEL_PATH: model });
    expect(calls[1]?.installDir).toBe(fake);
  }, 120_000);

  test("an inherited model-path decoy without --model-file never reaches the harness launches", () => {
    const decoy = join(scratch, "inherited-decoy.gguf");
    const baseEnv = { FAKE_DIR: fakeDir(), FLAIR_RECALL_HARNESS_MODEL_PATH: decoy };
    const onceCalls = resultOf(
      "recall-harness-inherited-model",
      `${recorder("always")}
process.argv = [process.execPath, "run.ts"];
const { runOnce, runUsageRematch } = await import(${JSON.stringify(RECALL_HARNESS_RUN)});
try { await runOnce(true, true, 1, 1); } catch (err) { if (!(err instanceof Stop)) throw err; }
try { await runUsageRematch(); } catch (err) { if (!(err instanceof Stop)) throw err; }
emit();
`,
      baseEnv,
    );
    const canaryCalls = resultOf(
      "recall-harness-canary-inherited-model",
      `${recorder(2)}
process.argv = [process.execPath, "run.ts"];
globalThis.fetch = (async () => ({ ok: true, status: 200, text: async () => "", json: async () => [] })) as any;
const { runMixedSpaceCanary } = await import(${JSON.stringify(RECALL_HARNESS_RUN)});
try { await runMixedSpaceCanary(); } catch (err) { if (!(err instanceof Stop)) throw err; }
emit();
`,
      baseEnv,
    );
    expect(onceCalls).toHaveLength(2);
    expect(canaryCalls).toHaveLength(2);
    expect(onceCalls[0]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(onceCalls[1]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    expect(canaryCalls[0]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true", FLAIR_RECALL_HARNESS_FORCE_PREFIX: "false" });
    expect(canaryCalls[1]?.serverEnv).toEqual({ FLAIR_HYBRID_RETRIEVAL: "true" });
    for (const call of [...onceCalls, ...canaryCalls]) {
      expect(call.serverEnv).not.toHaveProperty("FLAIR_RECALL_HARNESS_MODEL_PATH");
      const merged = buildHarperServerEnv(
        { FLAIR_RECALL_HARNESS_MODEL_PATH: decoy, FLAIR_MODELS_DIR: "/models" },
        { serverEnv: call.serverEnv ?? {} },
      );
      expect(merged).not.toHaveProperty("FLAIR_RECALL_HARNESS_MODEL_PATH");
    }
  }, 120_000);

  test("a missing --model-file exits at module load and never launches Harper", () => {
    const missing = join(scratch, "does-not-exist.gguf");
    const out = runChild(
      "recall-harness-missing-model",
      `${recorder("always")}
process.argv = [process.execPath, "run.ts", "--model-file", ${JSON.stringify(missing)}];
await import(${JSON.stringify(RECALL_HARNESS_RUN)});
emit();
`,
      { FAKE_DIR: fakeDir() },
    );
    expect(out.status).toBe(2);
    expect(out.stderr).toContain(`FATAL: --model-file ${missing} does not exist.`);
    expect(out.stdout).not.toContain("RESULT ");
  }, 120_000);
});
