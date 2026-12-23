// merge-group-workflows.test.ts — the merge-queue contract for main's required
// checks. GitHub runs a merge-queue group as a `merge_group` event on a
// gh-readonly-queue/main/* commit, and the queue waits for the required checks
// to report there. These tests evaluate the committed workflows for that event
// (test/helpers/gha-expression.ts). They fail when a trigger is removed; when
// a required job or a job it needs is skipped (except First-publish preflight,
// which is skipped on merge_group by design and tested as that exception) or
// has an actions/checkout step that overrides ref or repository; when a Node matrix loses a leg; when an
// aggregate gate stops failing on a failed need; when two queue runs share a
// concurrency group; or when a base binding loses its merge-group value.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";

import { evaluateIf, evaluateValue, type Context } from "../helpers/gha-expression.ts";
import { shellScript } from "../helpers/shell-script.ts";
import { tempDir } from "../helpers/temp-dir.ts";
import { runGate, SEED_INTRODUCTION_BASE } from "../../scripts/ci/check-cli-spawn-budgets.mjs";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const WORKFLOWS = join(REPO_ROOT, ".github", "workflows");

type Step = { id?: string; name?: string; if?: unknown; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { name?: string; needs?: string | string[]; if?: unknown; env?: Record<string, string>; outputs?: Record<string, string>; permissions?: unknown; strategy?: { matrix?: Record<string, unknown> }; steps?: Step[] };
type Workflow = { name: string; on: Record<string, unknown>; env?: Record<string, string>; concurrency?: { group: string; "cancel-in-progress": unknown }; jobs: Record<string, Job> };

const workflow = (file: string) => load(readFileSync(join(WORKFLOWS, file), "utf8")) as Workflow;

/** The required checks GitHub Actions produces on main (ruleset 13355870), by workflow file. */
const REQUIRED_ACTIONS_CHECKS: Array<[file: string, check: string]> = [
  ["test.yml", "Unit Tests"],
  ["test.yml", "Integration Tests"],
  ["test.yml", "Type Check"],
  ["test.yml", "Dependency Audit"],
  ["test.yml", "CodeQL SAST"],
  ["test.yml", "Semgrep SAST"],
  ["test.yml", "Doc/Code Lint: docs-freshness gate"],
  ["test.yml", "Doc/Code Lint: implementation-term leaks"],
  ["test.yml", "First-publish preflight"],
  ["migration-ci-lanes.yml", "Migration snapshot-restore drill (invariant III proof)"],
  ["migration-ci-lanes.yml", "Migration downgrade-and-revert (no silent bad outcome, flair#1050)"],
  ["socket.yml", "Socket.dev Supply Chain"],
];
const WORKFLOW_FILES = [...new Set(REQUIRED_ACTIONS_CHECKS.map(([file]) => file))];

const BASE_SHA = "1111111111111111111111111111111111111111";
const HEAD_SHA = "2222222222222222222222222222222222222222";
const RUN_ID = "4242";

/** The contexts a job sees for one event. `needs` and `steps` start empty: a skipped job has no outputs. */
function eventContext(event: "merge_group" | "pull_request" | "push" | "workflow_dispatch", opts: { workflow?: string; headRef?: string; runId?: string } = {}): Context {
  const payload: Record<string, unknown> = {
    merge_group: { head_ref: `refs/heads/gh-readonly-queue/main/pr-3079-${BASE_SHA}`, head_sha: HEAD_SHA, base_sha: BASE_SHA, base_ref: "refs/heads/main" },
    pull_request: { number: 3079, base: { sha: "3333333333333333333333333333333333333333" }, user: { login: "human-a" } },
    push: { before: "4444444444444444444444444444444444444444" },
  };
  return {
    github: {
      event_name: event,
      workflow: opts.workflow ?? "CI",
      run_id: opts.runId ?? RUN_ID,
      head_ref: event === "pull_request" ? (opts.headRef ?? "feature/x") : "",
      base_ref: event === "pull_request" ? "main" : "",
      ref:
        event === "pull_request"
          ? `refs/pull/${String((payload.pull_request as { number: number }).number)}/merge`
          : event === "merge_group"
            ? `refs/heads/gh-readonly-queue/main/pr-3079-${BASE_SHA}`
            : "refs/heads/main",
      token: "TOKEN",
      event: { [event]: payload[event], ...(event === "push" ? payload.push as object : {}) },
    },
    needs: {},
    steps: {},
    inputs: {},
    runner: { os: "Linux" },
  };
}

function jobNamed(doc: Workflow, check: string): [string, Job] {
  const found = Object.entries(doc.jobs).filter(([, job]) => job.name === check);
  if (found.length !== 1) throw new Error(`expected exactly one job named ${JSON.stringify(check)}, found ${found.length}`);
  return found[0];
}

/**
 * The environment for fixture git commands: no inherited GIT_* variable (a
 * repository, index or config from the caller), no system or global config,
 * and a fixed identity.
 */
function fixtureGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
}

/** Run `fn` with process.env replaced by fixtureGitEnv(): runGate's own git reads inherit process.env. */
function withFixtureGitEnv<T>(fn: () => T): T {
  const saved = { ...process.env };
  const scoped = fixtureGitEnv();
  for (const key of Object.keys(process.env)) if (!(key in scoped)) delete process.env[key];
  Object.assign(process.env, scoped);
  try {
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

/** main with an empty baseline, then a queue commit adding an unbudgeted CLI spawn and its own baseline entries. */
function buildSpawnGateFixture(): { dir: string; mainSha: string } {
  const dir = tempDir("flair-mq-spawn-gate-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", env: fixtureGitEnv() }).trim();
  const write = (rel: string, body: string) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  git("init", "-q");
  write("scripts/ci/cli-spawn-budgets.baseline.json", "[]\n");
  write("test/base.test.ts", `test("ok", () => {});\n`);
  git("add", "-A");
  git("commit", "-qm", "main");
  const mainSha = git("rev-parse", "HEAD");
  write("test/attack.test.ts", `test("a CLI spawn", () => {\n  const p = Bun.spawn(["bun", "src/cli.ts", "status"], {});\n});\n`);
  write("scripts/ci/cli-spawn-budgets.baseline.json", JSON.stringify([
    { file: "test/attack.test.ts", scope: "a CLI spawn", fingerprint: `["bun","src/cli.ts","status"] ; {}`, kind: "spawn-no-timeout", occurrence: 0, reason: "self-granted" },
    { file: "test/attack.test.ts", scope: "a CLI spawn", fingerprint: "a CLI spawn", kind: "case-no-budget", occurrence: 0, reason: "self-granted" },
  ], null, 2) + "\n");
  git("add", "-A");
  git("commit", "-qm", "fix: queue group (#3079)");
  return { dir, mainSha };
}

const needsOf = (job: Job) => (Array.isArray(job.needs) ? job.needs : job.needs === undefined ? [] : [job.needs]);

/** The job and every job it needs, transitively. */
function needsClosure(doc: Workflow, id: string): string[] {
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const next = stack.pop() as string;
    if (seen.has(next)) continue;
    if (!doc.jobs[next]) throw new Error(`job ${next} is missing`);
    seen.add(next);
    stack.push(...needsOf(doc.jobs[next]));
  }
  return [...seen].sort();
}

describe("merge_group trigger", () => {
  test.each(WORKFLOW_FILES)("%s runs on merge_group checks_requested with no filters", (file) => {
    expect(workflow(file).on.merge_group).toEqual({ types: ["checks_requested"] });
  });

  test.each(WORKFLOW_FILES)("%s has no pull_request_target trigger", (file) => {
    expect(Object.keys(workflow(file).on)).not.toContain("pull_request_target");
  });
});

describe("token permissions", () => {
  test("test.yml grants contents: read at the top, and sast-codeql, docs-freshness and queue-verdict are the jobs with their own permissions", () => {
    const doc = load(readFileSync(join(WORKFLOWS, "test.yml"), "utf8")) as Workflow & { permissions?: unknown };
    expect(doc.permissions).toEqual({ contents: "read" });
    const own = Object.entries(doc.jobs).filter(([, job]) => job.permissions !== undefined).map(([id]) => id).sort();
    expect(own).toEqual(["docs-freshness", "queue-verdict", "sast-codeql"]);
    expect(doc.jobs["sast-codeql"].permissions).toEqual({ "security-events": "write" });
    expect(doc.jobs["queue-verdict"].permissions).toEqual({ actions: "read", contents: "read" });
  });
});

describe("required checks run on the merge-queue commit", () => {
  test.each(REQUIRED_ACTIONS_CHECKS.filter(([, check]) => check !== "First-publish preflight"))(
    "%s: %s and every job it needs run on merge_group",
    (file, check) => {
      const doc = workflow(file);
      const [id] = jobNamed(doc, check);
      const ctx = eventContext("merge_group", { workflow: doc.name });
      // queue-verdict is skipped on every non-push event by design; its absent
      // output does not skip any of the required jobs checked here.
      // launchd-lane-changes is the pull-request-only diff reader: skipped on
      // every other event, its empty output leaves the Mac tests on.
      const skipped = needsClosure(doc, id).filter(
        (job) => job !== "queue-verdict" && job !== "launchd-lane-changes" && !evaluateIf(doc.jobs[job].if, ctx),
      );
      expect(skipped).toEqual([]);
    },
  );

  test("queue-verdict is the push-only helper and is skipped on merge_group", () => {
    const doc = workflow("test.yml");
    expect(evaluateIf(doc.jobs["queue-verdict"].if, eventContext("merge_group"))).toBe(false);
    expect(evaluateIf(doc.jobs["queue-verdict"].if, eventContext("push"))).toBe(true);
  });

  test.each(REQUIRED_ACTIONS_CHECKS)(
    "%s: no actions/checkout step in %s or a job it needs overrides ref or repository",
    (file, check) => {
      const doc = workflow(file);
      const [id] = jobNamed(doc, check);
      const overrides = needsClosure(doc, id).flatMap((job) =>
        (doc.jobs[job].steps ?? [])
          .filter((step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@"))
          .filter((step) => step.with !== undefined && ("ref" in step.with || "repository" in step.with))
          .map((step) => `${job}: ${JSON.stringify(step.with)}`));
      expect(overrides).toStrictEqual([]);
    },
  );

  test("First-publish preflight is the one required job skipped on merge_group, and it still runs on a release PR", () => {
    const doc = workflow("test.yml");
    const [, job] = jobNamed(doc, "First-publish preflight");
    expect(evaluateIf(job.if, eventContext("merge_group"))).toBe(false);
    expect(evaluateIf(job.if, eventContext("pull_request", { headRef: "release/v0.64.0" }))).toBe(true);
    expect(evaluateIf(job.if, eventContext("pull_request", { headRef: "fix/x" }))).toBe(false);
  });
});

describe("Node matrices and their aggregate gates on merge_group", () => {
  const FULL = ["22", "24", "26"];
  test.each([
    ["test-unit", "Unit Tests", ["22"]],
    ["typecheck", "Type Check", FULL],
    ["pack-smoke", "Install-from-tarball smoke", FULL],
  ])("%s runs the full 22/24/26 matrix on merge_group, as on push, and %s gates on it", (id, gateName, releasePr) => {
    const doc = workflow("test.yml");
    const matrix = doc.jobs[id].strategy?.matrix ?? {};
    expect(evaluateValue(matrix["node-version"], eventContext("merge_group"))).toEqual(FULL);
    expect(evaluateValue(matrix["node-version"], eventContext("push"))).toEqual(FULL);
    expect(evaluateValue(matrix["node-version"], eventContext("workflow_dispatch"))).toEqual(FULL);
    expect(evaluateValue(matrix["node-version"], eventContext("pull_request"))).toEqual(["22"]);
    expect(evaluateValue(matrix["node-version"], eventContext("pull_request", { headRef: "release/v0.64.0" }))).toEqual(releasePr);
    const [, gate] = jobNamed(doc, gateName);
    expect(needsOf(gate)).toContain(id);
    expect(evaluateIf(gate.if, eventContext("merge_group"))).toBe(true);
  });

  test.each([
    ["Unit Tests", ["custody-denial-root", "launchd-lane-changes", "queue-verdict", "test-darwin-gated", "test-unit"]],
    ["Integration Tests", ["agent-write-serialization", "queue-verdict", "test-integration", "test-mutations"]],
    ["Type Check", ["queue-verdict", "typecheck"]],
    ["Install-from-tarball smoke", ["pack-smoke", "queue-verdict"]],
  ])("the %s gate still runs, and exits 1, when a test job it needs did not succeed", (gateName, expectedNeeds) => {
    const doc = workflow("test.yml");
    const [, gate] = jobNamed(doc, gateName);
    expect([...needsOf(gate)].sort()).toEqual(expectedNeeds);
    const script = gate.steps?.[0]?.run;
    if (typeof script !== "string") throw new Error(`${gateName} has no run step`);
    const outcome = (failed: string | null, result = "failure") => {
      const ctx = eventContext("merge_group");
      ctx.needs = Object.fromEntries(
        needsOf(gate).map((need) => [need, { result: need === failed ? result : "success", outputs: { mac_tests: "" } }]),
      );
      const runs = evaluateIf(gate.if, ctx);
      const env = Object.fromEntries(
        Object.entries(gate.steps?.[0]?.env ?? {}).map(([key, value]) => [key, String(evaluateValue(value, ctx))]),
      );
      const status = spawnSync("bash", ["-e", shellScript(String(evaluateValue(script, ctx)))], {
        encoding: "utf8",
        env: { ...process.env, ...env },
      }).status;
      return { runs, status };
    };
    expect(outcome(null)).toEqual({ runs: true, status: 0 });
    // A failed launchd-lane-changes does not fail the adapter while the Mac job
    // succeeded; a skipped Mac job beside it is refused below.
    for (const need of needsOf(gate).filter((entry) => entry !== "queue-verdict" && entry !== "launchd-lane-changes")) {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        const { runs, status } = outcome(need, result);
        expect({ need, result, runs, status }).toEqual({ need, result, runs: true, status: 1 });
      }
    }
  });
});

describe("concurrency on merge_group", () => {
  test.each(WORKFLOW_FILES)("%s gives a queue run its own run-ID group and never cancels it", (file) => {
    const doc = workflow(file);
    const queue = eventContext("merge_group", { workflow: doc.name });
    const pr = eventContext("pull_request", { workflow: doc.name });
    expect(evaluateValue(doc.concurrency?.group, queue)).toBe(`${doc.name}-${RUN_ID}`);
    expect(evaluateValue(doc.concurrency?.["cancel-in-progress"], queue)).toBe(false);
    const other = eventContext("merge_group", { workflow: doc.name, runId: "5151" });
    expect(evaluateValue(doc.concurrency?.group, other)).toBe(`${doc.name}-5151`);
    expect(evaluateValue(doc.concurrency?.group, other)).not.toBe(evaluateValue(doc.concurrency?.group, queue));
    expect(evaluateValue(doc.concurrency?.group, pr)).toBe(`${doc.name}-pr-3079`);
    expect(evaluateValue(doc.concurrency?.["cancel-in-progress"], pr)).toBe(true);
  });
});

describe("the Darwin-gated job's pull-request scope", () => {
  /** The job's condition for one event and one helper answer. */
  function darwinRuns(
    event: "merge_group" | "pull_request" | "push" | "workflow_dispatch",
    answer: { filterResult?: string; macTests?: string; passed?: string; headRef?: string } = {},
  ): boolean {
    const [, job] = jobNamed(workflow("test.yml"), "Darwin-gated unit tests");
    const ctx = eventContext(event, { headRef: answer.headRef });
    ctx.needs = {
      "queue-verdict": { outputs: { passed: answer.passed ?? "" } },
      "launchd-lane-changes": {
        result: answer.filterResult ?? "skipped",
        outputs: { mac_tests: answer.macTests ?? "" },
      },
    };
    return evaluateIf(job.if, ctx);
  }

  test("needs the helper's diff answer beside the queue verdict", () => {
    const [, job] = jobNamed(workflow("test.yml"), "Darwin-gated unit tests");
    expect(needsOf(job)).toEqual(["queue-verdict", "launchd-lane-changes"]);
  });

  test("the helper publishes mac_tests from the scope script's own step", () => {
    const job = workflow("test.yml").jobs["launchd-lane-changes"];
    expect(job.outputs).toEqual({
      run: "${{ steps.filter.outputs.run }}",
      mac_tests: "${{ steps.mac-tests.outputs.mac_tests }}",
    });
    const steps = job.steps ?? [];
    const filter = steps.findIndex((entry) => entry.id === "filter");
    const scope = steps.findIndex((entry) => entry.id === "mac-tests");
    expect([filter, scope]).toEqual([1, 2]);
    expect(steps[scope].run).toBe("node scripts/ci/mac-tests-scope.mjs");
    expect(steps[scope].env).toEqual({ MAC_TESTS_BASE: "origin/${{ github.base_ref }}" });
  });

  test.each(["merge_group", "push", "workflow_dispatch", "pull_request"] as const)(
    "runs on %s when the helper was skipped, failed or cancelled with an empty output",
    (event) => {
      for (const filterResult of ["skipped", "failure", "cancelled"]) {
        expect([event, filterResult, darwinRuns(event, { filterResult })]).toEqual([event, filterResult, true]);
      }
    },
  );

  test("is skipped on a pull request only when the helper answered queue", () => {
    expect(darwinRuns("pull_request", { filterResult: "success", macTests: "queue" })).toBe(false);
    for (const macTests of ["", "queue ", "here"]) {
      expect([macTests, darwinRuns("pull_request", { filterResult: "success", macTests })]).toEqual([macTests, true]);
    }
    // GitHub compares strings case-insensitively, so QUEUE matches the
    // lowercase literal; the script only ever writes `queue`, and the adapter
    // still refuses the skip beside any other spelling.
    expect(darwinRuns("pull_request", { filterResult: "success", macTests: "QUEUE" })).toBe(false);
    expect(darwinRuns("pull_request", { filterResult: "skipped", macTests: "queue" })).toBe(false);
  });

  test("stays off when the merge queue already passed the commit", () => {
    expect(darwinRuns("merge_group", { passed: "true", macTests: "queue" })).toBe(false);
    expect(darwinRuns("push", { passed: "true" })).toBe(false);
  });
});

describe("the advisory launchd lane on merge_group", () => {
  test("is skipped on merge_group and still runs on push and on a PR whose gate says run", () => {
    const doc = workflow("test.yml");
    const [, lane] = jobNamed(doc, "launchd adopt-then-upgrade (macOS, advisory)");
    expect(evaluateIf(lane.if, eventContext("merge_group"))).toBe(false);
    expect(evaluateIf(lane.if, eventContext("push"))).toBe(true);
    const pr = eventContext("pull_request");
    pr.needs = { "launchd-lane-changes": { outputs: { run: "true" } } };
    expect(evaluateIf(lane.if, pr)).toBe(true);
  });
});

describe("docs-freshness on merge_group", () => {
  const job = () => workflow("test.yml").jobs["docs-freshness"];

  test("reads PRs with pull-requests: read; only the queued-PR lookup names the token directly, and the checkout does not persist it", () => {
    expect(job().permissions).toEqual({ contents: "read", "pull-requests": "read" });
    // Checks the direct references (github.token, secrets.GITHUB_TOKEN, GH_TOKEN,
    // GITHUB_TOKEN) in the workflow and job env and in each step's env, inputs
    // (`with:`) and script, plus the checkout's persist-credentials setting.
    // Indirect forms such as github['token'] or toJSON(github) are not matched.
    const TOKEN = /github\.token|secrets\.GITHUB_TOKEN|\bGH_TOKEN\b|\bGITHUB_TOKEN\b/;
    expect(JSON.stringify(workflow("test.yml").env ?? {})).not.toMatch(TOKEN);
    expect(JSON.stringify(job().env ?? {})).not.toMatch(TOKEN);
    const steps = job().steps ?? [];
    const tokenSteps = steps.filter((step) => TOKEN.test(JSON.stringify({ env: step.env, with: step.with, run: step.run })));
    // toStrictEqual, not toEqual: toEqual ignores undefined array items, so a
    // token on a step without an id would compare equal.
    expect(tokenSteps.map((step) => step.id ?? step.name ?? step.uses ?? step.run)).toStrictEqual(["queued-pr"]);
    expect(tokenSteps[0].env?.GH_TOKEN).toBe("${{ github.token }}");
    const checkout = steps.filter((step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@"));
    expect(checkout).toHaveLength(1);
    expect(checkout[0].with?.["persist-credentials"]).toBe(false);
  });

  test("the lookup runs only on merge_group, as the step right after the checkout", () => {
    const steps = job().steps ?? [];
    const lookup = steps.findIndex((step) => step.id === "queued-pr");
    expect(lookup).toBe(1);
    expect(String(steps[0].uses)).toStartWith("actions/checkout@");
    expect(evaluateIf(steps[lookup].if, eventContext("merge_group"))).toBe(true);
    expect(evaluateIf(steps[lookup].if, eventContext("pull_request"))).toBe(false);
    expect(evaluateIf(steps[lookup].if, eventContext("push"))).toBe(false);
  });

  test("the gate's login is the queued PR's on merge_group and the event's on a PR", () => {
    const gate = (job().steps ?? []).find((step) => step.run === "node scripts/docs-freshness-check.mjs");
    const binding = gate?.env?.FLAIR_PR_AUTHOR_LOGIN;
    const queue = eventContext("merge_group");
    queue.steps = { "queued-pr": { outputs: { login: "renovate[bot]" } } };
    expect(evaluateValue(binding, queue)).toBe("renovate[bot]");
    expect(evaluateValue(binding, eventContext("pull_request"))).toBe("human-a");
    expect(evaluateValue(binding, eventContext("merge_group")) ?? "").toBe("");
  });

  test("the gate's base is the group's parent commit on merge_group, and unset on other events", () => {
    const gate = (job().steps ?? []).find((step) => step.run === "node scripts/docs-freshness-check.mjs");
    const binding = gate?.env?.FLAIR_DOCS_BASE_SHA;
    expect(evaluateValue(binding, eventContext("merge_group"))).toBe(BASE_SHA);
    expect(evaluateValue(binding, eventContext("pull_request")) ?? "").toBe("");
    expect(evaluateValue(binding, eventContext("push")) ?? "").toBe("");
  });
});

describe("cli-spawn-budgets base ref on merge_group", () => {
  const steps = () => workflow("test.yml").jobs["cli-spawn-budgets"].steps ?? [];
  const fetchStep = () => {
    const step = steps().find((s) => s.name === "Fetch the base ref for the spawn-budget gate");
    if (!step) throw new Error("the spawn-budget fetch step is missing");
    return step;
  };
  const gateStep = () => {
    const step = steps().find((s) => s.run === "node scripts/ci/check-cli-spawn-budgets.mjs");
    if (!step) throw new Error("the spawn-budget gate step is missing");
    return step;
  };

  test.each([
    ["merge_group", BASE_SHA],
    ["pull_request", "3333333333333333333333333333333333333333"],
    ["push", "4444444444444444444444444444444444444444"],
  ] as const)("on %s both the fetch and the gate read the base %s", (event, expected) => {
    expect(evaluateValue(fetchStep().env?.BASE_SHA, eventContext(event))).toBe(expected);
    expect(evaluateValue(gateStep().env?.CLI_SPAWN_BUDGETS_BASE_REF, eventContext(event))).toBe(expected);
  });

  test("the fetch step passes the merge-group base sha and the seed anchor to git fetch", () => {
    const run = fetchStep().run ?? "";
    expect(run).not.toContain("${{");
    const dir = tempDir("flair-mq-fetch-");
    const record = join(dir, "git-args");
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "git"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n`);
    chmodSync(join(dir, "bin", "git"), 0o755);
    const baseSha = String(evaluateValue(fetchStep().env?.BASE_SHA, eventContext("merge_group")));
    const result = spawnSync("bash", ["-e", shellScript(run)], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, BASE_SHA: baseSha },
    });
    expect(result.status).toBe(0);
    expect(readFileSync(record, "utf8").trim().split("\n")).toEqual(["fetch", "--no-tags", "origin", BASE_SHA, SEED_INTRODUCTION_BASE]);
  });

  test("the real gate reads the baseline from the merge-group base and refuses a self-granted exception", () => {
    const { dir, mainSha } = buildSpawnGateFixture();
    const ctx = eventContext("merge_group");
    (ctx.github as { event: { merge_group: { base_sha: string } } }).event.merge_group.base_sha = mainSha;
    const baseRef = String(evaluateValue(gateStep().env?.CLI_SPAWN_BUDGETS_BASE_REF, ctx));
    expect(baseRef).toBe(mainSha);
    const result = withFixtureGitEnv(() => runGate({ root: dir, baseRef, env: { CLI_SPAWN_BUDGETS_BASE_REF: baseRef } }));
    expect(result.baseSha).toBe(mainSha);
    expect(result.defaulted).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.added.length).toBeGreaterThan(0);
  });

  test("the fixture and the gate's git reads ignore the caller's GIT_INDEX_FILE, GIT_DIR and git config", () => {
    const outside = tempDir("flair-mq-outside-git-");
    const foreignIndex = join(outside, "foreign-index");
    const foreignConfig = join(outside, "foreign-config");
    writeFileSync(foreignConfig, "[user]\n\tname = foreign\n");
    const saved = { ...process.env };
    Object.assign(process.env, { GIT_INDEX_FILE: foreignIndex, GIT_DIR: join(outside, "no-such-repo"), GIT_CONFIG_GLOBAL: foreignConfig });
    try {
      const { dir, mainSha } = buildSpawnGateFixture();
      const result = withFixtureGitEnv(() => runGate({ root: dir, baseRef: mainSha, env: { CLI_SPAWN_BUDGETS_BASE_REF: mainSha } }));
      expect(result.baseSha).toBe(mainSha);
      expect(existsSync(foreignIndex)).toBe(false);
      const log = execFileSync("git", ["log", "--format=%an %s"], { cwd: dir, encoding: "utf8", env: fixtureGitEnv() }).trim().split("\n");
      expect(log).toStrictEqual(["t fix: queue group (#3079)", "t main"]);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  });
});
