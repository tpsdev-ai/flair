/**
 * agent-writer-census-3489.test.ts — flair#3489 slice 1: every Agent write site
 * the patterns below detect in resources/ and src/ is listed here with a
 * status. A detected site that no row lists fails, and a row whose count no
 * longer matches fails. Counts are per file and kind, so a removed site
 * replaced by another matching site in the same file and kind is not detected.
 * Writers the patterns cannot see are listed separately as
 * declared-not-detected. Slice 2a's server half converts the endpoint's status
 * and promotion write; its other statuses are `pending-slice-<N>`, and the
 * CLI's own operations-API writer for the same commands is `pending-2a-cli`.
 *
 * Patterns: the raw table write (`.flair.Agent.put|post|patch|delete(`), the
 * Agent resource's own `super.<verb>(` calls and its Agent-table alias
 * (`table.update(`), an operations-API insert/upsert/update/delete with the
 * text `table: "Agent"` at the same brace level, a SQL literal writing
 * `flair.Agent`, and Federation's inbound Agent write-back. These are textual
 * matches, not a parse: a key ending in `table` (`writable: "Agent"`) or a
 * brace inside a string can mislead them. The patterns name write verbs only;
 * `get`, `search_by_*` and `SELECT` do not match them.
 */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

type Kind =
  | "raw" | "super-post" | "super-put" | "super-patch" | "super-delete"
  | "agent-table-update" | "agent-table-create" | "agent-table-delete" | "ops-insert" | "ops-upsert" | "ops-update" | "ops-delete"
  | "sql-write" | "federation-receive" | "admin-mutation-client" | "creation-client" | "rotation-client" | "removal-client";

/** Writers the scanner cannot see, inventoried by hand. */
type DeclaredKind = "delegated-write";

interface Row { file: string; kind: Kind; sites: number; label: string; status: string }
interface DeclaredRow { file: string; kind: DeclaredKind; sites: number; label: string; status: string; detection: "declared-not-detected" }

const ADMIN_MUTATION_CLIENT_RE = /postAgentAdminMutation\(\{/g;
/** The calls onto the creation helpers, which themselves send the typed commands. */
const CREATION_CLIENT_RE = /\b(?:prepareAgentCreation|prepareAgentCreationAfterDeployment|insertAgentViaAdminMutation|addPrincipalViaAdminMutation|insertIdpPrincipalViaAdminMutation)\(/g;
/** The rotation command's two typed calls: its preparation and the version-bound rotation. */
const ROTATION_CLIENT_RE = /\b(?:prepareAgentRotation|rotateAgentKey)\(/g;
/** The removal command's typed calls: its two preparations and the version-bound removal. */
const REMOVAL_CLIENT_RE = /\b(?:prepareAgentRemoval|removeAgentViaAdminMutation)\(/g;
/** The modules whose typed calls onto the administrator command resource are counted. */
const CLIENT_FILES = new Set([
  "src/commands/principal.ts",
  "src/lib/agent-creation.ts",
]);
/** The modules whose creation-helper calls are counted. */
const CREATION_CLIENT_FILES = new Set([
  "src/commands/agent.ts",
  "src/commands/init.ts",
  "src/commands/import.ts",
  "src/commands/mcp.ts",
  "src/lib/mcp-enable.ts",
]);
const RAW_RE = /\.flair\.Agent\.(put|post|patch|delete)\s*\(/g;
const SUPER_POST_RE = /super\.post\(/g;
const SUPER_PUT_RE = /super\.put\(/g;
const SUPER_PATCH_RE = /super\.patch\(/g;
const SUPER_DELETE_RE = /super\.delete\(/g;
const AGENT_TABLE_UPDATE_RE = /table\.update\(/g;
const AGENT_TABLE_CREATE_RE = /table\.create\(/g;
const AGENT_TABLE_DELETE_RE = /table\.delete\(/g;
const OPS_RE = /operation:\s*"(insert|upsert|update|delete)"/g;
const OPS_AGENT_TABLE_RE = /table:\s*"Agent"/;
const SQL_WRITE_RE = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+flair\.Agent\b/gi;
const FEDERATION_RECEIVE_RE = /writeMerge = async \(\) => await writeBackCommittedRow\(/g;

/** Strip block and line comments in one pass, keeping `//` after `:` for URLs. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, "");
}

/**
 * The text of the innermost `{ ... }` around `index` at its own brace level,
 * with nested braces' contents removed, so a textual match here sits at the
 * same brace level as the operation. A brace counter, not a parser: braces
 * inside strings are counted too.
 */
function ownObjectText(src: string, index: number): string {
  let start = -1;
  for (let i = index, depth = 0; i >= 0; i--) {
    if (src[i] === "}") depth++;
    else if (src[i] === "{") {
      if (depth === 0) { start = i; break; }
      depth--;
    }
  }
  if (start < 0) return "";
  let own = "";
  for (let i = start + 1, depth = 0; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0) own += src[i];
  }
  return own;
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

/** The detected write sites in one file's source, by kind (zero counts omitted). */
function scanSource(file: string, text: string): Map<Kind, number> {
  const found = new Map<Kind, number>();
  const add = (kind: Kind, n: number) => {
    if (n > 0) found.set(kind, (found.get(kind) ?? 0) + n);
  };
  const src = stripComments(text);
  add("raw", count(src, RAW_RE));
  add("sql-write", count(src, SQL_WRITE_RE));
  for (const match of src.matchAll(OPS_RE)) {
    if (OPS_AGENT_TABLE_RE.test(ownObjectText(src, match.index ?? 0))) add(`ops-${match[1]}` as Kind, 1);
  }
  if (file === "resources/Agent.ts") {
    add("super-post", count(src, SUPER_POST_RE));
    add("super-put", count(src, SUPER_PUT_RE));
    add("super-patch", count(src, SUPER_PATCH_RE));
    add("super-delete", count(src, SUPER_DELETE_RE));
    add("agent-table-update", count(src, AGENT_TABLE_UPDATE_RE));
  }
  if (file === "resources/AgentKeyRegister.ts" || file === "resources/AgentAdminMutation.ts") add("agent-table-update", count(src, AGENT_TABLE_UPDATE_RE));
  if (file === "resources/AgentAdminMutation.ts" || file === "resources/agent-create.ts") add("agent-table-create", count(src, AGENT_TABLE_CREATE_RE));
  if (file === "resources/AgentAdminMutation.ts") add("agent-table-delete", count(src, AGENT_TABLE_DELETE_RE));
  if (file === "resources/Federation.ts") add("federation-receive", count(src, FEDERATION_RECEIVE_RE));
  if (CLIENT_FILES.has(file)) add("admin-mutation-client", count(src, ADMIN_MUTATION_CLIENT_RE));
  if (CREATION_CLIENT_FILES.has(file)) add("creation-client", count(src, CREATION_CLIENT_RE));
  if (file === "src/commands/agent.ts") add("rotation-client", count(src, ROTATION_CLIENT_RE));
  if (file === "src/commands/agent.ts" || file === "src/commands/mcp.ts") add("removal-client", count(src, REMOVAL_CLIENT_RE));
  return found;
}

/** The detected write sites in resources/ and src/, keyed `file\u0000kind`. */
function scan(): Map<string, number> {
  const found = new Map<string, number>();
  for (const file of [...walk("resources"), ...walk("src")].sort()) {
    for (const [kind, n] of scanSource(file, readFileSync(file, "utf8"))) found.set(`${file}\u0000${kind}`, n);
  }
  return found;
}

const TABLE: Row[] = [
  { file: "resources/Agent.ts", kind: "super-post", sites: 1, label: "POST", status: "pending-slice-3" },
  { file: "resources/Agent.ts", kind: "super-put", sites: 2, label: "PUT (both forms) through the verb helper", status: "converted-slice-3" },
  { file: "resources/Agent.ts", kind: "super-patch", sites: 2, label: "ordinary PATCH through the verb helper, and the non-object body's unanswered passthrough", status: "converted-slice-3" },
  { file: "resources/Agent.ts", kind: "super-delete", sites: 1, label: "DELETE through the verb helper", status: "converted-slice-3" },
  { file: "resources/Agent.ts", kind: "agent-table-update", sites: 2, label: "home-stamp and principal write-back PATCH, through the verb helper", status: "converted-slice-3" },
  { file: "resources/AgentSeed.ts", kind: "raw", sites: 1, label: "seed write", status: "pending-slice-4" },
  { file: "resources/AgentKeyRegister.ts", kind: "agent-table-update", sites: 1, label: "registration, with the hold limit, the priority and the fence", status: "converted-slice-3" },
  { file: "resources/Federation.ts", kind: "federation-receive", sites: 1, label: "inbound row merge (Agent included): takes no lock, checks the row it read at its commit", status: "converted-slice-5" },
  { file: "resources/XAA.ts", kind: "raw", sites: 1, label: "IdP principal create", status: "pending-slice-4" },
  { file: "resources/mcp-handler.ts", kind: "raw", sites: 0, label: "MCP principal create (now agent-create.ts)", status: "converted-slice-2c-iii" },
  { file: "resources/agent-create.ts", kind: "agent-table-create", sites: 1, label: "the first-use principal's staged creates (Agent and Credential)", status: "converted-slice-2c-iii" },
  { file: "src/cli.ts", kind: "ops-insert", sites: 1, label: "Fabric provisioning agent insert", status: "pending-slice-2" },
  { file: "src/commands/agent.ts", kind: "creation-client", sites: 2, label: "agent add's prepare and insert", status: "converted-slice-2b-i" },
  { file: "src/commands/agent.ts", kind: "rotation-client", sites: 2, label: "agent rotate-key's prepare and rotateKey", status: "converted-slice-2b-ii" },
  { file: "src/commands/agent.ts", kind: "removal-client", sites: 4, label: "agent remove's two preparations, its later reads for an id with no Agent row, and its removal", status: "converted-slice-2b-ii" },
  { file: "resources/AgentAdminMutation.ts", kind: "agent-table-delete", sites: 1, label: "the removal command's one staged delete", status: "converted-slice-2b-ii" },
  { file: "src/commands/init.ts", kind: "creation-client", sites: 6, label: "local, remote and Fabric init's prepare and insert", status: "converted-slice-2b-i" },
  { file: "src/commands/import.ts", kind: "creation-client", sites: 2, label: "import's prepare and insert", status: "converted-slice-2b-i" },
  { file: "src/lib/agent-creation.ts", kind: "admin-mutation-client", sites: 6, label: "administrator-command sends: prepare, insertAgent, addPrincipal, insertIdpPrincipal, rotateKey, remove", status: "converted-slice-2b-i" },
  { file: "resources/AgentAdminMutation.ts", kind: "agent-table-create", sites: 1, label: "the insert commands' one staged create", status: "converted-slice-2b-i" },
  { file: "src/commands/principal.ts", kind: "ops-update", sites: 1, label: "disable's operations fallback (deliberate compatibility exception: no Agent write lock)", status: "converted-slice-2a" },
  { file: "src/commands/principal.ts", kind: "admin-mutation-client", sites: 3, label: "the three principal command call sites: status and promote write, recheck reads only", status: "converted-slice-2a" },
  { file: "resources/AgentAdminMutation.ts", kind: "agent-table-update", sites: 3, label: "2a status/promotion, 2b-i principal write-back and 2b-ii rotation", status: "converted-slice-2a" },
  { file: "src/commands/agent.ts", kind: "ops-update", sites: 0, label: "key rotation update (now the rotateKey command)", status: "converted-slice-2b-ii" },
  { file: "src/commands/agent.ts", kind: "ops-delete", sites: 0, label: "removal delete (now the remove command)", status: "converted-slice-2b-ii" },
  { file: "src/commands/mcp.ts", kind: "ops-insert", sites: 0, label: "grant insert (now the mcpClient insertAgent command)", status: "converted-slice-2c-i" },
  { file: "src/commands/mcp.ts", kind: "ops-delete", sites: 0, label: "revoke delete (now the version-bound remove command)", status: "converted-slice-2c-i" },
  { file: "src/commands/mcp.ts", kind: "sql-write", sites: 0, label: "grant rollback DELETE (now the version-bound remove command)", status: "converted-slice-2c-i" },
  { file: "src/commands/mcp.ts", kind: "creation-client", sites: 2, label: "grant preparation and insert", status: "converted-slice-2c-i" },
  { file: "src/commands/mcp.ts", kind: "removal-client", sites: 3, label: "revoke's preparation and removal, and grant's rollback removal", status: "converted-slice-2c-i" },
  { file: "src/lib/mcp-enable.ts", kind: "ops-insert", sites: 0, label: "MCP enable insert (now the insertIdpPrincipal command)", status: "converted-slice-2c-ii" },
  { file: "src/lib/mcp-enable.ts", kind: "creation-client", sites: 2, label: "identity mapping's prepare and insertIdpPrincipal", status: "converted-slice-2c-ii" },
];

/** Not matched by any pattern above: listed so the inventory names them, not checked against the source. */
const DECLARED: DeclaredRow[] = [
  { file: "resources/in-process-api.ts", kind: "delegated-write", sites: 2, label: "admin agent create and put through the Agent resource's POST", status: "pending-slice-3", detection: "declared-not-detected" },

  { file: "src/lib/agent-home.ts", kind: "delegated-write", sites: 1, label: "home-stamp PATCH over REST, retried on 503 agent_busy and 409 stored_row_changed", status: "converted-slice-3", detection: "declared-not-detected" },
  { file: "src/commands/restore.ts", kind: "delegated-write", sites: 1, label: "restore PUT over REST (Agent rows included)", status: "converted-slice-3", detection: "declared-not-detected" },
];

/** The (file, kind) keys slice 2c-iii converts. */
const CONVERTED_SLICE_2C_III = [
  "resources/mcp-handler.ts\u0000raw",
  "resources/agent-create.ts\u0000agent-table-create",
];

/** The (file, kind) keys slice 2a converts, plus its named compatibility exception (disable's operations fallback). */
const CONVERTED_SLICE_2A = [
  "src/commands/principal.ts\u0000ops-update",
  "src/commands/principal.ts\u0000admin-mutation-client",
  "resources/AgentAdminMutation.ts\u0000agent-table-update",
];

/** The (file, kind) keys slice 2b-i converts. */
const CONVERTED_SLICE_2B_I = [
  "src/lib/agent-creation.ts\u0000admin-mutation-client",
  "resources/AgentAdminMutation.ts\u0000agent-table-create",
  "src/commands/agent.ts\u0000creation-client",
  "src/commands/init.ts\u0000creation-client",
  "src/commands/import.ts\u0000creation-client",
];

/** The (file, kind) keys slice 3 converts: PATCH, PUT, DELETE, the home stamp, the write-back and registration. */
const CONVERTED_SLICE_3 = [
  "resources/Agent.ts\u0000super-patch",
  "resources/Agent.ts\u0000super-put",
  "resources/Agent.ts\u0000super-delete",
  "resources/Agent.ts\u0000agent-table-update",
  "resources/AgentKeyRegister.ts\u0000agent-table-update",
];

/** The (file, kind) keys slice 2b-ii converts. */
const CONVERTED_SLICE_2B_II = [
  "src/commands/agent.ts\u0000ops-update",
  "src/commands/agent.ts\u0000ops-delete",
  "src/commands/agent.ts\u0000rotation-client",
  "src/commands/agent.ts\u0000removal-client",
  "resources/AgentAdminMutation.ts\u0000agent-table-delete",
];

/** The (file, kind) keys slice 2c-i converts. */
const CONVERTED_SLICE_2C_I = [
  "src/commands/mcp.ts\u0000ops-insert",
  "src/commands/mcp.ts\u0000ops-delete",
  "src/commands/mcp.ts\u0000sql-write",
  "src/commands/mcp.ts\u0000creation-client",
  "src/commands/mcp.ts\u0000removal-client",
];

/** The (file, kind) keys of other CLI operations-API writers left for slice 2a (none; the fallback is listed above). */
const PENDING_2A_CLI: string[] = [];

/** The (file, kind) keys slice 2c-ii converts. */
const CONVERTED_SLICE_2C_II = [
  "src/lib/mcp-enable.ts\u0000ops-insert",
  "src/lib/mcp-enable.ts\u0000creation-client",
];

/** The classification problems of a census table (empty when it matches). */
function censusClassificationProblems(table: Row[]): string[] {
  const problems: string[] = [];
  const keyed = (status: string) => table.filter((row) => row.status === status).map((row) => `${row.file}\u0000${row.kind}`).sort();
  if (JSON.stringify(keyed("converted-slice-2c-iii")) !== JSON.stringify([...CONVERTED_SLICE_2C_III].sort())) {
    problems.push(`converted 2c-iii set is ${JSON.stringify(keyed("converted-slice-2c-iii"))}`);
  }
  if (JSON.stringify(keyed("converted-slice-2a")) !== JSON.stringify([...CONVERTED_SLICE_2A].sort())) {
    problems.push(`converted set is ${JSON.stringify(keyed("converted-slice-2a"))}`);
  }
  if (JSON.stringify(keyed("pending-2a-cli")) !== JSON.stringify([...PENDING_2A_CLI].sort())) {
    problems.push(`pending-2a-cli set is ${JSON.stringify(keyed("pending-2a-cli"))}`);
  }
  if (JSON.stringify(keyed("converted-slice-3")) !== JSON.stringify([...CONVERTED_SLICE_3].sort())) {
    problems.push(`converted slice-3 set is ${JSON.stringify(keyed("converted-slice-3"))}`);
  }
  if (JSON.stringify(keyed("converted-slice-2b-i")) !== JSON.stringify([...CONVERTED_SLICE_2B_I].sort())) {
    problems.push(`converted 2b-i set is ${JSON.stringify(keyed("converted-slice-2b-i"))}`);
  }
  if (JSON.stringify(keyed("converted-slice-2c-ii")) !== JSON.stringify([...CONVERTED_SLICE_2C_II].sort())) {
    problems.push(`converted 2c-ii set is ${JSON.stringify(keyed("converted-slice-2c-ii"))}`);
  }
  if (JSON.stringify(keyed("converted-slice-2b-ii")) !== JSON.stringify([...CONVERTED_SLICE_2B_II].sort())) {
    problems.push(`converted 2b-ii set is ${JSON.stringify(keyed("converted-slice-2b-ii"))}`);
  }
  if (JSON.stringify(keyed("converted-slice-2c-i")) !== JSON.stringify([...CONVERTED_SLICE_2C_I].sort())) {
    problems.push(`converted 2c-i set is ${JSON.stringify(keyed("converted-slice-2c-i"))}`);
  }
  return problems;
}

test("the converted and pending-2a-cli sets are exact, and a changed row fails", () => {
  expect(censusClassificationProblems(TABLE)).toEqual([]);
  const mutated = TABLE.map((row) => ({ ...row }));
  const endpoint = mutated.find((row) => row.file === "resources/AgentAdminMutation.ts");
  if (!endpoint) throw new Error("census fixture lost its endpoint row");
  endpoint.status = "pending-2a-cli";
  expect(censusClassificationProblems(mutated)).not.toEqual([]);
});

test("every detected Agent write site is listed exactly once, with its count", () => {
  const found = scan();
  const listed = new Map<string, Row>();
  for (const row of TABLE) {
    const key = `${row.file}\u0000${row.kind}`;
    expect(listed.has(key), `duplicate census row ${row.file} ${row.kind}`).toBe(false);
    listed.set(key, row);
    expect(row.status).toMatch(/^(pending-slice-[2-4]|pending-2a-cli|converted-slice-(2a|2b-i|2b-ii|2c-i|2c-ii|2c-iii|3|5))$/);
  }
  const unlisted = [...found.keys()].filter((key) => !listed.has(key));
  expect(unlisted, "unlisted Agent write sites").toEqual([]);
  for (const [key, row] of listed) {
    expect(found.get(key) ?? 0, `${row.file} ${row.kind} (${row.label})`).toBe(row.sites);
  }
  const total = TABLE.reduce((sum, row) => sum + row.sites, 0);
  expect([...found.values()].reduce((sum, n) => sum + n, 0)).toBe(total);
});

test("every declared-not-detected row names an existing file, once, with a pending or converted slice", () => {
  const keys = new Set<string>();
  for (const row of DECLARED) {
    const key = `${row.file}\u0000${row.kind}`;
    expect(keys.has(key), `duplicate declared row ${row.file} ${row.kind}`).toBe(false);
    keys.add(key);
    expect(row.status).toMatch(/^(pending-slice-[2-5]|converted-slice-3)$/);
    expect(row.sites).toBeGreaterThan(0);
    expect(readFileSync(row.file, "utf8").length, row.file).toBeGreaterThan(0);
  }
});

test("each detected kind matches its spelling in a fixture", () => {
  const fixtures: Array<[string, string, Kind]> = [
    ["resources/X.ts", "await (databases as any).flair.Agent.put({ id });", "raw"],
    ["resources/Agent.ts", "return super.post(target, data);", "super-post"],
    ["resources/Agent.ts", "return super.put(target, data);", "super-put"],
    ["resources/Agent.ts", "return super.patch(target, data);", "super-patch"],
    ["resources/Agent.ts", "return super.delete(target);", "super-delete"],
    ["resources/AgentKeyRegister.ts", "await table.update(agentId, { publicKey }, c);", "agent-table-update"],
    ["src/x.ts", 'await ops({ operation: "insert", table: "Agent", records: [{ id }] });', "ops-insert"],
    ["src/x.ts", 'await ops({ table: "Agent", records: [{ id }], operation: "upsert" });', "ops-upsert"],
    ["src/x.ts", 'await ops({\n  operation: "update",\n  database: "flair",\n  table: "Agent",\n  records: [{ id }],\n});', "ops-update"],
    ["src/x.ts", 'await ops({ operation: "delete", table: "Agent", ids: [id] });', "ops-delete"],
    ["src/x.ts", 'await ops({ operation: "sql", sql: "DELETE FROM flair.Agent WHERE id = 1" });', "sql-write"],
    ["resources/Federation.ts", "const writeMerge = async () => await writeBackCommittedRow(table, row);", "federation-receive"],
  ];
  for (const [file, src, kind] of fixtures) {
    expect([...scanSource(file, src)], `${kind}: ${src}`).toEqual([[kind, 1]]);
  }
});

test("an unrelated Soul update, with a nested Agent-named record, followed by an Agent read is not an Agent write", () => {
  const src = [
    'await ops({ operation: "update", table: "Soul", records: [{ id, value }] });',
    'await ops({\n  operation: "update",\n  table: "Soul",\n  records: [{ id, table: "Agent" }],\n});',
    'const rows = await ops({ operation: "search_by_id", table: "Agent", ids: [id], get_attributes: ["*"] });',
  ].join("\n");
  expect([...scanSource("src/x.ts", src)]).toEqual([]);
});

test("a block comment containing // leaves the following raw writer visible", () => {
  const src = `/* comment with // inside */
await databases.flair.Agent.put({ id: "writer" });
/* trailing comment */`;
  expect([...scanSource("resources/X.ts", src)]).toEqual([["raw", 1]]);
});

test("a line comment containing a glob leaves the following raw writer visible", () => {
  const src = `// dist/resources/*.js
await databases.flair.Agent.put({ id: "writer" }); /* trailing comment */`;
  expect([...scanSource("resources/X.ts", src)]).toEqual([["raw", 1]]);
});

/**
 * Three ways to a verb of the Agent RESOURCE: a `super` verb, the registered
 * resource through `.resources.get("Agent")`, or its module. A call through
 * `getMatch` or resources/in-process-api.ts is not seen. The resource's PATCH,
 * PUT and DELETE take the lock themselves; POST is to follow. Not the raw
 * table's verbs: they take no lock, and the table above counts them.
 */
const AGENT_RESOURCE_VERB_RE = /super\.(?:post|put|patch|delete)\s*\(|\.resources\.get\(\s*["'`]Agent["'`]\s*\)|["'`](?:\.{1,2}\/)+(?:resources\/)?Agent\.(?:js|ts)["'`]/;

/** The Agent resource call in a source that takes the Agent write lock, or null. */
function lockHolderVerb(file: string, source: string): string | null {
  const src = stripComments(source);
  if (!/(?:withAgentWriteLock|writeAgentVerb)\s*[(<]/.test(src)) return null;
  // Agent.ts is exempt: its PATCH, PUT and DELETE run their `super` verb inside
  // the helper's decision callback. Its POST, and a PATCH whose body is
  // not an object, call `super` without the lock.
  if (file === "resources/Agent.ts") return null;
  return src.match(AGENT_RESOURCE_VERB_RE)?.[0] ?? null;
}

test("a file that takes the Agent write lock calls no Agent resource verb, except Agent.ts through the helper", () => {
  const offenders: string[] = [];
  for (const file of [...walk("resources"), ...walk("src")].sort()) {
    const hit = lockHolderVerb(file, readFileSync(file, "utf8"));
    if (hit) offenders.push(`${file}: ${hit}`);
  }
  expect(offenders, "a lock holder calling an Agent resource verb would wait on its own key").toEqual([]);
});

test("the lock-holder rule fires on each of these three ways to an Agent resource verb, and not on a raw table write or without the lock", () => {
  const holders = ["await withAgentWriteLock(store, id, run, options);", "await writeAgentVerb<unknown>(options, decide);"];
  const verbs = [
    "return super.patch(content, query);",
    'await server.resources.get("Agent").Resource.patch(id, data, context);',
    'import { Agent } from "./Agent.js";',
    'const { Agent } = await import("../resources/Agent.js");',
  ];
  for (const holder of holders) {
    for (const verb of verbs) expect(lockHolderVerb("resources/X.ts", `${verb}\n${holder}`), `${verb} ${holder}`).not.toBeNull();
    expect(lockHolderVerb("resources/X.ts", `await databases.flair.Agent.patch(id, data);\n${holder}`)).toBeNull();
    expect(lockHolderVerb("resources/X.ts", `// ${verbs[1]}\n${holder}`)).toBeNull();
    expect(lockHolderVerb("resources/Agent.ts", `${verbs[0]}\n${holder}`)).toBeNull();
  }
  for (const verb of verbs) expect(lockHolderVerb("resources/X.ts", verb)).toBeNull();
});
