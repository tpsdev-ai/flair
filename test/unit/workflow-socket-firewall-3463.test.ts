// flair#3463 — every workflow step that installs the socket firewall carries a
// four-minute timeout and fails the job closed: no later fail-open step may
// install or run packages after a hung setup.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";

const ROOT = join(import.meta.dir, "..", "..");
const WORKFLOW_DIR = join(ROOT, ".github", "workflows");
const ACTION = "./.github/actions/socket-firewall";
const TIMEOUT_MINUTES = 4;
const FAIL_OPEN_IF = /always\(\)|failure\(\)|!cancelled\(\)/;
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
// error: it exists to observe a failed setup and retry it.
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
    for (const later of entry.steps.slice(entry.index + 1)) {
      if (typeof later.if === "string" && FAIL_OPEN_IF.test(later.if) && typeof later.run === "string" && PACKAGE_RUN.test(later.run)) {
        violations.push(`${where}: fail-open step after it (${String(later.name ?? "unnamed")}) installs packages`);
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

  test("no later fail-open step installs packages after a firewall step", () => {
    expect(tree.filter((v) => v.includes("fail-open step"))).toEqual([]);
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

  test("an always() bun install after the firewall step fails", () => {
    const text = wrap(`${firewall()}      - name: Restore caches\n        if: always()\n        run: bun install\n`);
    expect(check("fixture.yml", text).join("\n")).toContain("fail-open step after it (Restore caches)");
  });

  test("a failure-only log upload after the firewall step passes", () => {
    const text = wrap(
      `${firewall()}      - name: Upload logs\n        if: failure()\n        uses: actions/upload-artifact@v4\n`,
    );
    expect(check("fixture.yml", text)).toEqual([]);
  });
});
