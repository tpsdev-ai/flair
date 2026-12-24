/**
 * agent-home-writer-coverage-2433.test.ts — flair#2433.
 *
 * Checks source text for home helpers in files matching the ops-API Agent
 * insert/upsert pattern, and in the named resource and seed-based creator files.
 * Row-level behavior is covered by separate tests.
 */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The CLI's ops-API Agent create literal: an insert/upsert on table "Agent". */
const OPS_AGENT_CREATE_RE = /operation:\s*"(insert|upsert)"[\s\S]{0,300}?table:\s*"Agent"/g;

/** Remove block and line comments before matching source text. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** Every file under `root` that matches the ops-API Agent create idiom. */
function agentCreateFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
        if (stripComments(readFileSync(path, "utf8")).match(OPS_AGENT_CREATE_RE)) out.push(path);
      }
    }
  };
  walk(root);
  return out.sort();
}

test("the detector finds the ops-API Agent create idiom (self-proof)", () => {
  const synthetic = 'await fetch(url, { body: JSON.stringify({ operation: "insert", database: "flair", table: "Agent", records: [] }) });\n';
  expect(stripComments(synthetic).match(OPS_AGENT_CREATE_RE)).not.toBeNull();
});

test("files matching the ops-API Agent create pattern name shared home helpers", () => {
  const files = agentCreateFiles("src");
  // The known creation paths must actually be detected — the enumeration is not
  // vacuous.
  // flair#3489 slice 2b-i — `principal add` creates through the administrator command.
  // 2c-i: `mcp grant` creates through the administrator command, so it no
  // longer carries an ops-API Agent create.
  for (const expected of [
    "src/cli.ts",
    "src/lib/mcp-enable.ts",
  ]) {
    expect(files, `${expected} is enumerated`).toContain(expected);
  }
  const missing: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const reachesRule = src.includes("agent-home.js") &&
      (src.includes("resolveTargetInstanceId(") || src.includes("stampAgentHome("));
    if (!reachesRule) missing.push(file);
  }
  expect(missing).toEqual([]);
});

test("the Agent resource and named raw creator files contain the shared delegate call text", () => {
  expect(readFileSync("resources/Agent.ts", "utf8")).toContain("stampOriginatorOnCreate(");
  for (const file of ["resources/AgentSeed.ts", "resources/XAA.ts", "resources/mcp-handler.ts"]) {
    expect(readFileSync(file, "utf8"), `${file} stamps via the shared helper`).toContain("stampOriginatorOnCreate(");
  }
});

// Calls through helpers are invisible to the create-literal scan.
test("the named CLI files contain awaited creation calls", () => {
  const paths = ["src/commands/agent.ts", "src/commands/init.ts", "src/commands/import.ts"];
  for (const file of paths) {
    const raw = readFileSync(file, "utf8");
    // A stripped block could hide a home-less seed call (#2474).
    expect(raw).not.toContain("seedAgentViaOpsApi(");
    const src = stripComments(raw);
    expect(src).toContain("await insertAgentViaAdminMutation(");
    if (file === "src/commands/init.ts") expect(src).toContain("await cli.seedAgentWithLocalHome(");
    else expect(raw).not.toContain("seedAgentWithLocalHome(");
  }
});
