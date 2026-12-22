// The queue verdict's decide() table, plus the workflow wiring it depends on.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";
import { decide, manifestNameMatches, WORKFLOW_PATH, type QueueRun, type QueueVerdictInput } from "../../scripts/ci/queue-verdict.mjs";

const ROOT = join(import.meta.dir, "..", "..");
const SHA = "6d3c26ba9243e1bdb446fd3165424be8efb6ae07";
const BEFORE = "b9ed577515717c8354c256acb566e059157b50ee";
const OTHER_SHA = "f4302dff057f0cc21c15d3e7ad02ccea3347ec2a";
const REPO = "owner-a/repo-a";

// The shape below is a real successful merge_group answer: the same display
// names, count and conclusions, with the repository and queue branch renamed.
const REAL_JOBS: Array<[string, string]> = [
  ["Launchd diagnostics redaction: fixture check", "success"],
  ["Darwin-gated unit tests", "success"],
  ["Integration Tests (shard 1/4)", "success"],
  ["Integration Tests (shard 2/4)", "success"],
  ["CodeQL SAST", "success"],
  ["Integration Tests (shard 4/4)", "success"],
  ["Unit Tests (node 22, shard 3)", "success"],
  ["Integration Tests (shard 3/4)", "success"],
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
  id: 50946927811,
  event: "merge_group",
  head_sha: SHA,
  path: WORKFLOW_PATH,
  repository: { full_name: REPO },
  head_branch: "gh-readonly-queue/main/pr-a-0123456789ab",
  status: "completed",
  conclusion: "success",
};

function realJobs() {
  return REAL_JOBS.map(([name, conclusion]) => ({ name, conclusion, status: "completed" }));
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
    jobs: { [String(RUN.id)]: { ok: true, jobs, totalCount: jobs.length } },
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

  test("refuses a candidate run whose event is push", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, event: "push" };
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("no completed successful merge_group run");
  });

  test("refuses a failed run", () => {
    const input = baseInput();
    input.runs.runs![0] = { ...RUN, conclusion: "failure" };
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
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("manifest job mcp-client-wiring did not run");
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
    const result = refused(input);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("collected 46 of 47 jobs");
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
  "test-darwin-gated",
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
  "test-unit-gate": ["test-unit", "test-darwin-gated", "custody-denial-root"],
  "test-integration-gate": ["test-integration", "test-mutations"],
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

  test("the manifest is the gated group", () => {
    expect(Object.keys(manifest).sort()).toEqual([...GATED].sort());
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
    for (const [id, name] of Object.entries(manifest) as Array<[string, string]>) {
      const display = String(jobs[id].name);
      if (display.includes("${{")) {
        expect([id, name]).toEqual([id, display.slice(0, display.indexOf("${{"))]);
        for (const other of Object.keys(jobs)) {
          if (other === id) continue;
          expect([id, other, String(jobs[other].name).startsWith(name)]).toEqual([id, other, false]);
        }
      } else {
        expect([id, name]).toEqual([id, display]);
      }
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
});
