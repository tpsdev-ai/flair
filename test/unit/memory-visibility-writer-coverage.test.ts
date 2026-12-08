/**
 * memory-visibility-writer-coverage.test.ts — every raw Memory write site is
 * classified against the create-visibility rule.
 *
 * A Memory row created through a RAW table handle bypasses Memory.post()/put()
 * and patch(), so it must apply the create-visibility stamp itself. This
 * inventory enumerates the raw Memory write idiom —
 * `(databases as any).flair.Memory.<verb>(` and `writeBackCommittedRow` calls
 * whose table argument resolves to Memory or to "?" — groups the sites by file
 * and requires a reviewed policy entry with an expected count. A new file, a
 * new site in a classified file, or a removed site fails the lane.
 *
 * What this cannot see: writes through Harper's operations API (`:9925`), MQTT
 * writes, and a table handle that escapes the file (a caller-supplied table, a
 * table map, a returned handle) beyond the one shared write-back call the
 * helper resolves by argument.
 */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { writerHelperCalls } from "../helpers/raw-table-writers";

const WRITE_VERBS = ["put", "post", "patch", "delete", "update"] as const;
const RAW_WRITE_RE = new RegExp(`\\.flair\\.Memory\\.(${WRITE_VERBS.join("|")})\\s*\\(`, "g");

/** The synced table a write-back call's first argument names, resolved only
 *  when unambiguous: a direct `<expr>.flair.Memory` member, or an identifier
 *  the checker resolves to a single const initialised with such a member.
 *  Anything else resolves to "?" and needs its own reviewed entry. */
function writeBackTable(call: ts.CallExpression): string {
  const unwrap = (node: ts.Expression): ts.Expression => {
    let current = node;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current)) current = current.expression;
    return current;
  };
  const directTable = (node: ts.Expression): string | undefined => {
    const expr = unwrap(node);
    if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== "Memory") return undefined;
    const owner = unwrap(expr.expression);
    return ts.isPropertyAccessExpression(owner) && owner.name.text === "flair" ? "Memory" : undefined;
  };
  const arg = call.arguments[0];
  if (!arg) return "?";
  const direct = directTable(arg);
  if (direct) return direct;
  const expr = unwrap(arg);
  if (!ts.isIdentifier(expr)) return "?";
  const source = call.getSourceFile();
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => name === source.fileName ? source : undefined;
  const checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
  const declarations = checker.getSymbolAtLocation(expr)?.declarations;
  if (declarations?.length !== 1) return "?";
  const [binding] = declarations;
  if (!ts.isVariableDeclaration(binding) || !binding.initializer) return "?";
  const list = binding.parent;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return "?";
  return directTable(binding.initializer) ?? "?";
}

type Classification = "STAMPS" | "INHERITS" | "NON_CREATE" | "EXEMPT" | "KNOWN_GAP";

/**
 * STAMPS: the create path calls stampCreateVisibility.
 * INHERITS: the row's visibility comes from a predecessor the caller resolves.
 * NON_CREATE: the row must already exist (update, delete, merge, counter).
 * EXEMPT: physical snapshot restore or a migration write-back; the backfill
 *   covers its rows.
 * KNOWN_GAP: the skill successor builder (slice 2) and federation receive
 *   (slice 3) of #3302.
 */
type PolicyEntry = { count: number; classification: Classification; note: string };
const POLICY: Record<string, PolicyEntry[]> = {
  "resources/AgentSeed.ts": [
    { count: 1, classification: "STAMPS", note: "POST /AgentSeed raw starter-Memory create" },
  ],
  "resources/Federation.ts": [
    { count: 2, classification: "KNOWN_GAP", note: "FederationSync receive merge write-backs; #3302 slice 3" },
  ],
  "resources/Memory.ts": [
    { count: 1, classification: "STAMPS", note: "post() raw memory-row create" },
    { count: 1, classification: "STAMPS", note: "put() raw memory-row persist" },
    { count: 5, classification: "NON_CREATE", note: "supersede close, granted close, reindex, re-embed update, delete" },
  ],
  "resources/MemoryFeed.ts": [
    { count: 1, classification: "STAMPS", note: "POST /FeedMemories create/update through the shared write-back helper" },
    { count: 1, classification: "NON_CREATE", note: "deduplicated ephemeral expiry update" },
  ],
  "resources/MemoryMaintenance.ts": [
    { count: 2, classification: "NON_CREATE", note: "expire/archive updates and delete of existing rows" },
  ],
  "resources/MemoryReindex.ts": [
    { count: 1, classification: "NON_CREATE", note: "admin reindex re-PUT of an existing row" },
  ],
  "resources/auth-middleware.ts": [
    { count: 1, classification: "NON_CREATE", note: "embedding backfill update write-back" },
  ],
  "resources/migrations/synthetic-test-migration.ts": [
    { count: 1, classification: "EXEMPT", note: "test-only migration write-back" },
  ],
  "resources/migrations/visibility-backfill.ts": [
    { count: 1, classification: "EXEMPT", note: "visibility backfill write-back" },
  ],
  "resources/promotion-stamp.ts": [
    { count: 1, classification: "NON_CREATE", note: "promotion stamp on an existing row" },
  ],
  "resources/skill-version-write.ts": [
    { count: 2, classification: "KNOWN_GAP", note: "skill successor builder; #3302 slice 2" },
  ],
  "resources/table-helpers.ts": [
    { count: 1, classification: "NON_CREATE", note: "patchRecord merges into an existing row" },
  ],
  "resources/usage-recording.ts": [
    { count: 1, classification: "NON_CREATE", note: "usage counter on an existing row" },
  ],
};

function resourceSources(root = "resources"): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return resourceSources(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function enumerateRawWriteSites(src: string, file: string): Map<string, number> {
  const counts = new Map<string, number>();
  const code = stripComments(src);
  const re = new RegExp(RAW_WRITE_RE.source, "g");
  for (const match of code.matchAll(re)) {
    const key = `${file}|${match[1]}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const call of writerHelperCalls(file, src)) {
    if (call.helper !== "writeBackCommittedRow") continue;
    const table = writeBackTable(call.call);
    if (table !== "Memory" && table !== "?") continue;
    const key = `${file}|write-back-${table}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function enumerateAll(): Map<string, number> {
  const all = new Map<string, number>();
  for (const file of resourceSources()) {
    for (const [key, n] of enumerateRawWriteSites(readFileSync(file, "utf8"), file)) {
      all.set(key, (all.get(key) ?? 0) + n);
    }
  }
  return all;
}

test("the detector finds a raw Memory write site (self-proof)", () => {
  const synthetic = `async function leak(id) {\n  await (databases as any).flair.Memory.put({ id });\n}\n`;
  expect([...enumerateRawWriteSites(synthetic, "resources/__synthetic__.ts").keys()])
    .toEqual(["resources/__synthetic__.ts|put"]);
});

test("a write-back call through a Memory handle and one through a variable are both enumerated", () => {
  const direct = [
    'import { writeBackCommittedRow } from "./write-back.js";',
    "async function write(id) {",
    '  await writeBackCommittedRow((databases as any).flair.Memory, id, (row) => ({ write: row }), { label: "fixture" });',
    "}",
  ].join("\n");
  expect([...enumerateRawWriteSites(direct, "resources/__direct__.ts").keys()])
    .toEqual(["resources/__direct__.ts|write-back-Memory"]);
  const variable = [
    'import { writeBackCommittedRow } from "./write-back.js";',
    "const target = (databases as any).flair.Memory;",
    "async function write(id) {",
    '  await writeBackCommittedRow(target, id, (row) => ({ write: row }), { label: "fixture" });',
    "}",
  ].join("\n");
  expect([...enumerateRawWriteSites(variable, "resources/__variable__.ts").keys()])
    .toEqual(["resources/__variable__.ts|write-back-Memory"]);
  const unresolved = [
    'import { writeBackCommittedRow } from "./write-back.js";',
    "async function write(table, id) {",
    '  await writeBackCommittedRow(table, id, (row) => ({ write: row }), { label: "fixture" });',
    "}",
  ].join("\n");
  expect([...enumerateRawWriteSites(unresolved, "resources/__unresolved__.ts").keys()])
    .toEqual(["resources/__unresolved__.ts|write-back-?"]);
});

test("every raw Memory write site under resources/ has a reviewed policy entry with the expected count", () => {
  const detected = enumerateAll();
  const byFile = new Map<string, number>();
  for (const [key, count] of detected) {
    const file = key.split("|")[0];
    byFile.set(file, (byFile.get(file) ?? 0) + count);
  }
  const undetectedInPolicy: string[] = [];
  const countMismatch: string[] = [];
  for (const [file, count] of byFile) {
    const entries = POLICY[file];
    const expected = entries ? entries.reduce((n, entry) => n + entry.count, 0) : 0;
    if (!entries) undetectedInPolicy.push(`${file} (x${count})`);
    else if (expected !== count) countMismatch.push(`${file}: policy ${expected}, detected ${count}`);
  }
  const stale = Object.keys(POLICY).filter((file) => !byFile.has(file));
  expect({ undetectedInPolicy, countMismatch, stale }).toEqual({ undetectedInPolicy: [], countMismatch: [], stale: [] });
});

test("every STAMPS file calls stampCreateVisibility", () => {
  const missing = Object.entries(POLICY)
    .filter(([, entries]) => entries.some((entry) => entry.classification === "STAMPS"))
    .filter(([file]) => !readFileSync(file, "utf8").includes("stampCreateVisibility("))
    .map(([file]) => file);
  expect(missing).toEqual([]);
});
