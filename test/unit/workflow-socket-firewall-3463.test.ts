// flair#3463 — every workflow step using ./.github/actions/socket-firewall sets
// a four-minute timeout, omits continue-on-error outside the fail-closed
// self-test, and is followed by no fail-open step outside the reviewed
// allowlist. Subsequent package installations must require successful setup.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";

const ROOT = join(import.meta.dir, "..", "..");
const WORKFLOW_DIR = join(ROOT, ".github", "workflows");
const ACTION = "./.github/actions/socket-firewall";
const TIMEOUT_MINUTES = 4;
// A step can run after the firewall step failed when its if: names always(),
// failure(), cancelled() or !cancelled(). The allowlist below is the gate; the
// package-install pattern is only an explanatory second check.
const FAIL_OPEN_IF = /always\(\)|failure\(\)|cancelled\(\)/;
const PACKAGE_RUN = /\b(?:bun|npm|pnpm|yarn)\s+(?:install|i|ci|add|x)\b|\bbunx\b|\bnpx\b/;

type Step = {
  name?: unknown;
  uses?: unknown;
  run?: unknown;
  if?: unknown;
  id?: unknown;
  "timeout-minutes"?: unknown;
  "continue-on-error"?: unknown;
};
type Workflow = { jobs?: Record<string, { steps?: Step[] }> };
type FirewallStep = { file: string; jobId: string; index: number; steps: Step[]; step: Step };

// Every step that can run after a firewall step fails, enumerated from the
// real tree and reviewed: workflow file, job id, and step name (or uses when
// the step has no name), with a one-line reason. An unlisted such step fails.
export const ALLOWLIST: { file: string; job: string; step: string; reason: string }[] = [
  {
    file: "migration-ci-lanes.yml",
    job: "downgrade-and-revert",
    step: "Upload diagnostics (failure only)",
    reason: "posts workspace files with upload-artifact; installs or runs no packages",
  },
  {
    file: "migration-ci-lanes.yml",
    job: "snapshot-restore-drill",
    step: "Upload diagnostics (failure only)",
    reason: "posts workspace files with upload-artifact; installs or runs no packages",
  },
  {
    file: "smoke.yml",
    job: "smoke",
    step: "Cleanup Docker",
    reason: "stops and removes the job's smoke container with docker; installs or runs no packages",
  },
  {
    file: "socket-firewall-action.yml",
    job: "fail-closed",
    step: "Assert a failed setup is retried and fails closed",
    reason: "reads the setup outcome and retry marker with shell tests; installs or runs no packages",
  },
  {
    file: "test.yml",
    job: "test-integration",
    step: "Upload Harper logs on failure",
    reason: "posts Harper log files with upload-artifact; installs or runs no packages",
  },
  {
    file: "test.yml",
    job: "pack-smoke",
    step: "Dump daemon logs (flair#1790)",
    reason: "copies daemon log files into the workspace with mkdir and cp; installs or runs no packages",
  },
  {
    file: "test.yml",
    job: "pack-smoke",
    step: "Upload daemon logs (flair#1790)",
    reason: "posts the copied daemon logs with upload-artifact; installs or runs no packages",
  },
];

const ALLOWED_KEYS = new Set(ALLOWLIST.map((e) => `${e.file} :: ${e.job} :: ${e.step}`));

function stepLabel(step: Step): string {
  return typeof step.name === "string" ? step.name : String(step.uses ?? "");
}

function readWorkflow(file: string): Workflow {
  return loadYaml(readFileSync(join(WORKFLOW_DIR, file), "utf8")) as Workflow;
}

export function firewallSteps(file: string, workflow: Workflow): FirewallStep[] {
  const found: FirewallStep[] = [];
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    const steps = job?.steps ?? [];
    steps.forEach((step, index) => {
      if (step?.uses === ACTION) found.push({ file, jobId, index, steps, step });
    });
  }
  return found;
}

// The fail-closed job's own setup step is the one step allowed to continue on
// error, so the next step can assert the expected failure and retry marker
// without failing the job; the composite itself retries a failed first attempt.
function isFailClosedSetup(entry: FirewallStep): boolean {
  return (
    entry.file === "socket-firewall-action.yml" &&
    entry.jobId === "fail-closed" &&
    entry.step.id === "setup"
  );
}

export function workflowViolations(file: string, workflow: Workflow, text: string): string[] {
  const violations: string[] = [];
  const steps = firewallSteps(file, workflow);
  const lineCount = (text.match(/^\s*-\s*uses:\s*\.\/\.github\/actions\/socket-firewall\s*$/gm) ?? []).length;
  if (steps.length !== lineCount) {
    violations.push(`${file}: parsed ${steps.length} firewall steps but counted ${lineCount} step lines`);
  }
  for (const entry of steps) {
    const where = `${file} job ${entry.jobId} step ${entry.index}`;
    if (entry.step["timeout-minutes"] !== TIMEOUT_MINUTES) {
      violations.push(`${where}: timeout-minutes is ${String(entry.step["timeout-minutes"])}, expected ${TIMEOUT_MINUTES}`);
    }
    if (entry.step["continue-on-error"] !== undefined && !isFailClosedSetup(entry)) {
      violations.push(`${where}: continue-on-error is set`);
    }
    const failClosedJob = isFailClosedSetup(entry);
    for (const later of entry.steps.slice(entry.index + 1)) {
      const failOpen = typeof later.if === "string" && FAIL_OPEN_IF.test(later.if);
      if (!failOpen && !failClosedJob) continue;
      const label = stepLabel(later);
      if (!ALLOWED_KEYS.has(`${file} :: ${entry.jobId} :: ${label}`)) {
        const text = typeof later.run === "string" && PACKAGE_RUN.test(later.run) ? " and its run text matches a package-install pattern" : "";
        violations.push(`${where}: later step (${label}) can run after a failed firewall step, is not on the reviewed allowlist${text}`);
      }
    }
  }
  return violations;
}

function check(file: string, text: string): string[] {
  return workflowViolations(file, loadYaml(text) as Workflow, text);
}

describe("flair#3463 — socket-firewall workflow steps", () => {
  const files = readdirSync(WORKFLOW_DIR).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
  const tree = files.flatMap((file) => check(file, readFileSync(join(WORKFLOW_DIR, file), "utf8")));

  test("every firewall step in the real tree sets timeout-minutes: 4", () => {
    expect(tree.filter((v) => v.includes("timeout-minutes"))).toEqual([]);
    let parsed = 0;
    let lines = 0;
    for (const file of files) {
      const text = readFileSync(join(WORKFLOW_DIR, file), "utf8");
      parsed += firewallSteps(file, loadYaml(text) as Workflow).length;
      lines += (text.match(/^\s*-\s*uses:\s*\.\/\.github\/actions\/socket-firewall\s*$/gm) ?? []).length;
    }
    expect(parsed).toBeGreaterThan(0);
    expect(parsed).toBe(lines);
  });

  test("no firewall step continues on error except the fail-closed job's setup step", () => {
    expect(tree.filter((v) => v.includes("continue-on-error"))).toEqual([]);
  });

  test("every later step that can run after a failed firewall step is on the reviewed allowlist", () => {
    expect(tree.filter((v) => v.includes("not on the reviewed allowlist"))).toEqual([]);
  });
});

describe("flair#3463 — fixtures", () => {
  const wrap = (steps: string, job = "build") =>
    `jobs:\n  ${job}:\n    steps:\n${steps}`;
  const firewall = (extra = "", indent = "      ") =>
    `${indent}- uses: ./.github/actions/socket-firewall\n${indent}  timeout-minutes: 4\n${extra}`;

  test("a workflow missing the timeout key fails", () => {
    const text = wrap("      - uses: ./.github/actions/socket-firewall\n");
    expect(check("fixture.yml", text).join("\n")).toContain("timeout-minutes is undefined");
  });

  test("a timeout of 40 fails", () => {
    const text = wrap("      - uses: ./.github/actions/socket-firewall\n        timeout-minutes: 40\n");
    expect(check("fixture.yml", text).join("\n")).toContain("timeout-minutes is 40, expected 4");
  });

  test("a test.yml-style step with continue-on-error fails", () => {
    const text = wrap(`${firewall()}        continue-on-error: true\n`, "test-integration");
    expect(check("test.yml", text).join("\n")).toContain("continue-on-error is set");
  });

  test("an always() step running the install-llama-native helper after the firewall step fails", () => {
    const text = wrap(
      `${firewall()}      - name: Install native binary\n        if: always()\n        run: node scripts/ci/install-llama-native.mjs\n`,
    );
    expect(check("fixture.yml", text).join("\n")).toContain(
      "later step (Install native binary) can run after a failed firewall step, is not on the reviewed allowlist",
    );
  });

  test("an unlisted failure-only log upload fails", () => {
    const text = wrap(
      `${firewall()}      - name: Upload logs\n        if: failure()\n        uses: actions/upload-artifact@v4\n`,
    );
    expect(check("fixture.yml", text).join("\n")).toContain(
      "(Upload logs) can run after a failed firewall step, is not on the reviewed allowlist",
    );
  });

  test("a listed failure-only log upload passes", () => {
    const text = wrap(
      `${firewall()}      - name: Upload daemon logs (flair#1790)\n        if: failure()\n        uses: actions/upload-artifact@v4\n`,
      "pack-smoke",
    );
    expect(check("test.yml", text)).toEqual([]);
  });

  test("an unlisted later step in a fail-closed-style job fails", () => {
    const text = wrap(
      `      - uses: ./.github/actions/socket-firewall\n        timeout-minutes: 4\n        id: setup\n        continue-on-error: true\n      - name: Retry setup\n        run: sfw --help\n`,
      "fail-closed",
    );
    expect(check("socket-firewall-action.yml", text).join("\n")).toContain(
      "(Retry setup) can run after a failed firewall step, is not on the reviewed allowlist",
    );
  });
});
