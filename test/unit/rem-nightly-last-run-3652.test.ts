/**
 * flair#3652: `flair rem nightly status` shows the last run in the nightly log: its time, how it ended
 * and what it reported. Runs the CLI from source with a home of its own and a stand-in for the service
 * manager. The rows come from the real nightly runner, except in the tests that write the log themselves.
 */
import { beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installFakeServiceManager } from "../helpers/fake-launchctl.ts";
import { tempDir } from "../helpers/temp-dir.ts";
import { ApiHttpError, ApiRequestOutcomeUnknown } from "../../src/lib/auth-resolve.ts";
import { runNightlyCycle, type RunnerOpts } from "../../src/rem/runner.ts";

const T1 = "2026-12-26T11:00:00.000Z";
const T2 = "2026-12-26T12:00:00.000Z";
let home: string;
let log: string;
let manager: ReturnType<typeof installFakeServiceManager>;
/** The report without a log. */
let withoutLog: string;

/** What the command prints for this home. Each invocation in these fixtures must exit with 0. */
function nightlyStatus(): string {
  const cli = Bun.spawnSync(["bun", join(import.meta.dir, "..", "..", "src", "cli.ts"), "rem", "nightly", "status"], {
    cwd: home, stdout: "pipe", stderr: "pipe", timeout: 30_000,
    env: { HOME: home, PATH: `${manager.pathEntry}:${process.env.PATH}`, TMPDIR: home },
  });
  expect(cli.exitCode, cli.stderr.toString()).toBe(0);
  manager.assertClear();
  return cli.stdout.toString();
}

/** A server that answers every step of the cycle; `replace` changes single answers. */
const server = (replace: (method: string, path: string) => unknown = () => undefined): RunnerOpts["apiCall"] => async (method, path) =>
  replace(method, path) ?? (method === "GET" ? []
    : path === "/ReflectMemories" ? { candidates: [], count: 0, model: "stub", gathered: 1, unreflected: 1 }
    : path === "/MemoryDedupStats" ? { clusterCount: 0, largestClusterSize: 0, totalMemoriesInClusters: 0, computedAt: T1 }
    : {});
const run = (opts: Partial<RunnerOpts> = {}) => runNightlyCycle({
  agentId: "agent-a", flairVersion: "0.0.0", apiCall: server(), logPath: log, nowOverride: new Date(T1), envPaused: false, dryRun: false,
  pauseFlagPath: join(home, "no-pause"), snapshotRoot: join(home, "snapshots"), healthProbe: async () => ({ ok: true, elapsedMs: 1 }), ...opts,
});

const unanswered = (path: string) => { throw new ApiRequestOutcomeUnknown("POST", path, 5, undefined, "rem", `no complete response from ${path}`); };
const lastRow = () => JSON.parse(readFileSync(log, "utf8").trimEnd().split("\n").at(-1)!);

/** The report without a log, with these lines after the line about the shim. */
const reportWith = (...lines: string[]) => withoutLog.replace(/^ {2}Shim: .*\n/m, (shim) => shim + lines.map((line) => `  ${line}\n`).join(""));

beforeEach(() => {
  home = tempDir("nightly-3652-");
  log = join(home, ".flair", "logs", "rem-nightly.jsonl");
  manager = installFakeServiceManager("nightly-3652-manager-");
  withoutLog = nightlyStatus();
  expect(withoutLog).toMatch(/^ {2}Shim: /m);
  expect(withoutLog).not.toContain("Last run");
  mkdirSync(join(home, ".flair", "logs"), { recursive: true });
}, 40_000);

const NO_BACKEND = JSON.stringify({ error: "No generative backend configured. See the models configuration docs." });
const IDLE_USER_AND_SETTLED_SESSION = [
  { agentId: "agent-a", tags: ["adk:app:user"], createdAt: "2026-12-01T00:00:00Z" },
  { agentId: "agent-a", tags: ["adk:continuity:s1"], createdAt: "2026-12-26T01:00:00Z", durability: "ephemeral" },
];

test("a log without a run other than a dry run changes nothing in the report", async () => {
  writeFileSync(log, "");
  expect(nightlyStatus()).toBe(withoutLog);
  expect((await run({ dryRun: true })).status).toBe("dry-run");
  expect(nightlyStatus()).toBe(withoutLog);
}, 70_000);

test.each([
  ["completed", {}, []],
  ["completed", { apiCall: server((_method, path) => {
    if (path.startsWith("/Memory?")) return IDLE_USER_AND_SETTLED_SESSION;
    if (path === "/ReflectMemories") throw new ApiHttpError(503, "HTTP 503", false, NO_BACKEND);
  }) }, [
    "Skips:",
    "  - distillation: ADK agent has no active adk tags this cycle; skipped agentId-wide distill to avoid cross-user bleed",
    "  - distillation skipped: no generative backend configured",
  ]],
  ["paused", { envPaused: true }, []],
  ["refused", { healthProbe: async () => ({ ok: false, elapsedMs: 1, error: "HTTP 503" }), healthTimeoutMs: 2000 }, [
    "Errors:",
    "  - GET /Health could not be served within 2000ms (HTTP 503). Refusing to start REM so this run cannot take the instance down. Restore /Health, or `flair rem pause` to keep the scheduler from retrying.",
  ]],
  ["failed", { apiCall: server((method, path) => { if (method === "GET") throw new Error(path.startsWith("/Soul") ? "no souls" : "a\x1b[31mb\nc\u202e\td"); }) }, [
    "Errors:", "  - memory-count: a\\u{1b}[31mb", "c\\u{202e}\\u{09}d", "  - soul-count: no souls",
  ]],
  ["unresolved", {
    apiCall: server((_method, path) => path === "/ReflectMemories" || path === "/MemoryDedupStats" ? unanswered(path) : undefined),
    opsSearch: async () => { throw new Error("no count"); },
  }, [
    "Errors:", "  - pending-count: no count",
    "Unknown outcome:", "  - distillation: no complete response from /ReflectMemories", "  - dedup: no complete response from /MemoryDedupStats",
    "  These writes may or may not have taken effect. Inspect what was staged before re-running this cycle, once the server has settled.",
  ]],
] as Array<[string, Partial<RunnerOpts>, string[]]>)("the last run is %p: its time, its status and all that it reported, also after a dry run", async (status, opts, lines) => {
  expect((await run(opts)).status).toBe(status as any);
  expect(lastRow()).not.toHaveProperty("dryRun");
  const report = reportWith(`Last run:    ${T1}, ${status}`, ...lines);
  expect(nightlyStatus()).toBe(report);
  await run({ dryRun: true, nowOverride: new Date(T2) });
  expect(nightlyStatus()).toBe(report);
}, 70_000);

test.each([
  ["failed", "a read fails", { apiCall: server((method) => { if (method === "GET") throw new Error("no rows"); }) }],
  ["failed", "maintenance fails", { apiCall: server((_method, path) => { if (path === "/MemoryMaintenance") throw new Error("no"); }) }],
  ["unresolved", "maintenance gives no complete answer", { apiCall: server((_method, path) => path === "/MemoryMaintenance" ? unanswered(path) : undefined) }],
  ["refused", "/Health is not served", { healthProbe: async () => ({ ok: false, elapsedMs: 1 }) }],
  ["paused", "REM is paused", { envPaused: true }],
  ["failed", "the pending count fails", { opsSearch: async () => { throw new Error("no count"); } }],
] as Array<[string, string, Partial<RunnerOpts>]>)("a dry run that ends as %p, because %s, has the mark: the run before it counts", async (status, _why, opts) => {
  await run();
  expect((await run({ ...opts, dryRun: true, nowOverride: new Date(T2) })).status).toBe(status as any);
  expect(lastRow()).toMatchObject({ status, runAt: T2, dryRun: true });
  expect(nightlyStatus()).toBe(reportWith(`Last run:    ${T1}, completed`));
}, 40_000);

test("the last run is found when more than 256 KiB of dry runs follow it", async () => {
  await run({ apiCall: server((method) => { if (method === "GET") throw new Error("no rows"); }) });
  await run({ dryRun: true, nowOverride: new Date(T2) });
  const dry = JSON.stringify(lastRow()) + "\n";
  appendFileSync(log, dry.repeat(Math.ceil(256 * 1024 / dry.length)));
  expect(nightlyStatus()).toBe(reportWith(`Last run:    ${T1}, failed`, "Errors:", "  - memory-count: no rows", "  - soul-count: no rows"));
}, 40_000);

test("an older row without a list of skips, entries and a time that are not text, an unknown status and a line that is cut off", () => {
  writeFileSync(log, JSON.stringify({ runAt: T1, status: "failed", errors: [5, "old", { toString: null }] }) + "\n");
  appendFileSync(log, `{"runAt":"${T2}","status":"comp`);
  expect(nightlyStatus()).toBe(reportWith(`Last run:    ${T1}, failed`, "Errors:", "  - old"));
  writeFileSync(log, JSON.stringify({ runAt: 5, status: "gone\x1b", errors: [], skips: ["a skip"] }) + "\n");
  expect(nightlyStatus()).toBe(reportWith("Last run:    unknown time", "Skips:", "  - a skip"));
}, 70_000);

test("control and format characters in the time of the run are escaped", () => {
  writeFileSync(log, JSON.stringify({ runAt: "a\x1b[2Kb\u202e", status: "completed", errors: [], skips: [] }) + "\n");
  expect(nightlyStatus()).toBe(reportWith("Last run:    a\\u{1b}[2Kb\\u{202e}, completed"));
}, 40_000);

test("a log that cannot be read is one line with the error code, and its path is escaped", () => {
  home = join(home, "a\x1b[2Kb\nc\u202e");
  mkdirSync(home);
  withoutLog = nightlyStatus();
  mkdirSync(join(home, ".flair", "logs", "rem-nightly.jsonl"), { recursive: true });
  const shown = join(home, ".flair", "logs", "rem-nightly.jsonl").replace("\x1b", "\\u{1b}").replace("\n", "\\u{0a}").replace("\u202e", "\\u{202e}");
  const line = `\n  Last run:    unknown (cannot read ${shown}: EISDIR)\n`;
  const report = nightlyStatus();
  expect(report).toContain(line);
  expect(report.replace(line, "\n")).toBe(withoutLog);
}, 40_000);
