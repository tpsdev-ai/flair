// show-missing-row-3568.test.ts — flair#3568, the built CLI against a REAL Harper:
// `agent show`, `principal show` and `soul get` for an id without a row print one
// line and exit 1, and another HTTP error is one line too, never a stack trace.
//
// Build prerequisite: dist/resources/*.js and dist/cli.js (`bun run build && bun run build:cli`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime";

const CLI = join(process.cwd(), "dist", "cli.js");
const AGENT_ID = "show-3568";
const SOUL_ID = `${AGENT_ID}:role`;
let harper: HarperInstance;
let home: string;

/** Run the built CLI as the administrator of the test's own instance, with an empty HOME. */
function flair(args: string[], env: Record<string, string> = {}): { code: number | null; stdout: string; stderr: string } {
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FLAIR_")));
  const childEnv = {
    ...own, HOME: home, NO_COLOR: "1", FLAIR_OUTPUT: "human",
    FLAIR_URL: harper.httpURL, FLAIR_OPS_TARGET: harper.opsURL,
    FLAIR_ADMIN_USER: harper.admin.username, FLAIR_ADMIN_PASS: harper.admin.password, ...env,
  };
  const run = spawnSync(nodeBin({ env: childEnv }), [CLI, ...args], { cwd: home, env: childEnv, encoding: "utf8", timeout: 30_000 });
  expect(run.error, `flair ${args.join(" ")}`).toBeUndefined();
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

beforeAll(async () => {
  harper = await startHarper();
  home = mkdtempSync(join(tmpdir(), "flair-3568-"));
  const createdAt = new Date().toISOString();
  for (const [table, row] of [
    ["Agent", { id: AGENT_ID, name: AGENT_ID, role: "agent", status: "active", publicKey: "k", createdAt }],
    ["Soul", { id: SOUL_ID, agentId: AGENT_ID, key: "role", value: "reviewer", durability: "permanent", createdAt }],
  ] as const) {
    const res = await fetch(harper.opsURL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
      body: JSON.stringify({ operation: "insert", database: "flair", table, records: [row] }),
      signal: AbortSignal.timeout(15_000),
    });
    expect(res.status, await res.text()).toBe(200);
  }
}, 180_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (home) rmSync(home, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#3568 — a missing row is one line, not a stack trace", () => {
  const cases = [
    { args: ["agent", "show"], line: "Error: no agent 'ghost' exists.\n" },
    { args: ["principal", "show"], line: "Error: no principal 'ghost' exists.\n" },
    { args: ["soul", "get"], line: "Error: no soul entry 'ghost' exists.\n" },
  ];
  for (const { args, line } of cases) {
    test(`${args.join(" ")}: the line on stderr, exit 1, and null with --json`, () => {
      expect(flair([...args, "ghost"])).toEqual({ code: 1, stdout: "", stderr: line });
      expect(flair([...args, "ghost", "--json"])).toEqual({ code: 1, stdout: "null\n", stderr: line });
    }, 120_000);
  }

  test("an existing row is shown with exit 0", () => {
    for (const args of [["agent", "show", AGENT_ID], ["principal", "show", AGENT_ID], ["soul", "get", SOUL_ID]]) {
      const shown = flair(args);
      expect(shown.code, shown.stderr).toBe(0);
      expect(shown.stdout).toContain(args[2]);
      const json = flair([...args, "--json"]);
      expect(json.code, json.stderr).toBe(0);
      expect(JSON.parse(json.stdout).id).toBe(args[2]);
    }
  }, 210_000);

  test("a successful answer without an id (an empty id reads the table's list) is no row either", () => {
    for (const { args, line } of cases) {
      expect(flair([...args, ""])).toEqual({ code: 1, stdout: "", stderr: line.replace("ghost", "") });
      expect(flair([...args, "", "--json"])).toEqual({ code: 1, stdout: "null\n", stderr: line.replace("ghost", "") });
    }
  }, 210_000);

  test("a 404 from a wrong URL and a refused password are one line that names the status, not a missing agent", () => {
    expect(flair(["agent", "show", "ghost"], { FLAIR_URL: `${harper.httpURL}/elsewhere` }))
      .toEqual({ code: 1, stdout: "", stderr: "Error: HTTP 404: Not found\n" });
    const refused = flair(["agent", "show", "ghost"], { FLAIR_ADMIN_PASS: "wrong" });
    expect(refused.code).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toMatch(/^Error: HTTP 401\b[^\n]*\n$/);
  }, 90_000);
});
