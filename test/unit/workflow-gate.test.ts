// The workflow coverage-gate checker's own fixtures (flair#2480).

import { shellScript } from "../helpers/shell-script.ts";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";
import { ROOT } from "../../scripts/ci/lane-shards.mjs";
import { evaluateValue, toText } from "../helpers/gha-expression.ts";
import { checkCoverageGate, type Gate, type WorkflowDoc } from "../helpers/workflow-gate";

const FIXTURES = join(ROOT, "test", "fixtures", "workflow-gate");
const GATE: Gate = {
  step: "Verify root unit shard coverage",
  command: "node scripts/ci/unit-shards.mjs --verify",
};

function fixture(name: string): WorkflowDoc[] {
  return [loadYaml(readFileSync(join(FIXTURES, name), "utf8")) as WorkflowDoc];
}

describe("workflow coverage-gate checker — fixtures", () => {
  test("accepts the canonical gate", () => {
    expect(() => checkCoverageGate(fixture("accepted.yml"), GATE)).not.toThrow();
  });

  for (const on of [
    "pull_request",
    ["push", "pull_request"],
    { pull_request: null },
    { pull_request: {} },
    { pull_request: { branches: ["main"] } },
    { pull_request: { types: ["opened", "synchronize", "reopened", "ready_for_review"] } },
  ]) {
    test(`accepts trigger ${JSON.stringify(on)}`, () => {
      const docs = fixture("accepted.yml");
      docs[0].on = on;
      expect(() => checkCoverageGate(docs, GATE)).not.toThrow();
    });
  }

  for (const on of [undefined, "push", ["push"], { pull_request: false }, { pull_request: [] }]) {
    test(`refuses trigger ${JSON.stringify(on)}`, () => {
      const docs = fixture("accepted.yml");
      docs[0].on = on;
      expect(() => checkCoverageGate(docs, GATE)).toThrow();
    });
  }

  for (const [name, error] of [
    ["refused-shell-step.yml", `"${GATE.step}" has shell; it must run under the default shell`],
    ["refused-shell-job.yml", `the job "test-unit" holding "${GATE.step}" sets defaults.run.shell; it must run under the default shell`],
    ["refused-shell-workflow.yml", "the workflow sets defaults.run.shell; the gate must run under the default shell"],
    ["refused-adapter-shell-step.yml", `the required "Unit Tests" job "test-unit-gate" has a step with shell; it must run under the default shell`],
    ["refused-adapter-shell-job.yml", `the required "Unit Tests" job "test-unit-gate" sets defaults.run.shell; it must run under the default shell`],
    ["refused-adapter-joined-exit.yml", `the required "Unit Tests" job "test-unit-gate" must run the canonical adapter script`],
    ["refused-unchecked-job.yml", `"${GATE.step}" runs in no job the required "Unit Tests" check depends on in the same workflow`],
    ["refused-skip-if.yml", `"${GATE.step}" has if; it must be absent`],
    ["refused-continue-on-error.yml", `"${GATE.step}" has continue-on-error; it must be absent`],
  ] as const) {
    test(`refuses ${name}`, () => {
      expect(() => checkCoverageGate(fixture(name), GATE)).toThrow(error);
    });
  }

  test("accepts the queue-verdict condition on the gate job and the adapter", () => {
    const docs = fixture("accepted.yml");
    const jobs = docs[0].jobs;
    if (!jobs) throw new Error("fixture drift: jobs missing");
    jobs["queue-verdict"] = { name: "queue-verdict", steps: [{ run: "node scripts/ci/queue-verdict.mjs" }] };
    jobs["test-unit"].needs = ["queue-verdict"];
    jobs["test-unit"].if = "${{ !cancelled() && needs.queue-verdict.outputs.passed != 'true' }}";
    jobs["test-unit-gate"].needs = ["test-unit", "test-darwin-gated", "custody-denial-root", "queue-verdict"];
    jobs["test-unit-gate"].if = "${{ always() && needs.queue-verdict.outputs.passed != 'true' }}";
    expect(() => checkCoverageGate(docs, GATE)).not.toThrow();
  });

  test("still refuses an extra clause beside the queue-verdict condition", () => {
    const docs = fixture("accepted.yml");
    const jobs = docs[0].jobs;
    if (!jobs) throw new Error("fixture drift: jobs missing");
    jobs["queue-verdict"] = { name: "queue-verdict", steps: [{ run: "true" }] };
    jobs["test-unit"].needs = ["queue-verdict"];
    jobs["test-unit"].if =
      "${{ !cancelled() && !startsWith(github.head_ref, 'release/') && needs.queue-verdict.outputs.passed != 'true' }}";
    expect(() => checkCoverageGate(docs, GATE)).toThrow(
      'the job "test-unit" holding "Verify root unit shard coverage" has if; it must be absent, or exactly !cancelled() && needs.queue-verdict.outputs.passed != \'true\', the queue verdict\'s one allowed condition',
    );
  });

  test("accepts the adapter script with re-indented, trailing-whitespace lines", () => {
    const docs = fixture("accepted.yml");
    const step = docs[0].jobs?.["test-unit-gate"]?.steps?.[0];
    if (typeof step?.run !== "string") throw new Error("fixture drift: adapter run not found");
    step.run = step.run.split("\n").map((line) => `\t${line}  `).join("\n");
    expect(() => checkCoverageGate(docs, GATE)).not.toThrow();
  });

  test("refuses a workflow-level shell override on a Unit Tests adapter in another workflow", () => {
    const docs = [...fixture("accepted.yml"), ...fixture("refused-adapter-shell-workflow.yml")];
    expect(() => checkCoverageGate(docs, GATE)).toThrow(
      `the workflow sets defaults.run.shell; the required "Unit Tests" job "test-unit-gate" must run under the default shell`,
    );
  });
});

// The adapter's control depends on Bash treating a newline as a command
// boundary: `exit 1` on its own line terminates the branch, but joined onto the
// preceding `echo` it is an argument to `echo` and the branch returns 0
// (flair#2584). Execute the real scripts to pin that behaviour.
const ADAPTER_JOB_ID = "test-unit-gate";
const ADAPTER_WORKFLOW = join(ROOT, ".github", "workflows", "test.yml");
const JOINED_FIXTURE = join(FIXTURES, "refused-adapter-joined-exit.yml");
const DEPENDENCY_EXPRESSION = String.raw`\$\{\{\s*needs\.([\w-]+)\.result\s*\}\}`;
const DEPENDENCY_RESULTS = ["success", "failure", "cancelled", "skipped"];

// Skip where bash is absent; CI has bash.
const HAS_BASH = !spawnSync("bash", ["--version"]).error;
const BASH_SKIP = HAS_BASH ? "" : " — skipped: bash is not available";

/** The adapter job's step script in the workflow at `path`. */
function adapterScript(path: string): string {
  const doc = loadYaml(readFileSync(path, "utf8")) as WorkflowDoc;
  const step = doc.jobs?.[ADAPTER_JOB_ID]?.steps?.[0];
  if (typeof step?.run !== "string") throw new Error(`fixture drift: adapter run not found in ${path}`);
  return step.run;
}

/** Every `needs.<job>.result` dependency the script branches on, deduplicated. */
function dependencyJobs(script: string): string[] {
  return [...new Set([...script.matchAll(new RegExp(DEPENDENCY_EXPRESSION, "g"))].map((match) => match[1]))];
}

/** `script` with each dependency expression replaced by its result in `results`. */
function substitute(script: string, results: Record<string, string>): string {
  return script.replace(new RegExp(DEPENDENCY_EXPRESSION, "g"), (_match, job: string) => {
    const result = results[job];
    if (result === undefined) throw new Error(`no result supplied for dependency "${job}"`);
    return result;
  });
}

/** Every assignment of a result to each job (the 4^jobs combinations). */
function resultCombinations(jobs: string[]): Record<string, string>[] {
  return jobs.reduce<Record<string, string>[]>((combos, job) => combos.flatMap((combo) => DEPENDENCY_RESULTS.map((result) => ({ ...combo, [job]: result }))), [{}]);
}

/** The adapter script as real `bash -e` would run it, with `env` for its decision inputs. */
function execute(script: string, env: Record<string, string>) {
  return spawnSync("bash", ["-e", shellScript(script)], { encoding: "utf8", env: { ...process.env, ...env } });
}

describe("workflow coverage-gate checker — the adapter script on real bash", () => {
  test.skipIf(!HAS_BASH)(`exits 0 only when every dependency succeeded${BASH_SKIP}`, () => {
    const script = adapterScript(ADAPTER_WORKFLOW);
    const jobs = dependencyJobs(script);
    expect(jobs.sort()).toEqual(["custody-denial-root", "test-darwin-gated", "test-unit"]);
    const wrong = resultCombinations(jobs)
      .map((results) => {
        const label = jobs.map((job) => `${job}=${results[job]}`).join(", ");
        const allSuccess = jobs.every((job) => results[job] === "success");
        const status = execute(substitute(script, results), {
          DARWIN_RESULT: results["test-darwin-gated"],
          FILTER_RESULT: "success",
          FILTER_MAC_TESTS: "main",
          EVENT_NAME: "push",
        }).status;
        return { label, allSuccess, status };
      })
      .filter(({ allSuccess, status }) => (allSuccess ? status !== 0 : status === 0));
    expect(wrong).toEqual([]);
  });

  test.skipIf(!HAS_BASH)(`the joined fixture exits 0 for a failed unit dependency, and the checker refuses it${BASH_SKIP}`, () => {
    const script = adapterScript(JOINED_FIXTURE);
    const jobs = dependencyJobs(script);
    expect(jobs.sort()).toEqual(["custody-denial-root", "test-darwin-gated", "test-unit"]);
    const failedUnit = { "test-unit": "failure", "test-darwin-gated": "success", "custody-denial-root": "success" };
    expect(
      execute(substitute(script, failedUnit), {
        DARWIN_RESULT: "success",
        FILTER_RESULT: "success",
        FILTER_MAC_TESTS: "main",
        EVENT_NAME: "pull_request",
      }).status,
    ).toBe(0);
    expect(() => checkCoverageGate(fixture("refused-adapter-joined-exit.yml"), GATE)).toThrow(
      `the required "Unit Tests" job "${ADAPTER_JOB_ID}" must run the canonical adapter script`,
    );
  });
});

// The two allowed skips of test-darwin-gated (flair#3559): in the merge queue,
// and on a pull request whose filter job succeeded and answered main. Every
// other result but success fails, and so does a skipped Mac job on any other
// event or beside any other filter answer on a pull request.
const EVENTS = ["pull_request", "merge_group", "push", "workflow_dispatch"];
const DARWIN_RESULTS = ["success", "skipped", "failure", "cancelled", ""];
const FILTER_RESULTS = ["success", "skipped", "failure", "cancelled", ""];
const MAC_TESTS = ["main", "here", "main ", "MAIN", undefined];

const ADAPTER_ENV = (loadYaml(readFileSync(ADAPTER_WORKFLOW, "utf8")) as WorkflowDoc).jobs?.[ADAPTER_JOB_ID]?.steps?.[0]?.env;

/** The adapter step's own `env:` in test.yml, evaluated for one event and one set of job results. */
function adapterEnv(event: string, darwin: string, filterResult: string, macTests: string | undefined): Record<string, string> {
  const ctx = {
    github: { event_name: event },
    needs: {
      "test-darwin-gated": { result: darwin },
      "launchd-lane-changes": { result: filterResult, outputs: macTests === undefined ? {} : { mac_tests: macTests } },
    },
  };
  return Object.fromEntries(Object.entries(ADAPTER_ENV ?? {}).map(([name, value]) => [name, toText(evaluateValue(value, ctx))]));
}

describe("workflow coverage-gate checker — the two allowed skips", () => {
  test.skipIf(!HAS_BASH).each([
    ["merge_group", "skipped", "skipped", undefined, "pass"],
    ["pull_request", "skipped", "success", "main", "pass"],
    ["pull_request", "skipped", "success", "here", "fail"],
    ["pull_request", "skipped", "skipped", undefined, "fail"],
    ["pull_request", "skipped", "failure", undefined, "fail"],
    ["push", "skipped", "skipped", undefined, "fail"],
    ["workflow_dispatch", "skipped", "skipped", undefined, "fail"],
    ...EVENTS.flatMap((event) => ["failure", "cancelled"].map((darwin) => [event, darwin, "success", "main", "fail"] as const)),
  ] as const)(`%s with the Mac job %s, the filter %s and its answer %s: %s${BASH_SKIP}`, (event, darwin, filterResult, macTests, expected) => {
    const script = adapterScript(ADAPTER_WORKFLOW);
    const result = execute(
      substitute(script, { "test-unit": "success", "test-darwin-gated": darwin, "custody-denial-root": "success" }),
      adapterEnv(event, darwin, filterResult, macTests),
    );
    expect(result.status).toBe(expected === "pass" ? 0 : 1);
  });

  test.skipIf(!HAS_BASH)(`passes only for success or one of the two allowed skips${BASH_SKIP}`, () => {
    const script = adapterScript(ADAPTER_WORKFLOW);
    const wrong: string[] = [];
    for (const event of EVENTS) {
      for (const darwin of DARWIN_RESULTS) {
        for (const filterResult of FILTER_RESULTS) {
          for (const macTests of MAC_TESTS) {
            const allowed =
              darwin === "success" ||
              (darwin === "skipped" && event === "merge_group") ||
              (darwin === "skipped" && event === "pull_request" && filterResult === "success" && macTests === "main");
            const result = execute(
              substitute(script, { "test-unit": "success", "test-darwin-gated": darwin, "custody-denial-root": "success" }),
              adapterEnv(event, darwin, filterResult, macTests),
            );
            if ((result.status === 0) !== allowed) {
              wrong.push(`event=${event} darwin=${darwin} filter=${filterResult} mac_tests=${JSON.stringify(macTests)} status=${String(result.status)}`);
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 30_000); // one bash per combination, 500 in all

  for (const [event, filterResult, macTests, notice] of [
    ["pull_request", "success", "main", "The Mac tests of this pull request run on main after the merge."],
    ["merge_group", "skipped", undefined, "The Mac tests do not run in the merge queue. They run on main after the merge."],
  ] as const) {
    test.skipIf(!HAS_BASH)(`an allowed skip on ${event} runs the adapter to its end and prints its notice${BASH_SKIP}`, () => {
      const script = adapterScript(ADAPTER_WORKFLOW);
      const run = (custody: string) =>
        execute(substitute(script, { "test-unit": "success", "test-darwin-gated": "skipped", "custody-denial-root": custody }), adapterEnv(event, "skipped", filterResult, macTests));
      expect(run("success").status).toBe(0);
      expect(run("success").stdout.split("\n").filter((line) => line.startsWith("::"))).toEqual([`::notice::${notice}`]);
      expect(run("failure").status).toBe(1);
    });
  }
});
