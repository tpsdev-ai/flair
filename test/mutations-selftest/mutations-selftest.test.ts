// Black-box self-tests for scripts/ci/mutation-manifests.mjs.
//
// Most cases run the runner against fixture repositories built once in beforeAll;
// some build their own directory or pass no repository. Each writes the manifest
// it needs, if any. Fixture suites end in `.fixture` so the repo's own test
// discovery does not run them; materialize() strips that suffix.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  readFileSync,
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
import { join, resolve, sep } from "node:path";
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
let envRepo = "";
let timeoutRepo = "";
let restoreRepo = "";
let stagedRepo = "";
let residueTargetRepo = "";
let suiteLinkRepo = "";
let suiteSwapRepo = "";
let suiteSwapRunRepo = "";
let sourceSwapRepo = "";
let indexFlagRepo = "";
let skipWorktreeRepo = "";
let fakeBin = "";
let truncatedBin = "";
let malformedBin = "";
let prefixBin = "";
let offlineBin = "";
let installFailBin = "";
let installTimeoutBin = "";
let buildTimeoutBin = "";
let twoRootsBin = "";
let invalidTagBin = "";
let commentCaseBin = "";
let commentSkippedBin = "";
let nestedFailureBin = "";
let uneditedBin = "";
let unknownEntityBin = "";
let rawAmpBin = "";
let duplicateAttrBin = "";
let cdataBin = "";
let piBin = "";
let doctypeBin = "";
let otherRootBin = "";
let zeroRefBin = "";
let surrogateRefBin = "";
let rawNulBin = "";
let rawNonCharBin = "";
let protoAttrBin = "";
let textCloseBin = "";
let textWithoutCloseBin = "";
let attributeCloseBin = "";
let hexRefBin = "";
let escapedReferenceBin = "";
let escapedOutOfRangeBin = "";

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
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
  };
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    env,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
}

function directoryBytes(directory: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const relative = prefix + name;
      if (statSync(path).isDirectory()) visit(path, relative + "/");
      else files[relative] = readFileSync(path).toString("base64");
    }
  };
  visit(directory, "");
  return files;
}

function initRepo(repo: string): void {
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "fixture@example.test"]);
  git(repo, ["config", "user.name", "fixture"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "fixture"]);
}

function makePhaseBuildTimeoutBin(name: string, counterPath: string, targetBuild: number): string {
  const bin = join(root, name);
  mkdirSync(bin, { recursive: true });
  const quotedBun = `'${process.execPath.replace(/'/g, "'\\''")}'`;
  writeFileSync(
    join(bin, "bun"),
    [
      "#!/bin/sh",
      'if [ "$1" = "run" ] && [ "$2" = "build" ]; then',
      "  n=0",
      `  if [ -f '${counterPath}' ]; then n=$(cat '${counterPath}'); fi`,
      "  n=$((n + 1))",
      `  printf '%s' "$n" > '${counterPath}'`,
      `  if [ "$n" = "${targetBuild}" ]; then exec sleep 8; fi`,
      "fi",
      `${quotedBun} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
}

function makePhaseTestTimeoutBin(name: string, counterPath: string, targetRun: number): string {
  const bin = join(root, name);
  mkdirSync(bin, { recursive: true });
  const quotedBun = `'${process.execPath.replace(/'/g, "'\\''")}'`;
  writeFileSync(
    join(bin, "bun"),
    [
      "#!/bin/sh",
      'if [ "$1" = "test" ]; then',
      "  n=0",
      `  if [ -f '${counterPath}' ]; then n=$(cat '${counterPath}'); fi`,
      "  n=$((n + 1))",
      `  printf '%s' "$n" > '${counterPath}'`,
      `  if [ "$n" = "${targetRun}" ]; then exec sleep 8; fi`,
      "fi",
      `${quotedBun} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
}

function makeSkipReportAtTestRunBin(name: string, counterPath: string, skipRun: number): string {
  const bin = join(root, name);
  mkdirSync(bin, { recursive: true });
  const quotedBun = `'${process.execPath.replace(/'/g, "'\\''")}'`;
  writeFileSync(
    join(bin, "bun"),
    [
      "#!/bin/sh",
      "n=0",
      'if [ "$1" = "test" ]; then',
      `  if [ -f '${counterPath}' ]; then n=$(cat '${counterPath}'); fi`,
      "  n=$((n + 1))",
      `  printf '%s' "$n" > '${counterPath}'`,
      "fi",
      `${quotedBun} "$@"`,
      "status=$?",
      `if [ "$1" = "test" ] && [ "$n" = "${skipRun}" ]; then`,
      '  for arg in "$@"; do',
      '    case "$arg" in',
      '      --reporter-outfile=*) rm -f "${arg#--reporter-outfile=}" ;;',
      "    esac",
      "  done",
      "fi",
      'exit "$status"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
}

function makeAbnormalExitBin(name: string, counterPath: string): string {
  const bin = join(root, name);
  mkdirSync(bin, { recursive: true });
  const quotedBun = `'${process.execPath.replace(/'/g, "'\\''")}'`;
  writeFileSync(
    join(bin, "bun"),
    [
      "#!/bin/sh",
      'if [ "$1" = "test" ]; then',
      "  n=0",
      `  if [ -f '${counterPath}' ]; then n=$(cat '${counterPath}'); fi`,
      "  n=$((n + 1))",
      `  printf '%s' "$n" > '${counterPath}'`,
      '  if [ "$n" = "3" ]; then',
      `    ${quotedBun} "$@"`,
      "    kill -KILL $$",
      "  fi",
      "fi",
      `${quotedBun} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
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

function runRunnerArgs(args: string[], env: Record<string, string | undefined> = {}): RunResult {
  const result = spawnSync("node", [RUNNER, ...args], {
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

function runRunner(
  repo: string,
  manifest: string | null,
  env: Record<string, string | undefined> = {},
): RunResult {
  const args = ["--repo", repo];
  if (manifest) args.push("--manifest", manifest);
  return runRunnerArgs(args, env);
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
  expect(result.status).not.toBe(0);
  expect(result.report.ok).toBe(false);
  const codes = result.report.errors.map((error) => error.code);
  expect(codes).toContain(code);
}

function expectCodeAndMessage(result: RunResult, code: string, text: string): void {
  expectCode(result, code);
  const messages = result.report.errors.map((error) => error.message).join("\n");
  expect(messages).toContain(text);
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

  envRepo = join(root, "env");
  materialize(join(HERE, "fixtures", "env"), envRepo);
  initRepo(envRepo);

  timeoutRepo = join(root, "timeout");
  materialize(join(HERE, "fixtures", "timeout"), timeoutRepo);
  initRepo(timeoutRepo);

  restoreRepo = join(root, "restore-fail");
  materialize(join(HERE, "fixtures", "restore-fail"), restoreRepo);
  initRepo(restoreRepo);

  stagedRepo = join(root, "staged");
  materialize(join(HERE, "fixtures", "staged"), stagedRepo);
  initRepo(stagedRepo);

  residueTargetRepo = join(root, "residue-target");
  materialize(join(HERE, "fixtures", "residue-target"), residueTargetRepo);
  initRepo(residueTargetRepo);

  suiteLinkRepo = join(root, "suite-link");
  materialize(join(HERE, "fixtures", "base"), suiteLinkRepo);
  const outsideSuiteDir = join(root, "outside-suite");
  mkdirSync(outsideSuiteDir, { recursive: true });
  writeFileSync(
    join(outsideSuiteDir, "suite.test.ts"),
    [
      'import { expect, test } from "bun:test";',
      "",
      'test("math adds numbers", () => {',
      "  expect(1).toBe(1);",
      "});",
      "",
    ].join("\n"),
  );
  symlinkSync(outsideSuiteDir, join(suiteLinkRepo, "test", "outside-suite"));
  initRepo(suiteLinkRepo);

  suiteSwapRepo = join(root, "suite-swap");
  materialize(join(HERE, "fixtures", "suite-swap"), suiteSwapRepo);
  initRepo(suiteSwapRepo);

  suiteSwapRunRepo = join(root, "suite-swap-run");
  materialize(join(HERE, "fixtures", "suite-swap-run"), suiteSwapRunRepo);
  initRepo(suiteSwapRunRepo);

  sourceSwapRepo = join(root, "source-swap");
  materialize(join(HERE, "fixtures", "source-swap"), sourceSwapRepo);
  initRepo(sourceSwapRepo);

  indexFlagRepo = join(root, "index-flag");
  materialize(join(HERE, "fixtures", "index-flag"), indexFlagRepo);
  initRepo(indexFlagRepo);

  skipWorktreeRepo = join(root, "skip-worktree");
  materialize(join(HERE, "fixtures", "skip-worktree"), skipWorktreeRepo);
  initRepo(skipWorktreeRepo);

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

  const makeReportBin = (name: string, body: string): string => {
    const bin = join(root, name);
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "bun"),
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
        `if [ -n "$out" ]; then printf '%s\\n' '${body}' > "$out"; fi`,
        'exit "$status"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return bin;
  };

  truncatedBin = makeReportBin(
    "truncated-bin",
    '<testsuites><testcase name="adds numbers" classname="math" />',
  );
  malformedBin = makeReportBin(
    "malformed-bin",
    '<testsuites><testcase name="adds numbers" classname="math" /><dangling></testsuites>',
  );
  prefixBin = makeReportBin(
    "prefix-bin",
    'prefix<testsuites><testcase name="adds numbers" classname="math" /></testsuites>',
  );

  offlineBin = join(root, "offline-bin");
  mkdirSync(offlineBin, { recursive: true });
  writeFileSync(
    join(offlineBin, "bun"),
    [
      "#!/bin/sh",
      'if [ "$1" = "install" ]; then',
      '  case " $* " in',
      '    *" --offline "*) ;;',
      '    *) echo "install ran without --offline" >&2; exit 42 ;;',
      "  esac",
      "fi",
      `${quotedBun} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  installFailBin = join(root, "install-fail-bin");
  mkdirSync(installFailBin, { recursive: true });
  writeFileSync(
    join(installFailBin, "bun"),
    [
      "#!/bin/sh",
      'if [ "$1" = "install" ]; then echo "install requested failure" >&2; exit 42; fi',
      `${quotedBun} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  const makeDelayBin = (name: string, condition: string): string => {
    const bin = join(root, name);
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "bun"),
      ["#!/bin/sh", condition, `${quotedBun} "$@"`, ""].join("\n"),
      { mode: 0o755 },
    );
    return bin;
  };

  installTimeoutBin = makeDelayBin(
    "install-timeout-bin",
    'if [ "$1" = "install" ]; then exec sleep 0.7; fi',
  );
  buildTimeoutBin = makeDelayBin(
    "build-timeout-bin",
    'if [ "$1" = "run" ] && [ "$2" = "build" ]; then exec sleep 8; fi',
  );

  twoRootsBin = makeReportBin(
    "two-roots-bin",
    '<?xml version="1.0" encoding="UTF-8"?><testsuites name="bun test" /><testsuites name="bun test"><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math" /></testsuite></testsuites>',
  );
  invalidTagBin = makeReportBin(
    "invalid-tag-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math" broken></testcase></testsuite></testsuites>',
  );
  commentCaseBin = makeReportBin(
    "comment-case-bin",
    '<?xml version="1.0" encoding="UTF-8"?><testsuites><!-- <testcase name="adds numbers" classname="math" /> --></testsuites>',
  );
  commentSkippedBin = makeReportBin(
    "comment-skipped-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math"><!-- <skipped /> --></testcase></testsuite></testsuites>',
  );
  nestedFailureBin = makeReportBin(
    "nested-failure-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testsuite name="math"><testcase name="adds numbers" classname="math"><system-out><failure type="AssertionError" message="nested failure" /></system-out></testcase></testsuite></testsuite></testsuites>',
  );
  unknownEntityBin = makeReportBin(
    "unknown-entity-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math"><system-out>&nbsp;</system-out></testcase></testsuite></testsuites>',
  );
  rawAmpBin = makeReportBin(
    "raw-amp-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts" note="a & b"><testcase name="adds numbers" classname="math" /></testsuite></testsuites>',
  );
  duplicateAttrBin = makeReportBin(
    "duplicate-attr-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math" name="adds numbers" /></testsuite></testsuites>',
  );
  cdataBin = makeReportBin(
    "cdata-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math"><![CDATA[x]]></testcase></testsuite></testsuites>',
  );
  piBin = makeReportBin(
    "pi-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><?process data?><testcase name="adds numbers" classname="math" /></testsuite></testsuites>',
  );
  doctypeBin = makeReportBin(
    "doctype-bin",
    '<!DOCTYPE testsuites><testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math" /></testsuite></testsuites>',
  );
  otherRootBin = makeReportBin(
    "other-root-bin",
    '<testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math" /></testsuite>',
  );
  zeroRefBin = makeReportBin(
    "zero-ref-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math"><system-out>&#0;</system-out></testcase></testsuite></testsuites>',
  );
  surrogateRefBin = makeReportBin(
    "surrogate-ref-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math"><system-out>&#xD800;</system-out></testcase></testsuite></testsuites>',
  );
  protoAttrBin = makeReportBin(
    "proto-attr-bin",
    '<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math" __proto__="a" __proto__="b" /></testsuite></testsuites>',
  );

  const makeCopyReportBin = (name: string, reportPath: string): string => {
    const bin = join(root, name);
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "bun"),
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
        `if [ -n "$out" ]; then cat '${reportPath}' > "$out"; fi`,
        'exit "$status"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return bin;
  };

  const uneditedReport = join(root, "unedited-bun-report.xml");
  const generated = spawnSync(
    process.execPath,
    [
      "test",
      "test/integration/valid.test.ts",
      "-t",
      "^math adds numbers$",
      "--reporter=junit",
      `--reporter-outfile=${uneditedReport}`,
    ],
    { cwd: baseRepo, encoding: "utf8", timeout: 60_000 },
  );
  if (generated.status !== 0) {
    throw new Error(`unedited report generation failed: ${generated.stderr || generated.stdout}`);
  }
  uneditedBin = makeCopyReportBin("unedited-bin", uneditedReport);

  const reportWith = (name: string, body: string): string => {
    const path = join(root, name);
    writeFileSync(
      path,
      `<testsuites><testsuite name="test/integration/valid.test.ts"><testcase name="adds numbers" classname="math"><system-out>${body}</system-out></testcase></testsuite></testsuites>`,
    );
    return path;
  };
  textCloseBin = makeCopyReportBin("text-close-bin", reportWith("text-close.xml", "marker ]]> end"));
  textWithoutCloseBin = makeCopyReportBin("text-without-close-bin", reportWith("text-without-close.xml", "marker  end"));
  attributeCloseBin = makeReportBin("attribute-close-bin", '<testsuites><testsuite><testcase name="adds numbers" classname="math" note="]]>"></testcase></testsuite></testsuites>');
  hexRefBin = makeCopyReportBin("hex-ref-bin", reportWith("hex-ref.xml", "&#xA;"));
  escapedReferenceBin = makeCopyReportBin("escaped-reference-bin", reportWith("escaped-reference.xml", "marker &#x26;lt; end"));
  escapedOutOfRangeBin = makeCopyReportBin("escaped-out-of-range-bin", reportWith("escaped-out-of-range.xml", "&#x26;#1114112;"));
  rawNulBin = makeCopyReportBin("raw-nul-bin", reportWith("raw-nul-report.xml", "\u0000"));
  rawNonCharBin = makeCopyReportBin(
    "raw-nonchar-bin",
    reportWith("raw-nonchar-report.xml", "\uFFFE"),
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

  test("overlapping old text is E_OLD_DUPLICATE", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("overlap", [
        entry({ id: "overlap", file: "src/overlap.ts", old: "aa", new: "bb" }),
      ]),
    );
    expectCode(result, "E_OLD_DUPLICATE");
  });

  test("validation stops searching a large overlapping input at the second match", () => {
    const repo = join(root, "large-overlap-validation");
    materialize(join(HERE, "fixtures", "base"), repo);
    const old = "a".repeat(200_000);
    const large = old + old;
    writeFileSync(join(repo, "src", "overlap.ts"), large);
    initRepo(repo);
    const counter = join(root, "large-overlap-count");
    const preload = join(root, "large-overlap-preload.cjs");
    writeFileSync(preload, [
      'const { writeFileSync } = require("node:fs");',
      'const original = String.prototype.indexOf;',
      'let calls = 0;',
      'String.prototype.indexOf = function(needle, from) {',
      '  if (this.length === 400_000 && needle.length === 200_000) {',
      '    calls++;',
      `    writeFileSync(${JSON.stringify(counter)}, String(calls));`,
      '    if (calls > 2) throw new Error("overlap search exceeded two iterations");',
      '  }',
      '  return original.call(this, needle, from);',
      '};',
    ].join("\n"));
    const env: Record<string, string> = { NODE_OPTIONS: `--require=${JSON.stringify(preload)}` };
    const result = runRunner(repo, writeManifest("large-overlap", [entry({
      file: "src/overlap.ts", old, new: "b",
    })]), env);
    expect(readFileSync(counter, "utf8")).toBe("2");
    expectCodeAndMessage(result, "E_OLD_DUPLICATE", "at least two occurrences");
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
    expectCodeAndMessage(result, "E_TIMEOUT", "first pristine run timed out");
  });

  test("a hook failure is E_HOOK_FAILURE", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("hook", [entry({ suite: "test/integration/hook.test.ts" })]),
    );
    expectCode(result, "E_HOOK_FAILURE");
  });

  test("a passing assertion whose > joined title names a different test is E_OTHER_TEST_FAILED", () => {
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

  test("editing the mutation target on the first pristine run is E_RESIDUE", () => {
    const result = runRunner(
      residueTargetRepo,
      writeManifest("residue-target", [
        entry({
          suite: "test/integration/residue-target.test.ts",
          test: "edits the mutation target on the first pristine run",
        }),
      ]),
    );
    expectCodeAndMessage(result, "E_RESIDUE", "changed src/math.ts");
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

  test("an expect of six astral characters is twelve UTF-16 code units", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("astral-min-expect", [entry({ expect: "\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}" })]),
    );
    const codes = result.report.errors.map((error) => error.code);
    expect(codes).not.toContain("E_EXPECT_SHORT");
    expect(result.report.entries[0]?.code).toBe("E_FAILURE_TEXT");
    expect(Object.keys(result.report.entries[0]?.phases ?? {})).toContain("mutatedRun");
  });

  test("an expect of five astral characters is ten UTF-16 code units", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("astral-short-expect", [entry({ expect: "\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}" })]),
    );
    expectCode(result, "E_EXPECT_SHORT");
  });

  test("an unknown profile is E_PROFILE", () => {
    const result = runRunner(baseRepo, writeManifest("profile", [entry({ profile: "shell" })]));
    expectCode(result, "E_PROFILE");
  });

  test("the removed unit-isolated profile is E_PROFILE", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("profile-unit-isolated", [entry({ profile: "unit-isolated" })]),
    );
    expectCodeAndMessage(result, "E_PROFILE", "must be integration");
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

  test("a timeout in the second pristine run is E_TIMEOUT", () => {
    const result = runRunner(
      timeoutRepo,
      writeManifest("timeout-pristine-2", [
        entry({ suite: "test/integration/pristine-2.test.ts" }),
      ]),
    );
    expectCodeAndMessage(result, "E_TIMEOUT", "second pristine run timed out");
  });

  test("a timeout in the mutated run is E_TIMEOUT", () => {
    const result = runRunner(
      timeoutRepo,
      writeManifest("timeout-mutated", [entry({ suite: "test/integration/mutated.test.ts" })]),
    );
    expectCodeAndMessage(result, "E_TIMEOUT", "mutated run timed out");
  });

  test(
    "a mutated run killed by a signal after writing a failing report is E_MUTATED_ABNORMAL_EXIT",
    () => {
      const counter = join(root, "abnormal-exit-count");
      rmSync(counter, { force: true });
      const bin = makeAbnormalExitBin("abnormal-exit-bin", counter);
      const result = runRunnerArgs(
        ["--repo", baseRepo, "--manifest", writeManifest("abnormal-exit", [entry()])],
        { PATH: `${bin}:${process.env.PATH ?? ""}` },
      );
      expectCodeAndMessage(result, "E_MUTATED_ABNORMAL_EXIT", "SIGKILL");
      expect(readFileSync(counter, "utf8")).toBe("3");
    },
    20_000,
  );

  test("a timeout in the restored run is E_TIMEOUT", () => {
    const result = runRunner(
      timeoutRepo,
      writeManifest("timeout-restored", [entry({ suite: "test/integration/restored.test.ts" })]),
    );
    expectCodeAndMessage(result, "E_TIMEOUT", "restore run timed out");
  });

  test("a restored run that times out after changing the source is E_TIMEOUT", () => {
    const result = runRunner(
      timeoutRepo,
      writeManifest("timeout-restored-dirty", [
        entry({ suite: "test/integration/restored-dirty.test.ts" }),
      ]),
    );
    expectCodeAndMessage(result, "E_TIMEOUT", "restore run timed out");
  });

  test("a suite reached through a symlinked parent is E_SUITE", () => {
    const result = runRunner(
      suiteLinkRepo,
      writeManifest("suite-link", [entry({ suite: "test/outside-suite/suite.test.ts" })]),
    );
    expectCode(result, "E_SUITE");
  });

  test("a build that replaces the suite with a symlink is E_SUITE", () => {
    const result = runRunner(suiteSwapRepo, writeManifest("suite-swap", [entry()]));
    expectCode(result, "E_SUITE");
  });

  test("a tracked file with an index flag is E_INDEX_FLAGS", () => {
    const result = runRunner(indexFlagRepo, writeManifest("index-flag", [entry()]));
    expectCode(result, "E_INDEX_FLAGS");
  });

  test("a staged edit during the restored run is E_RESIDUE", () => {
    const result = runRunner(
      stagedRepo,
      writeManifest("staged", [entry({ suite: "test/integration/staged.test.ts" })]),
    );
    expectCode(result, "E_RESIDUE");
  });

  test("build and test children receive only the clean environment", () => {
    const result = runRunner(
      envRepo,
      writeManifest("env", [entry({ suite: "test/integration/env.test.ts" })]),
      {
        GITHUB_TOKEN: "sentinel-token-value",
        NODE_OPTIONS: "--max-old-space-size=256",
        BUN_CONFIG_NO_CLEAR_TERMINAL: "1",
        FOO: "sentinel-foo",
      },
    );
    expect(result.report.errors).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.status).toBe(0);
  });

  test("fixture and runner git commands ignore an ambient global configuration", () => {
    const home = join(root, "ambient-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".gitconfig"), "[user\n  name = poison\n");
    const repo = join(root, "ambient-fixture");
    materialize(join(HERE, "fixtures", "base"), repo);
    const savedHome = process.env.HOME;
    const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.HOME = home;
    delete process.env.GIT_CONFIG_GLOBAL;
    try {
      const probeEnv = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
      );
      probeEnv.HOME = home;
      const probe = spawnSync("git", ["status"], {
        cwd: REPO,
        encoding: "utf8",
        env: probeEnv,
        timeout: 120_000,
      });
      expect(probe.status).not.toBe(0);
      initRepo(repo);
      const result = runRunner(repo, writeManifest("ambient-global", [entry()]));
      expect(result.report.errors).toEqual([]);
      expect(result.report.ok).toBe(true);
      expect(result.status).toBe(0);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    }
  });

  test("a caller GIT_INDEX_FILE does not redirect the runner's git commands", () => {
    const indexPath = join(root, "ambient-index-file");
    rmSync(indexPath, { force: true });
    const result = runRunner(baseRepo, writeManifest("ambient-index", [entry()]), {
      GIT_INDEX_FILE: indexPath,
    });
    expect(result.report.errors).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.status).toBe(0);
    expect(existsSync(indexPath)).toBe(false);
  });

  for (const variable of ["GIT_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    test(`an ambient ${variable} stays outside the runner's git commands`, () => {
      const ambient = join(root, `ambient-${variable}`);
      mkdirSync(ambient);
      const sentinel = join(ambient, "dirty.txt");
      writeFileSync(sentinel, "ambient directory stays unchanged\n");
      const alternate = join(root, `alternate-${variable}`);
      mkdirSync(alternate);
      const observed = join(root, `observed-${variable}.jsonl`);
      const bin = join(root, `git-path-${variable}-bin`);
      mkdirSync(bin);
      const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
      writeFileSync(join(bin, "git"), [
        "#!/usr/bin/env node",
        'const { spawnSync, execFileSync } = require("node:child_process");',
        'const { appendFileSync } = require("node:fs");',
        `const realGit = ${JSON.stringify(realGit)};`,
        'const args = process.argv.slice(2);',
        'if (args[2] === "add") {',
        '  const objects = execFileSync(realGit, ["-C", args[1], "rev-parse", "--git-path", "objects"], {encoding: "utf8"}).trim();',
        `  appendFileSync(${JSON.stringify(observed)}, JSON.stringify({copy: args[1], objects, inherited: Object.keys(process.env).filter(name => ${JSON.stringify(["GIT_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"])}.includes(name))}) + "\\n");`,
        '}',
        'const result = spawnSync(realGit, args, {stdio: "inherit"});',
        'process.exit(result.status ?? 1);',
        "",
      ].join("\n"), { mode: 0o755 });
      const env: Record<string, string> = { [variable]: ambient };
      if (variable === "GIT_OBJECT_DIRECTORY") env.GIT_ALTERNATE_OBJECT_DIRECTORIES = alternate;
      const repo = join(root, `fixture-${variable}`);
      materialize(join(HERE, "fixtures", "base"), repo);
      const saved = Object.fromEntries([...Object.keys(env), "PATH"].map(name => [name, process.env[name]]));
      try {
        Object.assign(process.env, env, { PATH: `${bin}:${process.env.PATH ?? ""}` });
        initRepo(repo);
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      if (variable === "GIT_OBJECT_DIRECTORY") cpSync(join(repo, ".git", "objects"), alternate, { recursive: true });
      const alternateBefore = directoryBytes(alternate);
      const result = runRunner(repo, writeManifest(`ambient-${variable}`, [entry()]), {
        ...env, PATH: `${bin}:${process.env.PATH ?? ""}`,
      });
      expect(result.report.errors).toEqual([]);
      expect(result.report.ok).toBe(true);
      expect(result.status).toBe(0);
      expect(readdirSync(ambient)).toEqual(["dirty.txt"]);
      expect(readFileSync(sentinel, "utf8")).toBe("ambient directory stays unchanged\n");
      expect(directoryBytes(alternate)).toEqual(alternateBefore);
      const observations = readFileSync(observed, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
        copy: string; objects: string; inherited: string[];
      });
      expect(observations.length).toBeGreaterThan(0);
      for (const observation of observations) {
        const objectPath = resolve(observation.copy, observation.objects);
        expect(objectPath.startsWith(observation.copy + sep)).toBe(true);
        expect(observation.inherited).toEqual([]);
      }
    });
  }

  test("a failing restored run is E_RESTORE_FAIL", () => {
    const result = runRunner(
      restoreRepo,
      writeManifest("restore-fail", [entry({ suite: "test/integration/restore-fail.test.ts" })]),
    );
    expectCode(result, "E_RESTORE_FAIL");
  });

  test("two manifest files are both loaded", () => {
    const repo = join(root, "multi-manifest");
    cpSync(baseRepo, repo, { recursive: true });
    const dir = join(repo, "test", "mutations");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.json"), JSON.stringify({ version: 1, entries: [entry({ id: "multi-a" })] }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ version: 1, entries: [entry({ id: "multi-b" })] }));
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "manifests"]);
    const result = runRunner(repo, null);
    expect(result.report.errors).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.report.entries.map((item) => item.id).sort()).toEqual(["multi-a", "multi-b"]);
  });

  test("a test name with regex metacharacters selects only itself", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("metachar", [
        entry({ suite: "test/integration/metachar.test.ts", test: "math (fast) adds numbers" }),
      ]),
    );
    expect(result.report.errors).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.status).toBe(0);
  });

  test("the per-copy install runs with --offline", () => {
    const result = runRunner(baseRepo, writeManifest("offline", [entry()]), {
      PATH: `${offlineBin}:${process.env.PATH ?? ""}`,
    });
    expect(result.report.errors).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.status).toBe(0);
  });

  test("each entry gets a fresh copy", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("fresh-copy", [
        entry({ id: "fresh-1", suite: "test/integration/copy-fresh-1.test.ts" }),
        entry({ id: "fresh-2", suite: "test/integration/copy-fresh-2.test.ts" }),
      ]),
    );
    expect(result.report.errors).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.report.entries.map((item) => item.id)).toEqual(["fresh-1", "fresh-2"]);
  });

  test("a nested describe name is accepted", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("nested", [
        entry({ suite: "test/integration/nested.test.ts", test: "outer inner adds numbers" }),
      ]),
    );
    expect(result.report.errors).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.status).toBe(0);
  });

  test("a passing report containing the expected text is E_EXPECT_PRESENT", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("expect-present", [
        entry({
          suite: "test/integration/expect-present.test.ts",
          test: "sentinel string in report passes",
          expect: "sentinel string in report",
        }),
      ]),
    );
    expectCode(result, "E_EXPECT_PRESENT");
  });

  test("a non-assertion failure in the mutated run is E_FAILURE_TYPE", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("failure-type", [entry({ new: 'throw new Error("boom");' })]),
    );
    expectCode(result, "E_FAILURE_TYPE");
  });

  test("a failing first pristine run is E_PRISTINE_FAIL", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("pristine-fail", [
        entry({ suite: "test/integration/pristine-fail.test.ts" }),
      ]),
    );
    expectCode(result, "E_PRISTINE_FAIL");
  });

  test("an unknown argument is E_USAGE", () => {
    const result = runRunnerArgs(["--unknown"]);
    expectCode(result, "E_USAGE");
  });

  test("--phase-timeout-ms must be an integer at least 1", () => {
    const manifest = writeManifest("phase-timeout", [entry()]);
    for (const value of ["0", "0.1", "-1", "abc"]) {
      const result = runRunnerArgs([
        "--repo",
        baseRepo,
        "--manifest",
        manifest,
        "--phase-timeout-ms",
        value,
      ]);
      expectCode(result, "E_USAGE");
    }
  });

  test("malformed manifest JSON is E_MANIFEST_JSON", () => {
    const dir = join(root, "manifests");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "malformed.json");
    writeFileSync(path, "{ not json");
    const result = runRunner(baseRepo, path);
    expectCode(result, "E_MANIFEST_JSON");
  });

  test("a non-string field is E_INVALID_FIELD", () => {
    const result = runRunner(
      baseRepo,
      writeRawManifest("invalid-field", { version: 1, entries: [{ ...entry(), id: 5 }] }),
    );
    expectCode(result, "E_INVALID_FIELD");
  });

  test("an empty entries array is E_NO_ENTRIES", () => {
    const result = runRunner(baseRepo, writeRawManifest("no-entries", { version: 1, entries: [] }));
    expectCode(result, "E_NO_ENTRIES");
  });

  test("a missing source file is E_FILE_MISSING", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("file-missing", [entry({ file: "src/missing.ts" })]),
    );
    expectCode(result, "E_FILE_MISSING");
  });

  test("a non-repository is E_NOT_GIT", () => {
    const notGit = join(root, "not-git");
    mkdirSync(notGit, { recursive: true });
    const result = runRunner(notGit, writeManifest("not-git", [entry()]));
    expectCode(result, "E_NOT_GIT");
  });

  test("an unborn repository is E_COPY", () => {
    const unborn = join(root, "unborn");
    mkdirSync(unborn, { recursive: true });
    git(unborn, ["init", "-q"]);
    const result = runRunner(unborn, writeManifest("unborn", [entry()]));
    expectCode(result, "E_COPY");
  });

  test("a failed install is E_INSTALL", () => {
    const result = runRunner(baseRepo, writeManifest("install-fail", [entry()]), {
      PATH: `${installFailBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_INSTALL");
  });

  test("a truncated report with a matching testcase is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("truncated", [entry()]), {
      PATH: `${truncatedBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a report with an unclosed element is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("malformed", [entry()]), {
      PATH: `${malformedBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("text before the root element is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("prefix", [entry()]), {
      PATH: `${prefixBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a second root element is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("two-roots", [entry()]), {
      PATH: `${twoRootsBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("invalid opening-tag text is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("invalid-tag", [entry()]), {
      PATH: `${invalidTagBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a target testcase only inside a comment is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("comment-case", [entry()]), {
      PATH: `${commentCaseBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a skipped element only inside a comment is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("comment-skipped", [entry()]), {
      PATH: `${commentSkippedBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("an unknown entity in element text is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("unknown-entity", [entry()]), {
      PATH: `${unknownEntityBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a raw ampersand in an attribute value is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("raw-amp", [entry()]), {
      PATH: `${rawAmpBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a duplicate attribute name is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("duplicate-attr", [entry()]), {
      PATH: `${duplicateAttrBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a duplicate __proto__ attribute is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("proto-attr", [entry()]), {
      PATH: `${protoAttrBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a &#0; character reference is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("char-zero", [entry()]), {
      PATH: `${zeroRefBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a surrogate character reference is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("char-surrogate", [entry()]), {
      PATH: `${surrogateRefBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a raw NUL character is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("char-nul", [entry()]), {
      PATH: `${rawNulBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a raw U+FFFE character is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("char-nonchar", [entry()]), {
      PATH: `${rawNonCharBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("]]> in element text is E_UNPARSEABLE_REPORT", () => {
    const manifest = writeManifest("text-close", [entry({ new: "return b + a;" })]);
    const refused = runRunner(baseRepo, manifest, { PATH: `${textCloseBin}:${process.env.PATH ?? ""}` });
    expectCode(refused, "E_UNPARSEABLE_REPORT");
    const accepted = runRunner(baseRepo, manifest, { PATH: `${textWithoutCloseBin}:${process.env.PATH ?? ""}` });
    expectCode(accepted, "E_MUTATION_SURVIVED");
  });

  test("]]> in an attribute value is accepted", () => {
    const result = runRunner(baseRepo, writeManifest("attribute-close", [entry({ new: "return b + a;" })]), {
      PATH: `${attributeCloseBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_MUTATION_SURVIVED");
  });

  test("a valid hexadecimal reference reaches the unedited-report outcome", () => {
    const result = runRunner(baseRepo, writeManifest("hex-ref", [entry({ new: "return b + a;" })]), {
      PATH: `${hexRefBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_MUTATION_SURVIVED");
  });

  test("a reference-produced ampersand is decoded once in the passing-report search", () => {
    const result = runRunner(baseRepo, writeManifest("escaped-reference", [entry({ expect: "marker &lt; end" })]), {
      PATH: `${escapedReferenceBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_EXPECT_PRESENT");
  });

  test("reference-produced out-of-range reference text is accepted", () => {
    const result = runRunner(baseRepo, writeManifest("escaped-out-of-range", [entry({ new: "return b + a;" })]), {
      PATH: `${escapedOutOfRangeBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_MUTATION_SURVIVED");
  });

  test("a CDATA section is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("cdata", [entry()]), {
      PATH: `${cdataBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a processing instruction is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("pi", [entry()]), {
      PATH: `${piBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a DOCTYPE is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("doctype", [entry()]), {
      PATH: `${doctypeBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a root element other than testsuites is E_UNPARSEABLE_REPORT", () => {
    const result = runRunner(baseRepo, writeManifest("other-root", [entry()]), {
      PATH: `${otherRootBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_UNPARSEABLE_REPORT");
  });

  test("a failure nested under another testcase child is not read as the testcase failure", () => {
    const result = runRunner(
      baseRepo,
      writeManifest("nested-failure", [entry({ new: "return b + a;" })]),
      { PATH: `${nestedFailureBin}:${process.env.PATH ?? ""}` },
    );
    expectCode(result, "E_MUTATION_SURVIVED");
  });

  test("an unedited Bun report is accepted", () => {
    const result = runRunner(baseRepo, writeManifest("unedited", [entry({ new: "return b + a;" })]), {
      PATH: `${uneditedBin}:${process.env.PATH ?? ""}`,
    });
    expectCode(result, "E_MUTATION_SURVIVED");
  });

  test("a build that replaces the source with a symlink is E_SYMLINK", () => {
    const result = runRunner(sourceSwapRepo, writeManifest("source-swap", [entry()]));
    expectCode(result, "E_SYMLINK");
  });

  test("a first pristine run that replaces the suite with a symlink is E_SUITE", () => {
    const result = runRunner(suiteSwapRunRepo, writeManifest("suite-swap-run", [entry()]));
    expectCode(result, "E_SUITE");
  });

  test("a tracked file with a skip-worktree flag is E_INDEX_FLAGS", () => {
    const result = runRunner(skipWorktreeRepo, writeManifest("skip-worktree", [entry()]));
    expectCode(result, "E_INDEX_FLAGS");
  });

  test("an install that outlasts the phase timeout is E_TIMEOUT", () => {
    const manifest = writeManifest("install-timeout", [entry()]);
    const result = runRunnerArgs(
      ["--repo", baseRepo, "--manifest", manifest, "--phase-timeout-ms", "250"],
      { PATH: `${installTimeoutBin}:${process.env.PATH ?? ""}` },
    );
    expectCodeAndMessage(result, "E_TIMEOUT", "install timed out");
  });

  test(
    "a first build that outlasts the phase timeout is E_TIMEOUT",
    () => {
      const manifest = writeManifest("build-timeout", [entry()]);
      const result = runRunnerArgs(
        ["--repo", baseRepo, "--manifest", manifest, "--phase-timeout-ms", "5000"],
        { PATH: `${buildTimeoutBin}:${process.env.PATH ?? ""}` },
      );
      expectCodeAndMessage(result, "E_TIMEOUT", "build timed out");
    },
    20_000,
  );

  test(
    "a mutated build that outlasts the phase timeout is E_TIMEOUT",
    () => {
      const counter = join(root, "mutated-build-count");
      rmSync(counter, { force: true });
      const bin = makePhaseBuildTimeoutBin("mutated-build-timeout-bin", counter, 2);
      const manifest = writeManifest("mutated-build-timeout", [entry()]);
      const result = runRunnerArgs(
        ["--repo", baseRepo, "--manifest", manifest, "--phase-timeout-ms", "5000"],
        { PATH: `${bin}:${process.env.PATH ?? ""}` },
      );
      expectCodeAndMessage(result, "E_TIMEOUT", "mutated build timed out");
    },
    30_000,
  );

  test(
    "a restore build that outlasts the phase timeout is E_TIMEOUT",
    () => {
      const counter = join(root, "restore-build-count");
      rmSync(counter, { force: true });
      const bin = makePhaseBuildTimeoutBin("restore-build-timeout-bin", counter, 3);
      const manifest = writeManifest("restore-build-timeout", [entry()]);
      const result = runRunnerArgs(
        ["--repo", baseRepo, "--manifest", manifest, "--phase-timeout-ms", "5000"],
        { PATH: `${bin}:${process.env.PATH ?? ""}` },
      );
      expectCodeAndMessage(result, "E_TIMEOUT", "restore build timed out");
    },
    30_000,
  );

  for (const [run, phase] of [
    [1, "first pristine run"],
    [2, "second pristine run"],
    [3, "mutated run"],
    [4, "restore run"],
  ] as const) {
    test(`${phase} timeout takes precedence over a missing report`, () => {
      const counter = join(root, `test-timeout-${run}-count`);
      const bin = makePhaseTestTimeoutBin(`test-timeout-${run}-bin`, counter, run);
      const manifest = writeManifest(`test-timeout-${run}`, [entry()]);
      const result = runRunnerArgs(
        ["--repo", baseRepo, "--manifest", manifest, "--phase-timeout-ms", "2000"],
        { PATH: `${bin}:${process.env.PATH ?? ""}` },
      );
      expectCodeAndMessage(result, "E_TIMEOUT", `${phase} timed out`);
      expect(readFileSync(counter, "utf8")).toBe(String(run));
    }, 20_000);
  }

  test("a passing mutated run with no report is E_UNPARSEABLE_REPORT", () => {
    const counter = join(root, "passing-no-report-count");
    rmSync(counter, { force: true });
    const bin = makeSkipReportAtTestRunBin("passing-no-report-bin", counter, 3);
    const manifest = writeManifest("passing-no-report", [entry({ new: "return b + a;" })]);
    const result = runRunnerArgs(["--repo", baseRepo, "--manifest", manifest], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    expectCodeAndMessage(result, "E_UNPARSEABLE_REPORT", "mutated report is missing or not XML");
  });

  test("a failing mutated run with no report is E_UNPARSEABLE_REPORT", () => {
    const counter = join(root, "failing-no-report-count");
    rmSync(counter, { force: true });
    const bin = makeSkipReportAtTestRunBin("failing-no-report-bin", counter, 3);
    const manifest = writeManifest("failing-no-report", [entry()]);
    const result = runRunnerArgs(["--repo", baseRepo, "--manifest", manifest], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    expectCodeAndMessage(result, "E_UNPARSEABLE_REPORT", "mutated report is missing or not XML");
  });

  test("a positive phase timeout is accepted", () => {
    const manifest = writeManifest("phase-timeout-ok", [entry()]);
    const result = runRunnerArgs([
      "--repo",
      baseRepo,
      "--manifest",
      manifest,
      "--phase-timeout-ms",
      "60000",
    ]);
    expect(result.report.errors).toEqual([]);
    expect(result.status).toBe(0);
  });
});
