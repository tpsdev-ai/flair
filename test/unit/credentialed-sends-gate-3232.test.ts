/**
 * credentialed-sends-gate-3232.test.ts — flair#3232: the CI gate
 * scripts/ci/check-credentialed-sends.mjs. A send in src/, in one of the
 * source forms the script lists, whose headers carry an Authorization value
 * passes only in src/lib/auth-resolve.ts or src/lib/instance-credential-send.ts,
 * or at a site the allowlist names with a class and a reason. Each case runs
 * the real script against a fixture tree.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { load } from "js-yaml";
import { tempDir } from "../helpers/temp-dir.ts";

const ROOT = join(import.meta.dirname ?? __dirname, "..", "..");
const GATE = join(ROOT, "scripts", "ci", "check-credentialed-sends.mjs");

function tree(files: Record<string, string>, rows: unknown[] = []): string {
  const dir = tempDir("flair-3232-gate-");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  mkdirSync(join(dir, "scripts", "ci"), { recursive: true });
  writeFileSync(join(dir, "scripts", "ci", "credentialed-sends.allowlist.json"), JSON.stringify({ sites: rows }));
  return dir;
}

function gate(root: string, ...args: string[]): { code: number | null; stdout: string; stderr: string } {
  const run = spawnSync(process.execPath, [GATE, "--root", root, ...args], { encoding: "utf-8", timeout: 30_000 });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

function siteKeys(root: string): string[] {
  return gate(root, "--list").stdout.split("\n").filter((l) => l.includes("\t")).map((l) => l.split("\t")[1]);
}

const RAW = `export async function readThing(baseUrl: string, pass: string) {
  const res = await fetch(\`\${baseUrl}/Thing\`, {
    headers: { Authorization: \`Basic \${Buffer.from(\`admin:\${pass}\`).toString("base64")}\` },
  });
  return res.json();
}
`;

describe("check-credentialed-sends", () => {
  test("a raw credentialed fetch outside the two files fails the gate and names the file, line and remedy", () => {
    const root = tree({ "src/commands/thing.ts": RAW });
    const result = gate(root);
    expect(result.code, JSON.stringify(result)).toBe(1);
    expect(result.stderr).toContain("src/commands/thing.ts:2 sends a request with an Authorization header");
    expect(result.stderr).toContain("Send it through src/lib/instance-credential-send.ts");
  }, 30_000);

  test.each([
    ["a header object built first", `export async function f(u: string, a: string) { const headers = { "Content-Type": "application/json", authorization: a }; return fetch(u, { headers }); }\n`],
    ["a header set on a Headers object", `export async function f(u: string, a: string) { const h = new Headers(); h.set("Authorization", a); return fetch(u, { method: "POST", headers: h }); }\n`],
    ["a header returned by a local function", `function auth(a: string) { return { Authorization: a }; }\nexport async function f(u: string, a: string) { return fetch(u, { headers: auth(a) }); }\n`],
    ["an injected fetch", `export async function f(deps: { fetchImpl: typeof fetch }, u: string, a: string) { return deps.fetchImpl(u, { headers: { ...(a ? { Authorization: a } : {}) } }); }\n`],
    ["sendJsonRequest with an Authorization value", `import { sendJsonRequest } from "../lib/auth-resolve.js";\nexport async function f(u: string, a: string) { return sendJsonRequest(u, "GET", undefined, a, false); }\n`],
    ["a header built here and sent elsewhere", `export function headersFor(a: string) { return { Authorization: a }; }\n`],
    // flair#3238 round 3 (Gauge B3): header tuples, in any letter case.
    ["a Headers object built from [name, value] tuples", `export async function f(u: string, a: string) { return fetch(u, { headers: new Headers([["Authorization", a]]) }); }\n`],
    ["an init's headers as a lower-case tuple array", `export async function f(u: string, a: string) { const headers: [string, string][] = [["content-type", "x"], ["authorization", a]]; return fetch(u, { headers }); }\n`],
    ["a tuple array spread into a Headers object", `export async function f(u: string, a: string) { const auth: [string, string][] = [["AUTHORIZATION", a]]; return fetch(u, { headers: new Headers([...auth]) }); }\n`],
    ["a tuple built here and sent elsewhere", `export function headerPair(a: string): [string, string] { return ["Authorization", a]; }\n`],
  ])("%s is a site", (_name, source) => {
    const root = tree({ "src/commands/thing.ts": source });
    expect(siteKeys(root)).toHaveLength(1);
    expect(gate(root).code).toBe(1);
  }, 30_000);

  test("a tuple whose name is not Authorization, or that is not a pair, is not a site", () => {
    const root = tree({
      "src/commands/thing.ts": `export async function f(u: string, a: string) { return fetch(u, { headers: new Headers([["X-Trace", a], ["Accept", "json"]]) }); }
export const REDACTED = ["authorization", "cookie", "x-api-key"];
`,
    });
    expect(siteKeys(root)).toEqual([]);
  }, 30_000);

  // flair#3238 round 3 (thread ACifu): an identifier resolves to the declaration
  // visible where it is used. Two sibling functions that each declare
  // `headers` are two bindings: an allowlisted fetch in one does not mark the
  // other's builder as used.
  test("a builder in a sibling function with the same variable name is its own site", () => {
    const root = tree({
      "src/commands/thing.ts": `export async function allowed(u: string, a: string) { const headers = { Authorization: a }; return fetch(u, { headers }); }
export async function other(transport: (h: unknown) => Promise<unknown>, a: string) { const headers = { Authorization: a }; return transport(headers); }
`,
    });
    const keys = siteKeys(root);
    expect(keys, keys.join("\n")).toEqual([
      "src/commands/thing.ts | allowed | fetch(u) #1",
      "src/commands/thing.ts | other | builds { Authorization: a } #1",
    ]);
  }, 30_000);

  test("an outer declaration a nested function captures still reaches its send", () => {
    const root = tree({
      "src/commands/thing.ts": `export async function f(u: string, a: string) { const headers = { Authorization: a }; const send = () => fetch(u, { headers }); return send(); }
`,
    });
    expect(siteKeys(root)).toEqual(["src/commands/thing.ts | f > send | fetch(u) #1"]);
  }, 30_000);

  test("a parameter named like an outer header object shadows it", () => {
    const root = tree({
      "src/commands/thing.ts": `const headers = { Authorization: "Basic x" };
export async function f(u: string, headers: Record<string, string>) { return fetch(u, { headers }); }
`,
    });
    // The fetch sends whatever its caller passes; the outer builder is a site of its own.
    expect(siteKeys(root)).toEqual(['src/commands/thing.ts | <module> | builds { Authorization: "Basic x" } #1']);
  }, 30_000);

  test("the same send in auth-resolve or the helper is not a site", () => {
    const root = tree({ "src/lib/auth-resolve.ts": RAW, "src/lib/instance-credential-send.ts": RAW });
    expect(siteKeys(root)).toEqual([]);
    expect(gate(root).code).toBe(0);
  }, 30_000);

  test("a send through the helper, with no Authorization header of its own, passes", () => {
    const root = tree({
      "src/commands/thing.ts": `import { instanceRestRequest } from "../lib/instance-credential-send.js";
export async function readThing(baseUrl: string, opsUrl: string, pass: string) {
  return instanceRestRequest({ httpUrl: baseUrl, opsUrl }, { scheme: "basic", secret: pass, source: "FLAIR_ADMIN_PASS" }, "GET", "/Thing", undefined);
}
`,
    });
    const result = gate(root);
    expect(result.code, JSON.stringify(result)).toBe(0);
  }, 30_000);

  test("a site with a reviewed row passes; the row's class and reason are required", () => {
    const root = tree({ "src/commands/thing.ts": RAW });
    const [site] = siteKeys(root);
    expect(site).toBe("src/commands/thing.ts | readThing | fetch(`${baseUrl}/Thing`) #1");
    expect(gate(tree({ "src/commands/thing.ts": RAW }, [{ site, class: "explicit only", reason: "fixture" }])).code).toBe(0);
    const badClass = gate(tree({ "src/commands/thing.ts": RAW }, [{ site, class: "trusted", reason: "fixture" }]));
    expect(badClass.code).toBe(1);
    expect(badClass.stderr).toContain(`names class "trusted"`);
    const noReason = gate(tree({ "src/commands/thing.ts": RAW }, [{ site, class: "explicit only", reason: " " }]));
    expect(noReason.code).toBe(1);
    expect(noReason.stderr).toContain("missing its site, class or reason");
  }, 30_000);

  test("a row whose site is gone fails the gate, so the list shrinks by deletion", () => {
    const root = tree({ "src/commands/thing.ts": "export const x = 1;\n" }, [
      { site: "src/commands/thing.ts | readThing | fetch(`${baseUrl}/Thing`) #1", class: "explicit only", reason: "fixture" },
    ]);
    const result = gate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("matches no site in src/: delete the row");
  }, 30_000);

  test("this tree passes, and every row names one of the gate's classes", () => {
    const result = gate(ROOT);
    expect(result.code, result.stderr).toBe(0);
    const allowlist = JSON.parse(readFileSync(join(ROOT, "scripts", "ci", "credentialed-sends.allowlist.json"), "utf-8"));
    const counts: Record<string, number> = {};
    for (const row of allowlist.sites) counts[row.class] = (counts[row.class] ?? 0) + 1;
    // flair#3238 round 3 ruling (R3-2): the loopback-host sends whose port is
    // selectable stay outside the guard, labelled, until slice 1b-2 moves them;
    // no row is "fixed loopback" (no site has a constant host AND port), and no
    // row is pending this PR.
    expect(counts["loopback host, selectable port (deferred: slice 1b-2)"]).toBe(44);
    expect(counts["pair proof (ops listener proven before send)"]).toBe(1);
    expect(counts["fixed loopback"]).toBeUndefined();
    expect(counts["pending round 3"]).toBeUndefined();
    expect(allowlist.sites).toHaveLength(75);
  }, 30_000);

  test("CI runs the gate in the lint job that installs the lockfile's typescript", () => {
    const workflow = load(readFileSync(join(ROOT, ".github", "workflows", "test.yml"), "utf-8")) as {
      jobs: Record<string, { steps: Array<{ run?: string }> }>;
    };
    const steps = workflow.jobs["cli-spawn-budgets"].steps.map((s) => s.run ?? "");
    const install = steps.findIndex((r) => r.includes("bun install --frozen-lockfile"));
    const run = steps.findIndex((r) => r.trim() === "node scripts/ci/check-credentialed-sends.mjs");
    expect(install).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(install);
  });
});
