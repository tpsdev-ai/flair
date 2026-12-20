/**
 * agent-writer-census-3489.test.ts — flair#3489 slice 1: every Agent write site
 * in resources/ and src/ is listed here with a status. A site the scan finds
 * that no row lists fails, and a row whose site count no longer matches fails
 * (so a vanished site fails too). Slice 1 lists every site as
 * `pending-slice-<N>`; slice 2a converts the principal-updates row and adds
 * the typed client calls and the new command resource as `converted-slice-2a`.
 * The client-call census counts the read-only recheck command too, and the
 * legacy disable fallback stays listed as the one unlocked compatibility
 * exception.
 *
 * Idioms scanned: the raw table write (`(databases as any).flair.Agent.put(`),
 * the Agent resource's own `super.<verb>(` calls and its Agent-table alias
 * (`table.update(`), the operations-API write naming `table: "Agent"`, a SQL
 * literal writing `flair.Agent`, Federation's inbound Agent write-back, and
 * the typed client call that replaced the principal operations-API updates
 * (`postAgentAdminMutation({`).
 * Reads (`get`, `search_by_*`, `SELECT`) are not sites.
 */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

type Kind =
  | "raw" | "super-post" | "super-put" | "super-patch" | "super-delete"
  | "agent-table-update" | "ops-insert" | "ops-upsert" | "ops-update" | "ops-delete"
  | "sql-write" | "federation-receive" | "admin-mutation-client";

interface Row { file: string; kind: Kind; sites: number; label: string; status: string }

const RAW_RE = /\.flair\.Agent\.(put|post|patch|delete)\s*\(/g;
const SUPER_POST_RE = /super\.post\(/g;
const SUPER_PUT_RE = /super\.put\(/g;
const SUPER_PATCH_RE = /super\.patch\(/g;
const SUPER_DELETE_RE = /super\.delete\(/g;
const AGENT_TABLE_UPDATE_RE = /table\.update\(/g;
const OPS_RE = /operation:\s*"(insert|upsert|update|delete)"[\s\S]{0,300}?table:\s*"Agent"/g;
const SQL_WRITE_RE = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+flair\.Agent\b/gi;
const FEDERATION_RECEIVE_RE = /writeMerge = async \(\) => await writeBackCommittedRow\(/g;
/** A call of the typed AgentAdminMutation client (not its declaration). */
const ADMIN_MUTATION_CLIENT_RE = /postAgentAdminMutation\(\{/g;

/** Strip block and line comments so a doc example never counts as a write site. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function count(src: string, re: RegExp): number {
  re.lastIndex = 0;
  let n = 0;
  while (re.exec(src)) n++;
  return n;
}

function walk(root: string, out: string[] = []): string[] {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) out.push(path);
  }
  return out;
}

/** The write sites found, keyed `file\u0000kind`. */
function scan(): Map<string, number> {
  const found = new Map<string, number>();
  const add = (file: string, kind: Kind, n: number) => {
    if (n > 0) found.set(`${file}\u0000${kind}`, (found.get(`${file}\u0000${kind}`) ?? 0) + n);
  };
  for (const file of [...walk("resources"), ...walk("src")].sort()) {
    const src = stripComments(readFileSync(file, "utf8"));
    add(file, "raw", count(src, RAW_RE));
    add(file, "sql-write", count(src, SQL_WRITE_RE));
    add(file, "admin-mutation-client", count(src, ADMIN_MUTATION_CLIENT_RE));
    for (const match of src.matchAll(OPS_RE)) add(file, `ops-${match[1]}` as Kind, 1);
    if (file === "resources/Agent.ts") {
      add(file, "super-post", count(src, SUPER_POST_RE));
      add(file, "super-put", count(src, SUPER_PUT_RE));
      add(file, "super-patch", count(src, SUPER_PATCH_RE));
      add(file, "super-delete", count(src, SUPER_DELETE_RE));
      add(file, "agent-table-update", count(src, AGENT_TABLE_UPDATE_RE));
    }
    if (file === "resources/AgentKeyRegister.ts" || file === "resources/AgentAdminMutation.ts") {
      add(file, "agent-table-update", count(src, AGENT_TABLE_UPDATE_RE));
    }
    if (file === "resources/Federation.ts") {
      add(file, "federation-receive", count(src, FEDERATION_RECEIVE_RE));
    }
  }
  return found;
}

const TABLE: Row[] = [
  { file: "resources/Agent.ts", kind: "super-post", sites: 1, label: "POST", status: "pending-slice-3" },
  { file: "resources/Agent.ts", kind: "super-put", sites: 2, label: "PUT (both forms)", status: "pending-slice-3" },
  { file: "resources/Agent.ts", kind: "super-patch", sites: 1, label: "ordinary PATCH", status: "pending-slice-3" },
  { file: "resources/Agent.ts", kind: "agent-table-update", sites: 2, label: "home-stamp and principal write-back PATCH", status: "pending-slice-3" },
  { file: "resources/AgentSeed.ts", kind: "raw", sites: 1, label: "seed write", status: "pending-slice-4" },
  { file: "resources/AgentKeyRegister.ts", kind: "agent-table-update", sites: 1, label: "registration", status: "pending-slice-3" },
  { file: "resources/Federation.ts", kind: "federation-receive", sites: 1, label: "inbound row merge (Agent included)", status: "pending-slice-5" },
  { file: "resources/XAA.ts", kind: "raw", sites: 1, label: "IdP principal create", status: "pending-slice-4" },
  { file: "resources/mcp-handler.ts", kind: "raw", sites: 1, label: "MCP principal create", status: "pending-slice-2" },
  { file: "src/cli.ts", kind: "ops-insert", sites: 1, label: "agent insert", status: "pending-slice-2" },
  { file: "src/commands/principal.ts", kind: "ops-insert", sites: 1, label: "principal insert", status: "pending-slice-2" },
  { file: "src/commands/principal.ts", kind: "ops-update", sites: 1, label: "disable's one-time fallback for a server without the route (R3); the other update moved to AgentAdminMutation", status: "converted-slice-2a" },
  { file: "src/commands/principal.ts", kind: "admin-mutation-client", sites: 3, label: "status, promotion and recheck commands", status: "converted-slice-2a" },
  { file: "resources/AgentAdminMutation.ts", kind: "agent-table-update", sites: 1, label: "status and promotion under the Agent write lock", status: "converted-slice-2a" },
  { file: "src/commands/agent.ts", kind: "ops-update", sites: 1, label: "key rotation update", status: "pending-slice-2" },
  { file: "src/commands/agent.ts", kind: "ops-delete", sites: 1, label: "removal delete", status: "pending-slice-2" },
  { file: "src/commands/mcp.ts", kind: "ops-insert", sites: 1, label: "grant insert", status: "pending-slice-2" },
  { file: "src/commands/mcp.ts", kind: "ops-delete", sites: 1, label: "grant delete", status: "pending-slice-2" },
  { file: "src/commands/mcp.ts", kind: "sql-write", sites: 1, label: "grant rollback DELETE", status: "pending-slice-2" },
  { file: "src/lib/mcp-enable.ts", kind: "ops-insert", sites: 1, label: "MCP enable insert", status: "pending-slice-2" },
];

/** The exact (file, kind) keys this slice converts. */
const CONVERTED_SLICE_2A = [
  "src/commands/principal.ts\u0000ops-update",
  "src/commands/principal.ts\u0000admin-mutation-client",
  "resources/AgentAdminMutation.ts\u0000agent-table-update",
].sort();

/** The nine write sites that remain for slice 2. */
const REMAINING_SLICE_2 = [
  "resources/mcp-handler.ts\u0000raw",
  "src/cli.ts\u0000ops-insert",
  "src/commands/principal.ts\u0000ops-insert",
  "src/commands/agent.ts\u0000ops-update",
  "src/commands/agent.ts\u0000ops-delete",
  "src/commands/mcp.ts\u0000ops-insert",
  "src/commands/mcp.ts\u0000ops-delete",
  "src/commands/mcp.ts\u0000sql-write",
  "src/lib/mcp-enable.ts\u0000ops-insert",
].sort();

/** The classification problems of a census table (empty when it matches). */
function censusClassificationProblems(table: Row[]): string[] {
  const problems: string[] = [];
  const converted = table.filter((row) => row.status === "converted-slice-2a").map((row) => `${row.file}\u0000${row.kind}`).sort();
  const remaining = table.filter((row) => row.status === "pending-slice-2").map((row) => `${row.file}\u0000${row.kind}`).sort();
  if (JSON.stringify(converted) !== JSON.stringify(CONVERTED_SLICE_2A)) {
    problems.push(`converted set is ${JSON.stringify(converted)}`);
  }
  if (JSON.stringify(remaining) !== JSON.stringify(REMAINING_SLICE_2)) {
    problems.push(`remaining slice-2 set is ${JSON.stringify(remaining)}`);
  }
  return problems;
}

test("the converted and remaining-slice-2 sets are exact, and a changed unrelated row fails", () => {
  expect(censusClassificationProblems(TABLE)).toEqual([]);
  const mutated = TABLE.map((row) => ({ ...row }));
  const mcp = mutated.find((row) => row.file === "resources/mcp-handler.ts" && row.kind === "raw");
  if (!mcp) throw new Error("census fixture lost its MCP row");
  mcp.status = "converted-slice-2a";
  expect(censusClassificationProblems(mutated)).not.toEqual([]);
});

test("every detected Agent write site is listed exactly once, with its count", () => {
  const found = scan();
  const listed = new Map<string, Row>();
  for (const row of TABLE) {
    const key = `${row.file}\u0000${row.kind}`;
    expect(listed.has(key), `duplicate census row ${row.file} ${row.kind}`).toBe(false);
    listed.set(key, row);
    expect(row.status).toMatch(/^(pending-slice-[2-5]|converted-slice-2a)$/);
  }
  expect(censusClassificationProblems(TABLE)).toEqual([]);
  const unlisted = [...found.keys()].filter((key) => !listed.has(key));
  expect(unlisted, "unlisted Agent write sites").toEqual([]);
  for (const [key, row] of listed) {
    expect(found.get(key) ?? 0, `${row.file} ${row.kind} (${row.label})`).toBe(row.sites);
  }
  const total = TABLE.reduce((sum, row) => sum + row.sites, 0);
  expect([...found.values()].reduce((sum, n) => sum + n, 0)).toBe(total);
});
