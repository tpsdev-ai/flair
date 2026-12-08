// Black-box self-tests for scripts/ci/mutation-manifests.mjs.
//
// Every case builds a fixture repository under a temporary root, writes one
// manifest, runs the real runner, and asserts the named error code (or the
// successful report). Fixture suites end in `.fixture` so the repo's own test
// discovery does not run them; materialize() strips that suffix.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const HERE = import.meta.dir;
const REPO = join(HERE, "..", "..");
const RUNNER = join(REPO, "scripts", "ci", "mutation-manifests.mjs");

interface RunnerError {
  code: string;
  message: string;
  id?: string;
}

interface RunnerReport {
  ok: boolean;
  errors: RunnerError[];
  entries: Array<{ id: string; ok: boolean; code: string | null; phases: Record<string, number> }>;
}

interface RunResult {
  status: number | null;
  report: RunnerReport;
  stderr: string;
}

let root = "";
let baseRepo = "";
let dirtyRepo = "";
let fakeBin = "";

function materialize(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(source)) {
    const from = join(source, name);
    const to = join(destination, name.endsWith(".fixture") ? name.slice(0, -".fixture".length) : name);
    const stat = statSync(from);
    if (stat.isDirectory()) materialize(from, to);
    else copyFileSync(from, to);
  }
}

function git(repo: string, args: string[]): void {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
}

function initRepo(repo: string): void {
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "fixture@example.test"]);
  git(repo, ["config", "user.name", "fixture"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "fixture"]);
}

function writeManifest(name: string, entries: unknown[]): string {
  const dir = join(root, "manifests");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify({ version: 1, entries }, null, 2));
  return path;
}

function writeRawManifest(name: string, body: unknown): string {
  const dir = join(root, "manifests");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify(body, null, 2));
  return path;
}

function runRunner(
  repo: string,
  manifest: string | null,
  env: Record<string, string | undefined> = {},
): RunResult {
  const args = [RUNNER, "--repo", repo];
  if (manifest) args.push("--manifest", manifest);
  const result = spawnSync("node", args, {
    encoding: "utf8",
    timeout: 180_000,
    env: { ...process.env, ...env },
  });
  const lines = (result.stdout ?? "").trim().split("\n").filter(Boolean);
  let report: RunnerReport = { ok: false, errors: [{ code: "NO_JSON", message: "no report" }], entries: [] };
  try {
    report = JSON.parse(lines.at(-1) ?? "") as RunnerReport;
  } catch {
    report = {
      ok: false,
      errors: [{ code: "NO_JSON", message: (result.stdout ?? "") + (result.stderr ?? "") }],
      entries: [],
    };
  }
  return { status: result.status, report, stderr: result.stderr ?? "" };
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "valid",
    file: "src/math.ts",
    old: "return a + b;",
    new: "return a - b;",
    profile: "integration",
    suite: "test/integration/valid.test.ts",
    test: "math adds numbers",
    expect: "Received: -1",
    ...overrides,
  };
}

function expectCode(result: RunResult, code: string): void {
  expect(result.report.ok).toBe(false);
  const codes = result.report.errors.map((error) => error.code);
  expect(codes).toContain(code);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "mutation-selftest."));

  baseRepo = join(root, "base");
  materialize(join(HERE, "fixtures", "base"), baseRepo);
  symlinkSync("math.ts", join(baseRepo, "src", "link.ts"));
  initRepo(baseRepo);

  dirtyRepo = join(root, "dirty-build");
  materialize(join(HERE, "fixtures", "dirty-build"), dirtyRepo);
  initRepo(dirtyRepo);

  fakeBin = join(root, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const quotedBun = `'${process.execPath.replace(/'/g, "'\\''")}'`;
  writeFileSync(
    join(fakeBin, "bun"),
    [
      "#!/bin/sh",
      `${quotedBun} "$@"`,
      "status=$?",
      'out=""',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    --reporter-outfile=*) out="${arg#--reporter-outfile=}" ;;',
      "  esac",
      "done",
      'if [ -n "$out" ]; then printf "%s\\n" "not xml" > "$out"; fi',
      'exit "$status"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("mutation-manifests runner", () => {
  test("a valid entry passes", () => {
    const result = runRunner(baseRepo, writeManifest("valid", [entry()]));
    expect(result.report.errors).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.status).toBe(0);
  });

  test("surviving mutation is E_MUTATION_SURVIVED", () => {
    const result = runRunner(baseRepo, writeManifest("surviving", [entry({ new: "return b + a;" })]));
    expectCode(result, "E_MUTATION_SURVIVED");
  });

  test("wrong failure text is E_FAILURE_TEXT", () => {
    const result = runRunner(baseRepo, writeManifest("wrong-text", [entry({ expect: "Received: 999" })]));
    expectCode(result, "E_FAILURE_TEXT");
  });

  test("stale old text is E_OLD_NOT_FOUND", () => {
    const result = runRunner(baseRepo, writeManifest("stale", [entry({ old: "return a + c;" })]));
    expectCode(result, "E_OLD_NOT_FOUND");
  });

  test("duplicate old text is E_OLD_DUPLICATE", () => {
    const result = runRunner(baseRepo, writeManifest("duplicate", [entry({ old: "a: number" })]));
    expectCode(result, "E_OLD_DUPLICATE");
  });

  test("empty old text is E_OLD_EMPTY", () => {
    const result = runRunner(baseRepo, writeManifest("empty-old", [entry({ old: "" })]));
    expectCode(result, "E_OLD_EMPTY");
  });

  test("new equal to old is E_NEW_EQUALS_OLD", () => {
    const result = runRunner(baseRepo, writeManifest("same", [entry({ new: "return a + b;" })]));
    expectCode(result, "E_NEW_EQUALS_OLD");
  });

  test("path outside the source roots is E_PATH_OUTSIDE_SOURCE", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("outside", [entry({ file: "test/integration/valid.test.ts" })]),
    );
    expectCode(result, "E_PATH_OUTSIDE_SOURCE");
  });

  test("a symlinked path component is E_SYMLINK", () => {
    const result = runRunner(baseRepo, writeManifest("symlink", [entry({ file: "src/link.ts" })]));
    expectCode(result, "E_SYMLINK");
  });

  test("a missing suite is E_SUITE", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("suite", [entry({ suite: "test/integration/nope.test.ts" })]),
    );
    expectCode(result, "E_SUITE");
  });

  test("a timeout-only failure is E_TIMEOUT", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("timeout", [entry({ suite: "test/integration/timeout.test.ts", test: "slow" })]),
    );
    expectCode(result, "E_TIMEOUT");
  });

  test("a hook failure is E_HOOK_FAILURE", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("hook", [entry({ suite: "test/integration/hook.test.ts" })]),
    );
    expectCode(result, "E_HOOK_FAILURE");
  });

  test("a different test failing is E_OTHER_TEST_FAILED", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("other", [
        entry({ suite: "test/integration/other.test.ts", test: "a > b c" }),
      ]),
    );
    expectCode(result, "E_OTHER_TEST_FAILED");
  });

  test("a build-breaking mutation is E_BUILD", () => {
    const result = runRunner(baseRepo, writeManifest("build-break", [entry({ new: "return a + ;" })]));
    expectCode(result, "E_BUILD");
  });

  test("zero matched tests is E_ZERO_TESTS", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("zero", [
        entry({ suite: "test/integration/zero.test.ts", test: "math absent test" }),
      ]),
    );
    expectCode(result, "E_ZERO_TESTS");
  });

  test("more than one executed test is E_MULTIPLE_TESTS", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("multiple", [
        entry({ suite: "test/integration/multiple.test.ts", test: "math adds numbers twice" }),
      ]),
    );
    expectCode(result, "E_MULTIPLE_TESTS");
  });

  test("an unparseable report is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("unparseable", [entry()]), {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("residue from the first pristine run is E_RESIDUE", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("residue", [
        entry({
          suite: "test/integration/residue.test.ts",
          test: "writes residue then fails on the second run",
          expect: "Expected: true",
        }),
      ]),
    );
    expectCode(result, "E_RESIDUE");
  });

  test("a dirty restore is E_DIRTY_RESTORE", () => {
    const result = runRunner(
      dirtyRepo,
      writeManifest("dirty-restore", [
        entry({ suite: "test/integration/valid.test.ts" }),
      ]),
    );
    expectCode(result, "E_DIRTY_RESTORE");
  });

  test("an unknown entry field is E_UNKNOWN_FIELD", () => {
    const result = runRunner(baseRepo, writeManifest("unknown-field", [entry({ extra: true })]));
    expectCode(result, "E_UNKNOWN_FIELD");
  });

  test("a missing entry field is E_MISSING_FIELD", () => {
    const incomplete = entry();
    delete incomplete.expect;
    const result = runRunner(baseRepo, writeManifest("missing-field", [incomplete]));
    expectCode(result, "E_MISSING_FIELD");
  });

  test("a short expect is E_EXPECT_SHORT", () => {
    const result = runRunner(baseRepo, writeManifest("short-expect", [entry({ expect: "short" })]));
    expectCode(result, "E_EXPECT_SHORT");
  });

  test("an unknown profile is E_PROFILE", () => {
    const result = runRunner(baseRepo, writeManifest("profile", [entry({ profile: "shell" })]));
    expectCode(result, "E_PROFILE");
  });

  test("duplicate ids are E_DUPLICATE_ID", () => {
    const result = runRunner(baseRepo, writeManifest("duplicate-id", [entry(), entry()]));
    expectCode(result, "E_DUPLICATE_ID");
  });

  test("an unsupported version is E_VERSION", () => {
    const result = runRunner(baseRepo, writeRawManifest("version", { version: 2, entries: [entry()] }));
    expectCode(result, "E_VERSION");
  });

  test("an unknown top-level field is E_UNKNOWN_FIELD", () => {
    const result = runRunner(
      baseRepo,
      writeRawManifest("unknown-top", { version: 1, entries: [entry()], extra: true }),
    );
    expectCode(result, "E_UNKNOWN_FIELD");
  });

  test("no discovered manifests is E_NO_MANIFESTS", () => {
    const result = runRunner(baseRepo, null);
    expectCode(result, "E_NO_MANIFESTS");
  });

  test("a dirty caller is E_CALLER_DIRTY", () => {
    const dirtyCaller = join(root, "dirty-caller");
    cpSync(baseRepo, dirtyCaller, { recursive: true });
    writeFileSync(join(dirtyCaller, "untracked.txt"), "dirty");
    const result = runRunner(dirtyCaller, writeManifest("dirty-caller", [entry()]));
    expectCode(result, "E_CALLER_DIRTY");
  });
});
