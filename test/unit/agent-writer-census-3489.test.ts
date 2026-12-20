/**
 * agent-writer-census-3489.test.ts — flair#3489 slice 1: every Agent write site
 * in resources/ and src/ is listed here with a status. A site the scan finds
 * that no row lists fails, and a row whose site count no longer matches fails
 * (so a vanished site fails too). Nothing is converted in this slice: every
 * status is `pending-slice-<N>`.
 *
 * Idioms scanned: the raw table write (`(databases as any).flair.Agent.put(`),
 * the Agent resource's own `super.<verb>(` calls and its Agent-table alias
 * (`table.update(`), the operations-API write naming `table: "Agent"`, a SQL
 * literal writing `flair.Agent`, and Federation's inbound Agent write-back.
 * Reads (`get`, `search_by_*`, `SELECT`) are not sites.
 */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

type Kind =
  | "raw" | "super-post" | "super-put" | "super-patch" | "super-delete"
  | "agent-table-update" | "ops-insert" | "ops-upsert" | "ops-update" | "ops-delete"
  | "sql-write" | "federation-receive";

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
    for (const match of src.matchAll(OPS_RE)) add(file, `ops-${match[1]}` as Kind, 1);
    if (file === "resources/Agent.ts") {
      add(file, "super-post", count(src, SUPER_POST_RE));
      add(file, "super-put", count(src, SUPER_PUT_RE));
      add(file, "super-patch", count(src, SUPER_PATCH_RE));
      add(file, "super-delete", count(src, SUPER_DELETE_RE));
      add(file, "agent-table-update", count(src, AGENT_TABLE_UPDATE_RE));
    }
    if (file === "resources/AgentKeyRegister.ts") {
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
  { file: "src/commands/principal.ts", kind: "ops-update", sites: 2, label: "principal updates", status: "pending-slice-2" },
  { file: "src/commands/agent.ts", kind: "ops-update", sites: 1, label: "key rotation update", status: "pending-slice-2" },
  { file: "src/commands/agent.ts", kind: "ops-delete", sites: 1, label: "removal delete", status: "pending-slice-2" },
  { file: "src/commands/mcp.ts", kind: "ops-insert", sites: 1, label: "grant insert", status: "pending-slice-2" },
  { file: "src/commands/mcp.ts", kind: "ops-delete", sites: 1, label: "grant delete", status: "pending-slice-2" },
  { file: "src/commands/mcp.ts", kind: "sql-write", sites: 1, label: "grant rollback DELETE", status: "pending-slice-2" },
  { file: "src/lib/mcp-enable.ts", kind: "ops-insert", sites: 1, label: "MCP enable insert", status: "pending-slice-2" },
];

test("every detected Agent write site is listed exactly once, with its count", () => {
  const found = scan();
  const listed = new Map<string, Row>();
  for (const row of TABLE) {
    const key = `${row.file}\u0000${row.kind}`;
    expect(listed.has(key), `duplicate census row ${row.file} ${row.kind}`).toBe(false);
    listed.set(key, row);
    expect(row.status).toMatch(/^pending-slice-[2-5]$/);
  }
  const unlisted = [...found.keys()].filter((key) => !listed.has(key));
  expect(unlisted, "unlisted Agent write sites").toEqual([]);
  for (const [key, row] of listed) {
    expect(found.get(key) ?? 0, `${row.file} ${row.kind} (${row.label})`).toBe(row.sites);
  }
  const total = TABLE.reduce((sum, row) => sum + row.sites, 0);
  expect([...found.values()].reduce((sum, n) => sum + n, 0)).toBe(total);
});
