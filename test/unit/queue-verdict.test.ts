// The queue verdict's decide() table, plus the workflow wiring it depends on.

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { load as loadYaml } from "js-yaml";
import { decide, manifestNameMatches, WORKFLOW_PATH, type QueueRun, type QueueVerdictInput } from "../../scripts/ci/queue-verdict.mjs";

const ROOT = join(import.meta.dir, "..", "..");
const SHA = "6d3c26ba9243e1bdb446fd3165424be8efb6ae07";
const BEFORE = "b9ed577515717c8354c256acb566e059157b50ee";
const OTHER_SHA = "6d3c26ba00000000000000000000000000000000";
const REPO = "owner-a/repo-a";
const RUN_ID = 50946927811;

// The shape below is a real successful merge_group answer: the same display
// names and conclusions, with the repository and queue branch renamed and the
// integration shards of today.
const REAL_JOBS: Array<[string, string]> = [
  ["Launchd diagnostics redaction: fixture check", "success"],
  ["Darwin-gated unit tests", "success"],
  ["Integration Tests (shard 1/6)", "success"],
  ["Integration Tests (shard 2/6)", "success"],
  ["Integration Tests (shard 5/6)", "success"],
  ["CodeQL SAST", "success"],
  ["Integration Tests (shard 4/6)", "success"],
  ["Integration Tests (shard 6/6)", "success"],
  ["Unit Tests (node 22, shard 3)", "success"],
  ["Integration Tests (shard 3/6)", "success"],
  ["Build (shared dist)", "success"],
  ["Custody denial (root)", "success"],
  ["Integration Tests (heavy)", "success"],
  ["Unit Tests (node 26, shard 2)", "success"],
  ["Agent write serialization (Harper 5.4.6)", "success"],
  ["Doc/Code Lint: CLI spawn budgets", "success"],
  ["Unit Tests (node 22, shard 2)", "success"],
  ["Unit Tests (node 24, shard 1)", "success"],
  ["Unit Tests (node 24, shard 2)", "success"],
  ["Doc/Code Lint: implementation-term leaks", "success"],
  ["adk-flair Python tests", "success"],
  ["Semgrep SAST", "success"],
  ["Doc/Code Lint: docs-freshness gate", "success"],
  ["Unit Tests (node 22, shard 1)", "success"],
  ["Unit Tests (node 26, shard 1)", "success"],
  ["Type Check (node 22)", "success"],
  ["Type Check (strict)", "success"],
  ["Mutation Manifests", "success"],
  ["Install-weight budget", "success"],
  ["Agent write serialization (Harper 5.3.6)", "success"],
  ["Type Check (node 26)", "success"],
  ["Unit Tests (node 26, shard 3)", "success"],
  ["Upgrade from npm-stable", "success"],
  ["Unit Tests (node 24, shard 3)", "success"],
  ["MCP client wiring", "success"],
  ["Dependency Audit", "success"],
  ["Type Check (node 24)", "success"],
  ["First-publish preflight", "skipped"],
  ["launchd adopt-then-upgrade: changed-files gate", "skipped"],
  ["launchd adopt-then-upgrade (macOS, advisory)", "skipped"],
  ["Install-from-tarball smoke (node 22)", "success"],
  ["Dist ESM: require() + top-level await guard", "success"],
  ["Install-from-tarball smoke (node 26)", "success"],
  ["Install-from-tarball smoke (node 24)", "success"],
  ["Type Check", "success"],
  ["Install-from-tarball smoke", "success"],
  ["Unit Tests", "success"],
  ["Integration Tests", "success"],
];

const RUN: QueueRun = {
  id: RUN_ID,
  event: "merge_group",
  head_sha: SHA,
  path: WORKFLOW_PATH,
  repository: { full_name: REPO },
  head_branch: "gh-readonly-queue/main/pr-a-0123456789ab",
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
};

function realJobs() {
  return REAL_JOBS.map(([name, conclusion], index) => ({
    id: 900_000 + index,
    run_id: RUN_ID,
    name,
    conclusion,
    status: "completed",
  }));
}

function rerunOf(run: QueueRun) {
  return { ok: true, run_attempt: run.run_attempt, status: run.status, conclusion: run.conclusion };
}

function baseInput(): QueueVerdictInput {
  const manifest = JSON.parse(readFileSync(join(ROOT, ".github/queue-gated-jobs.json"), "utf8"));
  const jobs = realJobs();
  return {
    event: "push",
    ref: "refs/heads/main",
    sha: SHA,
    before: BEFORE,
    repository: REPO,
    manifest,
    version: { sha: { ok: true, version: "1.2.3" }, before: { ok: true, version: "1.2.3" } },
    runs: { ok: true, runs: [{ ...RUN }] },
    runsTotalCount: 1,
    jobs: {
      [String(RUN.id)]: {
        ok: true,
        jobs,
        totalCount: jobs.length,
        pages: [{ page: 1, totalCount: jobs.length }],
        rerun: rerunOf(RUN),
      },
    },
    firstParent: { ok: true, sha: BEFORE },
  };
}

function refused(input: ReturnType<typeof baseInput>) {
  return decide(input);
}

describe("queue-verdict decide()", () => {
  test("accepts a real successful queue answer", () => {
    const result = decide(baseInput());
    expect(result.passed).toBe(true);
    expect(result.runId).toBe(RUN.id);
  });

  test("accepts a queue run whose Mac job was skipped, and refuses one whose listed job was", () => {
    const withSkipped = (name: string) => {
      const input = baseInput();
      const job = input.jobs[String(RUN.id)].jobs!.find((entry) => entry.name === name);
      if (!job) throw new Error(`fixture drift: no job named ${name}`);
      job.conclusion = "skipped";
      return decide(input);
    };
    expect(withSkipped("Darwin-gated unit tests")).toMatchObject({ passed: true, runId: RUN.id });
    expect(withSkipped("Custody denial (root)")).toMatchObject({ passed: false, reason: "queue job Custody denial (root) concluded skipped" });
  });

  test("refuses a candidate run whose event is push", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, event: "push" };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("no completed successful merge_group run");
  });

  test("refuses a failed run", () => {
    const input = baseInput();
    const failed = { ...RUN, conclusion: "failure" };
    input.runs.runs![0] = failed;
    input.jobs[String(RUN.id)].rerun = rerunOf(failed);
    expect(refused(input).passed).toBe(false);
  });

  test("refuses an in-progress run", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, status: "in_progress", conclusion: null };
    expect(refused(input).passed).toBe(false);
  });

  test("refuses a run from another workflow path", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, path: ".github/workflows/other.yml" };
    expect(refused(input).passed).toBe(false);
  });

  test("accepts a path carrying an @ref suffix", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, path: `${WORKFLOW_PATH}@refs/heads/main` };
    expect(decide(input).passed).toBe(true);
  });

  test("refuses an 8-character sha", () => {
    const input = baseInput();
    input.sha = SHA.slice(0, 8);
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("not a full 40-character commit");
  });

  test("refuses a run on another commit", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, head_sha: OTHER_SHA };
    expect(refused(input).passed).toBe(false);
  });

  test("refuses a queue branch for another base branch", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, head_branch: "gh-readonly-queue/develop/pr-a-0123456789ab" };
    expect(refused(input).passed).toBe(false);
  });

  test("refuses a run owned by another repository", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, repository: { full_name: "owner-b/repo-b" } };
    expect(refused(input).passed).toBe(false);
  });

  test("refuses an empty run list", () => {
    const input = baseInput();
    input.runs = { ok: true, runs: [] };
    input.runsTotalCount = 0;
    expect(refused(input).passed).toBe(false);
  });

  test("refuses more than 100 runs", () => {
    const input = baseInput();
    input.runs = { ok: true, runs: Array.from({ length: 101 }, (_, i) => ({ ...RUN, id: 1000 + i })) };
    input.runsTotalCount = 101;
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("more than 100 merge_group runs");
  });

  test("refuses an HTTP 403 answer", () => {
    const input = baseInput();
    input.runs = { ok: false, reason: "HTTP 403 from GitHub API" };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("HTTP 403");
  });

  test("refuses a timeout", () => {
    const input = baseInput();
    input.runs = { ok: false, reason: "timeout waiting for GitHub API" };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("timeout");
  });

  test("refuses a malformed JSON answer", () => {
    const input = baseInput();
    input.runs = { ok: false, reason: "malformed JSON from GitHub API" };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("malformed JSON");
  });

  test("refuses when a manifest job did not run", () => {
    const input = baseInput();
    const data = input.jobs[String(RUN.id)];
    data.jobs = (data.jobs ?? []).filter((job) => job.name !== "MCP client wiring");
    data.totalCount = data.jobs.length;
    data.pages = [{ page: 1, totalCount: data.totalCount }];
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("manifest job mcp-client-wiring has 0 of 1 jobs");
  });

  test("refuses a manifest job the queue skipped", () => {
    const input = baseInput();
    const job = input.jobs[String(RUN.id)].jobs?.find((entry) => entry.name === "MCP client wiring");
    if (!job) throw new Error("fixture drift: MCP client wiring missing");
    job.conclusion = "skipped";
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("concluded skipped");
  });

  test("refuses when one matrix leg failed", () => {
    const input = baseInput();
    const job = input.jobs[String(RUN.id)].jobs?.find((entry) => entry.name === "Unit Tests (node 26, shard 3)");
    if (!job) throw new Error("fixture drift: matrix leg missing");
    job.conclusion = "failure";
    expect(refused(input).passed).toBe(false);
  });

  test("refuses when fewer jobs were collected than total_count", () => {
    const input = baseInput();
    const data = input.jobs[String(RUN.id)];
    data.totalCount = (data.jobs?.length ?? 0) + 1;
    data.pages = [{ page: 1, totalCount: data.totalCount }];
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("collected 48 of 49 jobs");
  });

  test("refuses a runs answer with no integer total_count", () => {
    const input = baseInput();
    input.runsTotalCount = undefined;
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("runs answer has no integer total_count");
  });

  test("refuses jobs pages that disagree on total_count", () => {
    const input = baseInput();
    const data = input.jobs[String(RUN.id)];
    data.pages = [
      { page: 1, totalCount: data.totalCount ?? 0 },
      { page: 2, totalCount: (data.totalCount ?? 0) + 1 },
    ];
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("on page 2");
  });

  test("refuses a jobs answer with no integer total_count", () => {
    const input = baseInput();
    delete input.jobs[String(RUN.id)].totalCount;
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("has no integer total_count");
  });

  test("refuses a run that is still in progress even when it reports success", () => {
    const input = baseInput();
    const running = { ...RUN, status: "in_progress", conclusion: "success" };
    input.runs.runs![0] = running;
    input.jobs[String(RUN.id)].rerun = rerunOf(running);
    expect(refused(input).passed).toBe(false);
  });

  test("refuses when the runs answer's total_count exceeds the 100-run page", () => {
    const input = baseInput();
    input.runs = { ok: true, runs: Array.from({ length: 100 }, (_, i) => ({ ...RUN, id: 1000 + i })) };
    input.runsTotalCount = 101;
    expect(refused(input).passed).toBe(false);
  });

  test("refuses one returned run when total_count says two", () => {
    const input = baseInput();
    input.runsTotalCount = 2;
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("collected 1 of 2 merge_group runs");
  });

  test("one verified run is enough, whichever place an unreadable run has", () => {
    const unreadable = { ...RUN, id: RUN_ID + 1 };
    for (const runs of [[unreadable, RUN], [RUN, unreadable]]) {
      const input = baseInput();
      input.runs = { ok: true, runs };
      input.runsTotalCount = 2;
      input.jobs[String(unreadable.id)] = { ok: false, reason: "HTTP 502 from GitHub API" };
      const result = decide(input);
      expect([result.passed, result.runId]).toEqual([true, RUN_ID]);
    }
  });

  test("refuses a job whose run_id is another run", () => {
    const input = baseInput();
    const job = input.jobs[String(RUN.id)].jobs?.[0];
    if (!job) throw new Error("fixture drift: no jobs");
    job.run_id = RUN_ID + 1;
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("reports run");
  });

  test("refuses a job with no numeric id", () => {
    const input = baseInput();
    const job = input.jobs[String(RUN.id)].jobs?.[0];
    if (!job) throw new Error("fixture drift: no jobs");
    job.id = undefined;
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("has no numeric id");
  });

  test("refuses a duplicated job id", () => {
    const input = baseInput();
    const list = input.jobs[String(RUN.id)].jobs ?? [];
    const first = list[0];
    const second = list[1];
    if (!first || !second) throw new Error("fixture drift: fewer than two jobs");
    second.id = first.id;
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("appears twice");
  });

  test.each([
    ["run_attempt", 2],
    ["status", "in_progress"],
    ["conclusion", "failure"],
  ])("refuses when only the run's %s changed between the two reads", (field, value) => {
    const input = baseInput();
    input.jobs[String(RUN.id)].rerun = { ...rerunOf(RUN), [field]: value };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("changed between the two reads");
  });

  test("refuses when the run cannot be re-read", () => {
    const input = baseInput();
    input.jobs[String(RUN.id)].rerun = { ok: false, reason: "HTTP 403 from GitHub API" };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("could not be re-read");
  });

  test("refuses a manifest that is an array, empty or wrongly shaped", () => {
    for (const manifest of [
      [{ name: "MCP client wiring", legs: 1 }],
      {},
      { "mcp-client-wiring": "MCP client wiring" },
      { "mcp-client-wiring": { name: "MCP client wiring" } },
      { "mcp-client-wiring": { name: "", legs: 1 } },
      { "mcp-client-wiring": { name: "MCP client wiring", legs: 0 } },
    ]) {
      const input = baseInput();
      input.manifest = manifest as never;
      expect(refused(input).passed).toBe(false);
    }
  });

  test("refuses an entry with zero legs that no job matches", () => {
    const input = baseInput();
    (input.manifest as Record<string, unknown>).extra = { name: "No such job", legs: 0 };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("manifest entry extra has no positive integer legs");
  });

  test("refuses two matrix legs with one display name and different ids", () => {
    const input = baseInput();
    const job = input.jobs[String(RUN.id)].jobs?.find((entry) => entry.name === "Unit Tests (node 24, shard 2)");
    if (!job) throw new Error("fixture drift: matrix leg missing");
    job.name = "Unit Tests (node 24, shard 1)";
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("manifest job test-unit matched a repeated display name");
  });

  test("refuses one matrix leg too many", () => {
    const input = baseInput();
    const data = input.jobs[String(RUN.id)];
    const jobs = [...(data.jobs ?? []), { id: 999_999, run_id: RUN_ID, name: "Unit Tests (node 28, shard 1)", conclusion: "success" }];
    data.jobs = jobs;
    data.totalCount = jobs.length;
    data.pages = [{ page: 1, totalCount: jobs.length }];
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("manifest job test-unit has 10 of 9 jobs");
  });

  test("refuses a summary job missing while its matrix legs are all there", () => {
    const input = baseInput();
    const data = input.jobs[String(RUN.id)];
    data.jobs = (data.jobs ?? []).filter((job) => job.name !== "Unit Tests");
    data.totalCount = data.jobs.length;
    data.pages = [{ page: 1, totalCount: data.totalCount }];
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("manifest job test-unit-gate has 0 of 1 jobs");
  });

  test("refuses a matrix job with one leg missing", () => {
    const input = baseInput();
    const data = input.jobs[String(RUN.id)];
    data.jobs = (data.jobs ?? []).filter((job) => job.name !== "Unit Tests (node 24, shard 2)");
    data.totalCount = data.jobs.length;
    data.pages = [{ page: 1, totalCount: data.totalCount }];
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("manifest job test-unit has 8 of 9 jobs");
  });

  test("refuses an event that is not a push", () => {
    const input = baseInput();
    input.event = "pull_request";
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("is not push");
  });

  test("refuses a ref that is not refs/heads/main", () => {
    const input = baseInput();
    input.ref = "refs/heads/release/v1.2.3";
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("is not refs/heads/main");
  });

  test("refuses when package.json is unreadable at the pushed sha", () => {
    const input = baseInput();
    input.version = {
      sha: { ok: false, reason: "git show exited 128" },
      before: { ok: true, version: "1.2.3" },
    };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("cannot read package.json");
  });

  test("refuses a before that is not a full 40-character commit", () => {
    const input = baseInput();
    input.before = BEFORE.slice(0, 12);
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("is not a full 40-character commit");
  });

  test("refuses a before that is not the pushed commit's first parent", () => {
    const input = baseInput();
    input.firstParent = { ok: true, sha: OTHER_SHA };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("is not the first parent");
  });

  test("refuses when the first parent cannot be read", () => {
    const input = baseInput();
    input.firstParent = { ok: false, reason: "git rev-parse exited 128" };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("cannot read the first parent");
  });

  test("refuses when package.json's version changed", () => {
    const input = baseInput();
    input.version = { sha: { ok: true, version: "1.2.4" }, before: { ok: true, version: "1.2.3" } };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("package.json version changed");
  });

  test("refuses when the before version is unreadable", () => {
    const input = baseInput();
    input.version = {
      sha: { ok: true, version: "1.2.3" },
      before: { ok: false, reason: "git show exited 128" },
    };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("cannot read package.json at before");
  });
});

const GATED = [
  "build",
  "redaction-fixtures",
  "test-unit",
  "custody-denial-root",
  "test-integration",
  "test-mutations",
  "agent-write-serialization",
  "test-integration-heavy",
  "adk-flair-python",
  "pack-smoke",
  "mcp-client-wiring",
  "install-weight",
  "upgrade-smoke",
  "typecheck",
  "typecheck-strict",
  "cli-spawn-budgets",
  "dist-esm-guard",
  "test-unit-gate",
  "test-integration-gate",
  "pack-smoke-gate",
  "typecheck-gate",
];
const KEPT = [
  "audit",
  "sast-semgrep",
  "sast-codeql",
  "doclint",
  "docs-freshness",
  "launchd-adopt-upgrade-darwin",
  "test-darwin-gated",
];
const CANNOT_RUN_ON_PUSH = ["first-publish-preflight", "launchd-lane-changes"];
const NEW = ["queue-verdict", "push-caches"];

const LEAF = "${{ !cancelled() && needs.queue-verdict.outputs.passed != 'true' }}";
const WITH_BUILD =
  "${{ !cancelled() && needs.build.result == 'success' && needs.queue-verdict.outputs.passed != 'true' }}";
const GATE = "${{ always() && needs.queue-verdict.outputs.passed != 'true' }}";

const EXTRA_NEEDS: Record<string, string[]> = {
  "pack-smoke": ["build"],
  "dist-esm-guard": ["build"],
  "test-unit-gate": ["test-unit", "test-darwin-gated", "custody-denial-root", "launchd-lane-changes"],
  "test-integration-gate": ["test-integration", "test-mutations", "agent-write-serialization"],
  "pack-smoke-gate": ["pack-smoke"],
  "typecheck-gate": ["typecheck"],
};

function needsOf(job: { needs?: unknown }): string[] {
  if (job?.needs === undefined) return [];
  return Array.isArray(job.needs) ? (job.needs as string[]) : [job.needs as string];
}

function step(job: { steps?: Array<Record<string, any>> }, name: string): any {
  return (job.steps ?? []).find((entry) => entry.name === name);
}

describe("queue-gated jobs in test.yml", () => {
  const workflow = loadYaml(readFileSync(join(ROOT, ".github/workflows/test.yml"), "utf8")) as {
    jobs: Record<string, Record<string, any>>;
  };
  const jobs = workflow.jobs;
  const manifest = JSON.parse(readFileSync(join(ROOT, ".github/queue-gated-jobs.json"), "utf8"));

  test("every job is in exactly one group", () => {
    const seen = new Map<string, number>();
    for (const group of [GATED, KEPT, CANNOT_RUN_ON_PUSH, NEW]) {
      for (const id of group) seen.set(id, (seen.get(id) ?? 0) + 1);
    }
    for (const [id, count] of seen) expect([id, count]).toEqual([id, 1]);
    expect([...seen.keys()].sort()).toEqual(Object.keys(jobs).sort());
  });

  test("the manifest is the gated group, without the Mac job", () => {
    expect(Object.keys(manifest).sort()).toEqual([...GATED].sort());
    expect(Object.keys(manifest)).toHaveLength(21);
    expect(Object.keys(manifest)).not.toContain("test-darwin-gated");
  });

  test("every gated job carries its condition and queue-verdict in needs", () => {
    for (const id of GATED) {
      const expected =
        id === "pack-smoke" || id === "dist-esm-guard"
          ? WITH_BUILD
          : id.endsWith("-gate")
            ? GATE
            : LEAF;
      expect([id, jobs[id].if]).toEqual([id, expected]);
      const needs = needsOf(jobs[id]);
      expect([id, needs.filter((entry) => entry === "queue-verdict").length]).toEqual([id, 1]);
      expect([id, needs.slice().sort()]).toEqual([id, ["queue-verdict", ...(EXTRA_NEEDS[id] ?? [])].sort()]);
    }
  });

  test("no gated job has an event, ref or path condition, or success()", () => {
    for (const id of GATED) {
      const condition = String(jobs[id].if);
      expect([id, /\bevent_name\b|\bgithub\.ref\b|\bpaths\b/.test(condition)]).toEqual([id, false]);
      expect([id, condition.includes("success()")]).toEqual([id, false]);
    }
  });

  test("manifest names match the workflow's display names", () => {
    for (const [id, entry] of Object.entries(manifest) as Array<[string, { name: string; legs: number }]>) {
      const display = String(jobs[id].name);
      if (display.includes("${{")) {
        expect([id, entry.name]).toEqual([id, display.slice(0, display.indexOf("${{"))]);
        for (const other of Object.keys(jobs)) {
          if (other === id) continue;
          expect([id, other, String(jobs[other].name).startsWith(entry.name)]).toEqual([id, other, false]);
        }
      } else {
        expect([id, entry.name]).toEqual([id, display]);
      }
    }
  });

  // The three Node matrices are shortened on pull requests only. A queue run and a
  // push select the same full list, so the manifest can use its size as the required
  // count of distinct successful matching names.
  const FULL_NODE_LIST = ["22", "24", "26"];
  const SHORT_ON_PULL_REQUESTS: Record<string, string> = {
    "test-unit":
      `\${{ github.event_name == 'pull_request' && fromJSON('["22"]') || fromJSON('["22", "24", "26"]') }}`,
    "pack-smoke":
      `\${{ github.event_name == 'pull_request' && !startsWith(github.head_ref, 'release/v') && fromJSON('["22"]') || fromJSON('["22", "24", "26"]') }}`,
    typecheck:
      `\${{ github.event_name == 'pull_request' && !startsWith(github.head_ref, 'release/v') && fromJSON('["22"]') || fromJSON('["22", "24", "26"]') }}`,
  };

  test("each manifest leg count is the size of the matrix a queue run and a push get", () => {
    for (const [id, entry] of Object.entries(manifest) as Array<[string, { name: string; legs: number }]>) {
      const matrix = (jobs[id].strategy?.matrix ?? {}) as Record<string, unknown>;
      let size = 1;
      for (const [axis, values] of Object.entries(matrix)) {
        expect([id, axis, axis === "include" || axis === "exclude"]).toEqual([id, axis, false]);
        const list = axis === "node-version" && values === SHORT_ON_PULL_REQUESTS[id] ? FULL_NODE_LIST : values;
        expect([id, axis, Array.isArray(list)]).toEqual([id, axis, true]);
        size *= (list as unknown[]).length;
      }
      expect([id, entry.legs]).toEqual([id, size]);
    }
  });

  test("no other part of a gated job's strategy varies with a github expression", () => {
    for (const id of GATED) {
      const strategy = structuredClone(jobs[id].strategy ?? {});
      if (id in SHORT_ON_PULL_REQUESTS) {
        expect([id, strategy.matrix["node-version"]]).toEqual([id, SHORT_ON_PULL_REQUESTS[id]]);
        delete strategy.matrix["node-version"];
      }
      expect([id, JSON.stringify(strategy).includes("github.")]).toEqual([id, false]);
    }
  });

  test("queue-verdict runs only on a push to main, with read-only scope", () => {
    const job = jobs["queue-verdict"];
    expect(job.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(job["timeout-minutes"]).toBe(3);
    expect(job.permissions).toEqual({ actions: "read", contents: "read" });
    expect(job.outputs).toEqual({ passed: "${{ steps.verdict.outputs.passed }}" });
    expect(job.steps.filter((entry: Record<string, unknown>) => entry.run).length).toBe(1);
    const checkout = job.steps.find((entry: Record<string, unknown>) =>
      String(entry.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(/^actions\/checkout@[0-9a-f]{40}$/.test(String(checkout?.uses))).toBe(true);
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(Number(checkout?.with?.["fetch-depth"])).toBeGreaterThanOrEqual(2);
  });

  test("push-caches runs only when the verdict passed and fills the PR caches", () => {
    const job = jobs["push-caches"];
    expect(needsOf(job)).toContain("queue-verdict");
    expect(job.if).toBe("needs.queue-verdict.outputs.passed == 'true'");
    for (const [name, source] of [
      ["Cache bun install", jobs.build],
      ["Cache node_modules", jobs.build],
      ["Cache Playwright browsers", jobs["test-integration"]],
    ] as Array<[string, Record<string, any>]>) {
      const filled = step(job, name);
      const used = step(source, name);
      expect([name, filled?.with?.key]).toEqual([name, used?.with?.key]);
      expect([name, filled?.with?.path]).toEqual([name, used?.with?.path]);
    }
  });

  test("push-caches has these exact steps, on the runner of the jobs that read the caches", () => {
    expect(jobs["push-caches"]["runs-on"]).toBe("ubuntu-24.04");
    expect(jobs.build["runs-on"]).toBe("ubuntu-24.04");
    expect(jobs["test-integration"]["runs-on"]).toBe("ubuntu-24.04");
    expect(jobs["push-caches"].steps).toEqual([
      {
        uses: "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683",
      },
      {
        uses: "oven-sh/setup-bun@735343b667d3e6f658f44d0eca948eb6282f2b76",
        with: {
          "bun-version": "1.4.5",
        },
      },
      {
        uses: "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
        with: {
          "node-version": "22",
        },
      },
      {
        name: "Cache bun install",
        id: "cache-bun",
        uses: "actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830",
        with: {
          path: "~/.bun/install/cache",
          key: "bun-cache-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
          "restore-keys": "bun-cache-${{ runner.os }}-\n",
        },
      },
      {
        name: "Cache node_modules",
        id: "cache-node-modules",
        uses: "actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830",
        with: {
          path: "node_modules\n" +
            "packages/*/node_modules\n",
          key: "node-modules-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
          "restore-keys": "node-modules-${{ runner.os }}-\n",
        },
      },
      {
        name: "Resolve Playwright version (browser cache key)",
        id: "playwright-version",
        run: "VER=$(node -p \"require('./package.json').devDependencies['@playwright/test']\")\n" +
          "case \"$VER\" in\n" +
          "  [0-9]*) : ;;\n" +
          "  *) echo \"::error::@playwright/test is '$VER' in package.json — not an exact version pin\"; exit 1 ;;\n" +
          "esac\n" +
          "echo \"version=$VER\" >> \"$GITHUB_OUTPUT\"\n",
      },
      {
        name: "Cache Playwright browsers",
        id: "cache-playwright",
        uses: "actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830",
        with: {
          path: "~/.cache/ms-playwright",
          key: "playwright-browsers-${{ runner.os }}-${{ steps.playwright-version.outputs.version }}",
        },
      },
      {
        name: "Fill bun and node_modules caches on a miss",
        if: "steps.cache-bun.outputs.cache-hit != 'true' || steps.cache-node-modules.outputs.cache-hit != 'true'",
        run: "bun install --frozen-lockfile",
      },
      {
        name: "Fill the Playwright browser cache on a miss",
        if: "steps.cache-playwright.outputs.cache-hit != 'true'",
        run: "bunx playwright install chromium",
      },
    ]);
  });
});

// The jobs outside the manifest and their own conditions. queue-verdict and
// push-caches are new; the others are as they were before the verdict.
const NOT_GATED: Record<string, { if?: string; needs?: unknown }> = {
  audit: {},
  "sast-semgrep": {},
  "sast-codeql": {},
  doclint: {},
  "docs-freshness": {},
  "launchd-adopt-upgrade-darwin": {
    if: "${{ always() && github.event_name != 'merge_group' && (github.event_name != 'pull_request' || needs.launchd-lane-changes.outputs.run == 'true') }}",
    needs: ["launchd-lane-changes"],
  },
  "test-darwin-gated": {
    if: "${{ !cancelled() && github.event_name != 'merge_group' && (github.event_name != 'pull_request' || needs.launchd-lane-changes.outputs.mac_tests != 'main') }}",
    needs: ["launchd-lane-changes"],
  },
  "first-publish-preflight": { if: "startsWith(github.head_ref, 'release/v')" },
  "launchd-lane-changes": { if: "github.event_name == 'pull_request'" },
  "queue-verdict": { if: "github.event_name == 'push' && github.ref == 'refs/heads/main'" },
  "push-caches": { if: "needs.queue-verdict.outputs.passed == 'true'", needs: "queue-verdict" },
};

describe("test.yml wiring outside the gated group", () => {
  const workflow = loadYaml(readFileSync(join(ROOT, ".github/workflows/test.yml"), "utf8")) as {
    on: Record<string, unknown>;
    jobs: Record<string, Record<string, any>>;
  };
  const jobs = workflow.jobs;

  test("the triggers still include pull_request, push to main, merge_group and workflow_dispatch", () => {
    expect(workflow.on.push).toEqual({ branches: ["main"] });
    expect(workflow.on.pull_request).toEqual({ branches: ["main"] });
    expect(workflow.on.merge_group).toEqual({ types: ["checks_requested"] });
    expect(Object.keys(workflow.on.workflow_dispatch as object)).toEqual(["inputs"]);
  });

  test("the queue-verdict step is this command, id and token line", () => {
    const verdict = (jobs["queue-verdict"].steps ?? []).find(
      (entry: Record<string, unknown>) => entry.id === "verdict",
    );
    expect(verdict).toEqual({
      name: "Decide whether the queue already passed this commit",
      id: "verdict",
      run: "node scripts/ci/queue-verdict.mjs",
      env: { GITHUB_TOKEN: "${{ github.token }}" },
    });
  });

  test("every job outside the gated group carries exactly this if and needs", () => {
    const outside = Object.keys(jobs).filter((id) => !GATED.includes(id)).sort();
    expect(outside).toEqual(Object.keys(NOT_GATED).sort());
    for (const [id, expected] of Object.entries(NOT_GATED)) {
      expect([id, jobs[id].if]).toEqual([id, expected.if]);
      expect([id, jobs[id].needs]).toEqual([id, expected.needs]);
    }
  });
});

// The entry point, run by node in a real git repository: only fetch is
// replaced, through a preload module. Everything else (git, the manifest, the
// event file, the output files) is the script's own code.
const TOKEN = "ghs_0000000000_fixture_token";
const SCRATCH = mkdtempSync(join(tmpdir(), "queue-verdict-"));
const REPO_DIR = join(SCRATCH, "repo");
const PRELOAD = join(SCRATCH, "preload.mjs");

afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

function gitIn(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${String(result.status)}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

let prepared: Record<string, string> | null = null;

function repoShas(): Record<string, string> {
  if (prepared) return prepared;
  mkdirSync(join(REPO_DIR, ".github"), { recursive: true });
  gitIn(SCRATCH, "init", "-q", "-b", "main", REPO_DIR);
  gitIn(REPO_DIR, "config", "user.name", "fixture");
  gitIn(REPO_DIR, "config", "user.email", "fixture@example.invalid");
  gitIn(REPO_DIR, "config", "commit.gpgsign", "false");
  writeFileSync(join(REPO_DIR, "package.json"), `${JSON.stringify({ name: "fixture", version: "1.2.3" }, null, 2)}\n`);
  writeFileSync(join(REPO_DIR, "a.txt"), "a\n");
  writeFileSync(
    join(REPO_DIR, ".github", "queue-gated-jobs.json"),
    readFileSync(join(ROOT, ".github", "queue-gated-jobs.json"), "utf8"),
  );
  const commit = (message: string): string => {
    gitIn(REPO_DIR, "add", "-A");
    gitIn(REPO_DIR, "commit", "-q", "-m", message);
    return gitIn(REPO_DIR, "rev-parse", "HEAD");
  };
  const base = commit("base");
  writeFileSync(join(REPO_DIR, "b.txt"), "b\n");
  const second = commit("second");
  writeFileSync(join(REPO_DIR, "c.txt"), "c\n");
  const third = commit("third");
  gitIn(REPO_DIR, "checkout", "-q", "-b", "side");
  writeFileSync(join(REPO_DIR, "a.txt"), "a\nside\n");
  const side = commit("side");
  gitIn(REPO_DIR, "checkout", "-q", "main");
  gitIn(REPO_DIR, "merge", "-q", "--no-ff", "-m", "merge side", "side");
  const merge = gitIn(REPO_DIR, "rev-parse", "HEAD");
  writeFileSync(join(REPO_DIR, "package.json"), `${JSON.stringify({ name: "fixture", version: "1.2.4" }, null, 2)}\n`);
  const release = commit("release 1.2.4");
  prepared = { base, second, third, side, merge, release };
  return prepared;
}

writeFileSync(
  PRELOAD,
  `import { readFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(process.env.QUEUE_VERDICT_PLAN, "utf8"));
globalThis.fetch = async (input) => {
  const url = String(input);
  // Answers are used in order, so the order and the full URLs are checked too.
  const entry = plan.shift();
  if (!entry || url !== "https://api.github.com" + entry.match) throw new Error("fixture: unplanned request " + url);
  if (entry.text !== undefined) return new Response(entry.text, { status: entry.status ?? 200 });
  return new Response(JSON.stringify(entry.body), { status: entry.status ?? 200 });
};
`,
);

function answerRun(sha: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RUN_ID,
    event: "merge_group",
    head_sha: sha,
    path: ".github/workflows/test.yml",
    repository: { full_name: REPO },
    head_branch: "gh-readonly-queue/main/pr-a-0123456789ab",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    ...overrides,
  };
}

function answerJobs(): Array<Record<string, unknown>> {
  return REAL_JOBS.map(([name, conclusion], index) => ({
    id: 900_000 + index,
    run_id: RUN_ID,
    name,
    conclusion,
    status: "completed",
  }));
}

const runsUrl = (sha: string) =>
  `/repos/${REPO}/actions/workflows/test.yml/runs?event=merge_group&head_sha=${sha}&per_page=100`;
const jobsUrl = (page: number) => `/repos/${REPO}/actions/runs/${RUN_ID}/jobs?filter=latest&per_page=100&page=${page}`;

function passingPlan(sha: string, jobs = answerJobs()): Array<Record<string, unknown>> {
  return [
    {
      match: runsUrl(sha),
      body: { total_count: 1, workflow_runs: [answerRun(sha)] },
    },
    { match: jobsUrl(1), body: { total_count: jobs.length, jobs } },
    {
      match: `/repos/${REPO}/actions/runs/${RUN_ID}`,
      body: { id: RUN_ID, run_attempt: 1, status: "completed", conclusion: "success" },
    },
  ];
}

interface EntryRun {
  status: number | null;
  stdout: string;
  stderr: string;
  output: string;
  summary: string;
}

function runEntry(
  caseName: string,
  options: { sha: string; before: string; plan: unknown[]; output?: string | null; eventName?: string },
): EntryRun {
  const dir = join(SCRATCH, caseName);
  mkdirSync(dir, { recursive: true });
  const planPath = join(dir, "plan.json");
  const eventPath = join(dir, "event.json");
  const outputPath = options.output === null ? join(dir, "missing", "output.txt") : join(dir, "output.txt");
  const summaryPath = join(dir, "summary.md");
  writeFileSync(planPath, JSON.stringify(options.plan));
  writeFileSync(eventPath, JSON.stringify({ before: options.before, after: options.sha }));
  if (options.output !== null) writeFileSync(outputPath, "");
  writeFileSync(summaryPath, "");
  const result = spawnSync("node", [join(ROOT, "scripts", "ci", "queue-verdict.mjs")], {
    cwd: REPO_DIR,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: options.eventName ?? "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: options.sha,
      GITHUB_REPOSITORY: REPO,
      GITHUB_WORKSPACE: REPO_DIR,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_TOKEN: TOKEN,
      QUEUE_VERDICT_PLAN: planPath,
      NODE_OPTIONS: `--import=${pathToFileURL(PRELOAD).href}`,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    output: readText(outputPath),
    summary: readText(summaryPath),
  };
}

function expectVerdict(run: EntryRun, passed: boolean): void {
  expect(run.status).toBe(0);
  expect(run.output).toBe(`passed=${passed}\n`);
  expect(run.summary).toContain(`passed=${passed}`);
  for (const text of [run.output, run.summary, run.stdout, run.stderr]) {
    expect(text.includes(TOKEN)).toBe(false);
  }
}

describe("queue-verdict entry point in a real repository", () => {
  test("a verified queue run publishes passed=true", () => {
    const { third, second } = repoShas();
    const run = runEntry("passing", { sha: third, before: second, plan: passingPlan(third) });
    expectVerdict(run, true);
    expect(run.summary).toContain(`run=${RUN_ID}`);
  });

  test("a release commit publishes passed=false", () => {
    const { release, merge } = repoShas();
    const run = runEntry("release", { sha: release, before: merge, plan: passingPlan(release) });
    expectVerdict(run, false);
    expect(run.summary).toContain("package.json version changed");
  });

  test("a before that is not the first parent publishes passed=false", () => {
    const { merge, side } = repoShas();
    const run = runEntry("merge", { sha: merge, before: side, plan: passingPlan(merge) });
    expectVerdict(run, false);
    expect(run.summary).toContain("is not the first parent");
  });

  test("an HTTP 403 publishes passed=false", () => {
    const { third, second } = repoShas();
    const run = runEntry("forbidden", {
      sha: third,
      before: second,
      plan: [{ match: runsUrl(third), status: 403, body: { message: "forbidden" } }],
    });
    expectVerdict(run, false);
    expect(run.summary).toContain("HTTP 403");
  });

  test("a malformed JSON answer publishes passed=false", () => {
    const { third, second } = repoShas();
    const run = runEntry("malformed", {
      sha: third,
      before: second,
      plan: [{ match: runsUrl(third), text: "{\"workflow_runs\": [" }],
    });
    expectVerdict(run, false);
    expect(run.summary).toContain("malformed JSON");
  });

  test("a jobs page without total_count publishes passed=false", () => {
    const { third, second } = repoShas();
    const run = runEntry("no-total", {
      sha: third,
      before: second,
      plan: [
        { match: runsUrl(third), body: { total_count: 1, workflow_runs: [answerRun(third)] } },
        { match: jobsUrl(1), body: { jobs: answerJobs() } },
      ],
    });
    expectVerdict(run, false);
    expect(run.summary).toContain("no integer total_count");
  });

  test("a runs answer without total_count publishes passed=false", () => {
    const { third, second } = repoShas();
    const plan = passingPlan(third);
    plan[0] = { match: runsUrl(third), body: { workflow_runs: [answerRun(third)] } };
    const run = runEntry("no-runs-total", { sha: third, before: second, plan });
    expectVerdict(run, false);
    expect(run.summary).toContain("runs answer has no integer total_count");
  });

  test("two jobs pages are both read, and must agree on total_count", () => {
    const { third, second } = repoShas();
    const jobs = answerJobs();
    const total = jobs.length;
    for (const [name, secondCount, passed, reason] of [
      ["pages", { total_count: total }, true, "passed every manifest job"],
      ["pages-missing", {}, false, "jobs page 2 has no integer total_count"],
      ["pages-differ", { total_count: total + 1 }, false, `total_count changed from ${total} on page 1`],
    ] as const) {
      const [runs, , rerun] = passingPlan(third);
      const plan = [
        runs,
        { match: jobsUrl(1), body: { total_count: total, jobs: jobs.slice(0, 40) } },
        { match: jobsUrl(2), body: { ...secondCount, jobs: jobs.slice(40) } },
        rerun,
      ];
      const run = runEntry(name, { sha: third, before: second, plan });
      expectVerdict(run, passed);
      expect(run.summary).toContain(reason);
    }
  }, 30_000);

  test("a duplicated job in place of a missing one publishes passed=false", () => {
    const { third, second } = repoShas();
    const jobs = answerJobs();
    const missing = jobs.findIndex((job) => job.name === "MCP client wiring");
    const filler = jobs.find((job) => job.name === "Install-weight budget");
    if (missing === -1 || !filler) throw new Error("fixture drift: manifest names missing");
    jobs[missing] = { ...filler, id: 999_999 };
    const run = runEntry("duplicate", { sha: third, before: second, plan: passingPlan(third, jobs) });
    expectVerdict(run, false);
    expect(run.summary).toContain("manifest job mcp-client-wiring has 0 of 1 jobs");
  });

  test("an attempt that changed between the two reads publishes passed=false", () => {
    const { third, second } = repoShas();
    const plan = passingPlan(third);
    plan[2] = {
      match: `/repos/${REPO}/actions/runs/${RUN_ID}`,
      body: { id: RUN_ID, run_attempt: 2, status: "in_progress", conclusion: null },
    };
    const run = runEntry("attempt", { sha: third, before: second, plan });
    expectVerdict(run, false);
    expect(run.summary).toContain("changed between the two reads");
  });

  test("an unwritable output file reports that no verdict was published", () => {
    const { third, second } = repoShas();
    const run = runEntry("unwritable", { sha: third, before: second, plan: passingPlan(third), output: null });
    expect(run.status).toBe(0);
    expect(run.output).toBe("");
    expect(run.summary).toContain("passed=true");
    expect(run.summary).toContain("no verdict was published");
    expect(run.summary).toContain("The gated jobs keep their other conditions and push-caches is skipped.");
    for (const text of [run.output, run.summary, run.stdout, run.stderr]) {
      expect(text.includes(TOKEN)).toBe(false);
    }
  });
});
