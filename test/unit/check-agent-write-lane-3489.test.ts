/**
 * check-agent-write-lane-3489.test.ts — flair#3489 slice 1: the
 * agent-write-serialization lane's env and JUnit gates
 * (scripts/ci/check-agent-write-lane.mjs), on fixtures and on a report Bun
 * itself wrote.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BIN_DIR_ENV, VERSION_ENV, checkJunitReport, checkLaneEnv } from "../../scripts/ci/check-agent-write-lane.mjs";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "ci", "check-agent-write-lane.mjs");
const root = mkdtempSync(join(tmpdir(), "flair-3489-lane-gate-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A Bun-shaped JUnit report holding `cases` (name, child element or "" for a pass). */
function report(cases: Array<[string, string]>, totals = { failures: 0, skipped: 0 }): string {
  const body = cases
    .map(([name, child]) => child
      ? `      <testcase name="${name}" classname="lane" time="0" file="a.test.ts" line="1" assertions="1">\n        ${child}\n      </testcase>`
      : `      <testcase name="${name}" classname="lane" time="0" file="a.test.ts" line="1" assertions="1" />`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="${cases.length}" assertions="1" failures="${totals.failures}" skipped="${totals.skipped}" time="0">
  <testsuite name="a.test.ts" file="a.test.ts" tests="${cases.length}" failures="${totals.failures}" skipped="${totals.skipped}" time="0">
${body}
  </testsuite>
</testsuites>
`;
}

const CASES = ["two calls on the same id exclude each other", "the checkout&apos;s harper is unchanged"];
const DECODED = ["two calls on the same id exclude each other", "the checkout's harper is unchanged"];

describe("checkJunitReport", () => {
  test("accepts every expected case passing, with entities decoded", () => {
    expect(checkJunitReport(report(CASES.map((n) => [n, ""])), DECODED)).toEqual([]);
  });

  test("refuses a skipped case", () => {
    const xml = report([[CASES[0], ""], [CASES[1], "<skipped />"]], { failures: 0, skipped: 1 });
    expect(checkJunitReport(xml, DECODED)).toEqual([
      `case "the checkout's harper is unchanged" skipped`,
      `the report counts skipped="1"`,
    ]);
  });

  test("refuses a failed case", () => {
    const xml = report([[CASES[0], `<failure type="AssertionError" message="x">x</failure>`], [CASES[1], ""]], { failures: 1, skipped: 0 });
    expect(checkJunitReport(xml, DECODED)).toEqual([
      `case "two calls on the same id exclude each other" failed`,
      `the report counts failures="1"`,
    ]);
  });

  test("refuses a missing case, an empty report and a report with no expected names", () => {
    expect(checkJunitReport(report([[CASES[0], ""]]), DECODED)).toEqual([
      `case "the checkout's harper is unchanged" is missing from the report`,
    ]);
    expect(checkJunitReport("", DECODED)).toEqual([
      `case "two calls on the same id exclude each other" is missing from the report`,
      `case "the checkout's harper is unchanged" is missing from the report`,
      "the report has no <testsuites> element",
    ]);
    expect(checkJunitReport(report(CASES.map((n) => [n, ""])), [])).toEqual(["no expected case names given"]);
  });

  test("refuses a report Bun wrote with a skip and a failure, and accepts its passing case", () => {
    const file = join(root, "lane-sample.test.ts");
    writeFileSync(file, [
      'import { expect, test } from "bun:test";',
      'test("passes", () => { expect(1).toBe(1); });',
      'test.skip("skipped", () => {});',
      'test("fails", () => { expect(1).toBe(2); });',
    ].join("\n"));
    const out = join(root, "lane-sample.xml");
    const run = spawnSync(process.execPath, ["test", "--reporter=junit", `--reporter-outfile=${out}`, file], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status, run.stderr).toBe(1);
    const xml = readFileSync(out, "utf8");
    expect(checkJunitReport(xml, ["passes", "skipped", "fails", "absent"])).toEqual([
      `case "skipped" skipped`,
      `case "fails" failed`,
      `case "absent" is missing from the report`,
      `the report counts failures="1"`,
      `the report counts skipped="1"`,
    ]);
  }, 40_000);
});

describe("checkLaneEnv", () => {
  const good = { [VERSION_ENV]: "5.3.6", [BIN_DIR_ENV]: "/runner/harper-5.3.6" };

  test("accepts both variables at their exact values", () => {
    expect(checkLaneEnv(good, "5.3.6", "/runner/harper-5.3.6")).toEqual([]);
  });

  test("refuses a missing, an empty and a different value for each variable", () => {
    expect(checkLaneEnv({}, "5.3.6", "/runner/harper-5.3.6")).toEqual([`${VERSION_ENV} is not set`, `${BIN_DIR_ENV} is not set`]);
    expect(checkLaneEnv({ [VERSION_ENV]: "", [BIN_DIR_ENV]: "" }, "5.3.6", "/runner/harper-5.3.6"))
      .toEqual([`${VERSION_ENV} is empty`, `${BIN_DIR_ENV} is empty`]);
    expect(checkLaneEnv(good, "5.4.6", "/runner/harper-5.4.6")).toEqual([
      `${VERSION_ENV} is "5.3.6", expected "5.4.6"`,
      `${BIN_DIR_ENV} is "/runner/harper-5.3.6", expected "/runner/harper-5.4.6"`,
    ]);
    expect(checkLaneEnv(good, "", "")).toEqual([`no expected value given for ${VERSION_ENV}`, `no expected value given for ${BIN_DIR_ENV}`]);
  });
});

describe("the script's exit status", () => {
  const run = (args: string[], env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 15_000, env });

  test("exits 1 on a refused env and on an unreadable report, 0 on a clean one", () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env[VERSION_ENV];
    delete env[BIN_DIR_ENV];
    const refused = run(["env", "5.3.6", "/runner/harper-5.3.6"], env);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(`${VERSION_ENV} is not set`);
    const unreadable = run(["report", join(root, "absent.xml"), "a"], env);
    expect(unreadable.status).toBe(1);
    expect(unreadable.stderr).toContain("cannot read the report");
    const clean = join(root, "clean.xml");
    writeFileSync(clean, report([["a", ""]]));
    const ok = run(["report", clean, "a"], env);
    expect(ok.status, ok.stderr).toBe(0);
  }, 40_000);
});
