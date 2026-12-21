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
  // flair#3489 slice 2b-i — `src/commands/principal.ts`, `src/commands/init.ts`
  // and `src/commands/import.ts` no longer write the Agent row through the ops
  // API, and the shared literal in `src/cli.ts` is gone with them.
  for (const expected of [
    "src/commands/mcp.ts",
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

/**
 * flair#2474 — the writer-coverage test above sees only the file that carries
 * the ops-API create literal (cli.ts). A creation path that creates its Agent
 * row by CALLING a shared helper is invisible to it. This checks the source of
 * the THREE seed-based creation paths it names by file (`src/commands/agent.ts`,
 * `src/commands/init.ts`, `src/commands/import.ts`) by TEXT: since flair#3489
 * slice 2b-i each must name an awaited server creation call, and none may name
 * the retired ops-API seed. The rows those paths create are asserted by
 * test/unit-isolated/agent-home-creation-paths-2474 (agent add, import), the
 * remote-init isolated test, and test/integration/agent-home-2433.
 */
test("the named CLI Agent creation files contain awaited server creation calls", () => {
  const paths = ["src/commands/agent.ts", "src/commands/init.ts", "src/commands/import.ts"];
  for (const file of paths) {
    const src = readFileSync(file, "utf8");
    expect(src, `${file} names an awaited server creation call`).toContain("await insertAgentViaAdminMutation(");
    expect(src.includes("seedAgentWithLocalHome("), `${file} names the retired ops-API seed`).toBe(false);
    expect(src.includes("seedAgentViaOpsApi("), `${file} names the retired ops-API seed`).toBe(false);
  }
});
