// flair#3463 — every workflow step whose `uses` is exactly
// ./.github/actions/socket-firewall sets a four-minute timeout, omits
// continue-on-error outside the fail-closed self-test, and is followed by no
// fail-open step outside the reviewed allowlist. Not checked (follow-ups in
// #3471): other spellings of that path, and workflow- or job-level defaults
// (shell, env) that a later step inherits.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { load as loadYaml } from "js-yaml";

const ROOT = join(import.meta.dir, "..", "..");
const WORKFLOW_DIR = join(ROOT, ".github", "workflows");
const ACTION = "./.github/actions/socket-firewall";
const TIMEOUT_MINUTES = 4;
// Without an if:, a later step runs under GitHub's implicit success(), so a
// failed firewall step skips it unless that firewall step continues on error.
// The rule is deliberately conservative and reads no expression: every later
// step with an explicit if:, whatever its condition, and every later step in
// the fail-closed self-test job, whose setup step continues on error, must be a
// reviewed step below. The allowlist is the gate; the package-install pattern
// is only an explanatory second check.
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

// A run: | block as js-yaml parses it: its lines joined by newlines, plus the
// final newline.
const script = (...lines: string[]): string => `${lines.join("\n")}\n`;

// The reviewed steps, enumerated from the real tree: today, every later step
// with an explicit if: and every later step in the fail-closed self-test job.
// Each entry names the workflow file, job id and step name (or uses when the
// step has no name), gives a one-line reason, and pins the step's own
// definition: every key except name, compared exactly (inherited workflow or
// job defaults are not compared). A later step under a reviewed name
// fails when its definition differs or when another step in its job has the
// same name.
export const ALLOWLIST: {
  file: string;
  job: string;
  step: string;
  reason: string;
  definition: Record<string, unknown>;
}[] = [
  {
    file: "migration-ci-lanes.yml",
    job: "downgrade-and-revert",
    step: "Upload diagnostics (failure only)",
    reason: "Attempts to upload diagnostics if files exist.",
    definition: {
      if: "failure()",
      uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
      with: {
        name: "downgrade-and-revert-diagnostics",
        path: "diagnostics/downgrade-and-revert/",
        "retention-days": 7,
        "if-no-files-found": "ignore",
      },
    },
  },
  {
    file: "migration-ci-lanes.yml",
    job: "snapshot-restore-drill",
    step: "Upload diagnostics (failure only)",
    reason: "Attempts to upload diagnostics if files exist.",
    definition: {
      if: "failure()",
      uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
      with: {
        name: "snapshot-restore-drill-diagnostics",
        path: "diagnostics/snapshot-restore-drill/",
        "retention-days": 7,
        "if-no-files-found": "ignore",
      },
    },
  },
  {
    file: "smoke.yml",
    job: "smoke",
    step: "Cleanup Docker",
    reason: "Attempts to stop and remove the smoke container, ignoring errors.",
    definition: {
      if: "always()",
      run: script(
        "docker stop harper-flair-smoke 2>/dev/null || true",
        "docker rm harper-flair-smoke 2>/dev/null || true",
      ),
    },
  },
  {
    file: "socket-firewall-action.yml",
    job: "fail-closed",
    step: "Assert a failed setup is retried and fails closed",
    reason: "reads the setup outcome and retry marker with shell tests; installs or runs no packages",
    definition: {
      if: "always()",
      env: { SETUP_OUTCOME: "${{ steps.setup.outcome }}" },
      run: script(
        'if [ "$SETUP_OUTCOME" != "failure" ]; then',
        "  echo \"::error::Fail-closed property broken: setup outcome was '$SETUP_OUTCOME', expected failure\"",
        "  exit 1",
        "fi",
        'if [ "${SOCKET_FIREWALL_RETRIED:-}" != "true" ]; then',
        '  echo "::error::Retry property broken: no retry marker after a failed setup"',
        "  exit 1",
        "fi",
      ),
    },
  },
  {
    file: "test.yml",
    job: "test-integration",
    step: "Upload Harper logs on failure",
    reason: "Attempts to upload archived Harper logs if present.",
    definition: {
      if: "failure()",
      uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
      with: {
        name: "harper-logs-shard-${{ matrix.shard }}",
        path: "${{ runner.temp }}/harper-logs",
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    },
  },
  {
    file: "test.yml",
    job: "pack-smoke",
    step: "Dump daemon logs (flair#1790)",
    reason:
      "Creates `daemon-logs/` and saves the last 400 lines of each existing daemon log using `tail` and `tee`.",
    definition: {
      if: "failure()",
      run: script(
        "set -u",
        "mkdir -p daemon-logs",
        "for f in system.log hdb.log; do",
        '  src="$HOME/.flair/data/log/$f"',
        '  if [ -f "$src" ]; then',
        '    echo "===== $f (last 400 lines) ====="',
        '    tail -n 400 "$src" | tee "daemon-logs/$f.tail"',
        "  else",
        '    echo "===== $f: not found at $src ====="',
        "  fi",
        "done",
      ),
    },
  },
  {
    file: "test.yml",
    job: "pack-smoke",
    step: "Upload daemon logs (flair#1790)",
    reason: "Attempts to upload the saved daemon-log tails.",
    definition: {
      if: "failure()",
      uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
      with: {
        name: "pack-smoke-daemon-logs-node${{ matrix.node-version }}",
        path: "daemon-logs/",
        "if-no-files-found": "warn",
        "retention-days": 7,
      },
    },
  },
];

const REVIEWED = new Map<string, (typeof ALLOWLIST)[number]>(
  ALLOWLIST.map((e) => [`${e.file} :: ${e.job} :: ${e.step}`, e]),
);

function stepLabel(step: Step): string {
  return typeof step.name === "string" ? step.name : String(step.uses ?? "");
}

// A step's definition: every key except name, the key it is listed under.
function definitionOf(step: Step): Record<string, unknown> {
  return Object.fromEntries(Object.entries(step).filter(([key]) => key !== "name"));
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
// without failing the job. The composite retries a failed first attempt if the
// warning step succeeds and the setup timeout has not expired.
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
      const label = stepLabel(later);
      const reviewed = REVIEWED.get(`${file} :: ${entry.jobId} :: ${label}`);
      const pattern =
        typeof later.run === "string" && PACKAGE_RUN.test(later.run)
          ? " and its run text matches a package-install pattern"
          : "";
      if (reviewed) {
        const named = entry.steps.filter((step) => stepLabel(step) === label).length;
        if (named !== 1) {
          violations.push(`${where}: reviewed name (${label}) is used by ${named} steps in the job, expected 1`);
        }
        if (!isDeepStrictEqual(definitionOf(later), reviewed.definition)) {
          violations.push(`${where}: later step (${label}) differs from its reviewed definition${pattern}`);
        }
        continue;
      }
      if (later.if === undefined && !failClosedJob) continue;
      const why = failClosedJob ? "follows the fail-closed self-test's setup step" : "has an explicit if:";
      violations.push(`${where}: later step (${label}) ${why}, is not on the reviewed allowlist${pattern}`);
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

  test("every step using ./.github/actions/socket-firewall in the real tree sets timeout-minutes: 4", () => {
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

  test("every later step with an explicit if:, and every later step in the fail-closed self-test, is on the reviewed allowlist", () => {
    expect(tree.filter((v) => v.includes("not on the reviewed allowlist"))).toEqual([]);
  });

  test("the allowlist has no duplicate keys, and each later step under a reviewed name keeps its pinned definition and is its job's only step with that name", () => {
    expect(REVIEWED.size).toBe(ALLOWLIST.length);
    expect(tree.filter((v) => v.includes("reviewed definition") || v.includes("reviewed name"))).toEqual([]);
  });
});

describe("flair#3463 — fixtures", () => {
  const wrap = (steps: string, job = "build") =>
    `jobs:\n  ${job}:\n    steps:\n${steps}`;
  const firewall = (extra = "", indent = "      ") =>
    `${indent}- uses: ./.github/actions/socket-firewall\n${indent}  timeout-minutes: 4\n${extra}`;
  const cleanup = (extra = "") =>
    `      - name: Cleanup Docker\n        if: always()\n        run: |\n          docker stop harper-flair-smoke 2>/dev/null || true\n          docker rm harper-flair-smoke 2>/dev/null || true\n${extra}`;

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
      "later step (Install native binary) has an explicit if:, is not on the reviewed allowlist",
    );
  });

  test("an unlisted failure-only log upload fails", () => {
    const text = wrap(
      `${firewall()}      - name: Upload logs\n        if: failure()\n        uses: actions/upload-artifact@v4\n`,
    );
    expect(check("fixture.yml", text).join("\n")).toContain(
      "(Upload logs) has an explicit if:, is not on the reviewed allowlist",
    );
  });

  test("a listed failure-only log upload passes", () => {
    const text = wrap(
      `${firewall()}      - name: Upload daemon logs (flair#1790)\n        if: failure()\n        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2\n        with:\n          name: pack-smoke-daemon-logs-node\${{ matrix.node-version }}\n          path: daemon-logs/\n          if-no-files-found: warn\n          retention-days: 7\n`,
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
      "(Retry setup) follows the fail-closed self-test's setup step, is not on the reviewed allowlist",
    );
  });

  test("a reviewed cleanup step that gains an install command fails", () => {
    const text = wrap(`${firewall()}${cleanup("          bun install\n")}`, "smoke");
    expect(check("smoke.yml", text).join("\n")).toContain(
      "later step (Cleanup Docker) differs from its reviewed definition and its run text matches a package-install pattern",
    );
  });

  test("a reviewed cleanup step passes alone and fails when a second step reuses its name", () => {
    expect(check("smoke.yml", wrap(`${firewall()}${cleanup()}`, "smoke"))).toEqual([]);
    const text = wrap(`${firewall()}${cleanup()}${cleanup()}`, "smoke");
    expect(check("smoke.yml", text).join("\n")).toContain(
      "reviewed name (Cleanup Docker) is used by 2 steps in the job, expected 1",
    );
  });

  test("an unlisted later step with a spaced always( ) condition fails", () => {
    const text = wrap(`${firewall()}      - name: Install packages\n        if: always( )\n        run: bun install\n`);
    expect(check("fixture.yml", text).join("\n")).toContain(
      "later step (Install packages) has an explicit if:, is not on the reviewed allowlist",
    );
  });

  test("an unlisted later step with a negated success() condition fails", () => {
    const text = wrap(`${firewall()}      - name: Install packages\n        if: \${{ !success() }}\n        run: bun install\n`);
    expect(check("fixture.yml", text).join("\n")).toContain(
      "later step (Install packages) has an explicit if:, is not on the reviewed allowlist",
    );
  });
});
