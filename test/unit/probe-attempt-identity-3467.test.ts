// probe-attempt-identity-3467.test.ts — flair#3467.
//
// A two-worker probe test and `startHarper` share one installDir across
// port-collision retry attempts. The probes stamp their output files with the
// producing process's pid, and this helper accepts a file only when the stamp
// is the started instance's. Stamps only here: no Harper, no sockets.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForProbeResult } from "../helpers/component-with-replay-probe";

const OTHER_PID = 400001; // a stopped attempt's process
const OWN_PID = 400002; // the instance the test started
const OUT = "oauth-single-use-probe-2145";

const roots: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-probe-3467-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeProbeFile(out: string, name: string, obj: unknown): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, name), JSON.stringify(obj));
}

function writeProbeFileRaw(out: string, name: string, text: string): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, name), text);
}

function startedInstance(dir: string) {
  return { installDir: dir, process: { pid: OWN_PID, exitCode: null } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("waitForProbeResult reads only the started instance's probe output (flair#3467)", () => {
  test("a stale done.json and result.json from a stopped attempt are ignored", async () => {
    const dir = scratch();
    const out = join(dir, OUT);
    writeProbeFile(out, "result.json", { probePid: OTHER_PID, codeCrossWorker: [] });
    writeProbeFile(out, "done.json", { probePid: OTHER_PID, ok: true });
    const started = Date.now();
    const waited = waitForProbeResult(startedInstance(dir), { out: OUT, deadlineMs: 10_000, label: "probe" });
    await sleep(300);
    writeProbeFile(out, "result.json", { probePid: OWN_PID, codeCrossWorker: ["own"] });
    writeProbeFile(out, "done.json", { probePid: OWN_PID, ok: true });
    const result = await waited;
    expect(result.codeCrossWorker).toEqual(["own"]); // not the stopped attempt's empty array
    expect(Date.now() - started).toBeGreaterThanOrEqual(250); // it waited instead of returning early
  }, 20_000);

  test("a stale fatal.json from a stopped attempt does not fail the wait", async () => {
    const dir = scratch();
    const out = join(dir, OUT);
    writeProbeFile(out, "fatal.json", { probePid: OTHER_PID, error: "DatabaseClosingError: Database 'flair' is closing" });
    const waited = waitForProbeResult(startedInstance(dir), { out: OUT, deadlineMs: 10_000, label: "probe" });
    await sleep(300);
    writeProbeFile(out, "result.json", { probePid: OWN_PID, ok: true });
    writeProbeFile(out, "done.json", { probePid: OWN_PID, ok: true });
    const result = await waited;
    expect(result.ok).toBe(true); // the stale fatal was ignored
  }, 20_000);

  test("the started instance's own fatal.json still fails the wait", async () => {
    const dir = scratch();
    writeProbeFile(join(dir, OUT), "fatal.json", { probePid: OWN_PID, error: "own failure" });
    await expect(waitForProbeResult(startedInstance(dir), { out: OUT, deadlineMs: 5_000, label: "probe" })).rejects.toThrow(
      "probe failed: own failure",
    );
  }, 10_000);

  test("the deadline still throws when only another attempt's output is present", async () => {
    const dir = scratch();
    const out = join(dir, OUT);
    writeProbeFile(out, "result.json", { probePid: OTHER_PID, codeCrossWorker: [] });
    writeProbeFile(out, "done.json", { probePid: OTHER_PID, ok: true });
    const started = Date.now();
    await expect(waitForProbeResult(startedInstance(dir), { out: OUT, deadlineMs: 1_200, label: "probe" })).rejects.toThrow(
      "probe did not finish",
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
  }, 10_000);

  test("a current result.json with a stale done.json stays pending until done.json carries the started pid", async () => {
    const dir = scratch();
    const out = join(dir, OUT);
    writeProbeFile(out, "result.json", { probePid: OWN_PID, codeCrossWorker: ["current-result"] });
    writeProbeFile(out, "done.json", { probePid: OTHER_PID, ok: true });
    const waited = waitForProbeResult(startedInstance(dir), { out: OUT, deadlineMs: 10_000, label: "probe" });
    const early = await Promise.race([waited, sleep(500)]);
    expect(early).toBeUndefined(); // still pending: the stale done.json is not accepted
    writeProbeFile(out, "done.json", { probePid: OWN_PID, ok: true });
    const result = await waited;
    expect(result.codeCrossWorker).toEqual(["current-result"]);
  }, 20_000);

  test("a current done.json with a stale result.json stays pending until result.json carries the started pid", async () => {
    const dir = scratch();
    const out = join(dir, OUT);
    writeProbeFile(out, "done.json", { probePid: OWN_PID, ok: true });
    writeProbeFile(out, "result.json", { probePid: OTHER_PID, codeCrossWorker: ["stale-result"] });
    const waited = waitForProbeResult(startedInstance(dir), { out: OUT, deadlineMs: 10_000, label: "probe" });
    const early = await Promise.race([waited, sleep(500)]);
    expect(early).toBeUndefined(); // still pending: the stale result.json is not accepted
    writeProbeFile(out, "result.json", { probePid: OWN_PID, codeCrossWorker: ["current-result"] });
    const result = await waited;
    expect(result.codeCrossWorker).toEqual(["current-result"]);
  }, 20_000);

  test("truncated JSON caught mid-write does not throw and the wait returns the completed result", async () => {
    const dir = scratch();
    const out = join(dir, OUT);
    writeProbeFileRaw(out, "done.json", '{"probePid":');
    writeProbeFileRaw(out, "result.json", '{"probePid":');
    const waited = waitForProbeResult(startedInstance(dir), { out: OUT, deadlineMs: 10_000, label: "probe" });
    await sleep(300);
    writeProbeFile(out, "result.json", { probePid: OWN_PID, ok: true, codeCrossWorker: ["completed"] });
    writeProbeFile(out, "done.json", { probePid: OWN_PID, ok: true });
    const result = await waited;
    expect(result.codeCrossWorker).toEqual(["completed"]);
  }, 20_000);
});
