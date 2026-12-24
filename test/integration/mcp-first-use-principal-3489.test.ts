/**
 * mcp-first-use-principal-3489.test.ts — flair#3489 slice 2c-iii, real Harper:
 * a login's first MCP tool call writes its Agent row and its IdP Credential row
 * together, and parallel first calls share one principal.
 *
 * A test-only module is added to a private copy of the built component. It
 * mounts the SHIPPED `mcpHandler` as an HTTP listener of its own,
 * `server.http(…, {urlPath, runFirst: true})`. Like the `/mcp` listener of
 * resources/mcp-oauth.ts, which is placed with `after` instead of `runFirst`, it
 * runs outside any Resource, where no request transaction is open. The module
 * also exports one Resource for reading rows and their stored versions, writing
 * and deleting a credential (at a given version when the case needs one),
 * running a transaction that writes one and waits before it commits, and
 * calling the handler inside that Resource's own request transaction (L7).
 *
 * Two Harper versions run via `FLAIR_TEST_HARPER_BIN_DIR` +
 * `FLAIR_TEST_EXPECT_HARPER_VERSION` (the `agent-write-serialization` lane).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { linkComponentDependencies } from "../helpers/component-harper-links";

const MODULE_REL = join("dist", "resources", "zz-test-mcp-first-use-3489.js");
const PROTECTED_PORTS = new Set([9925, 9926, 19925, 19926]);
const SCOPE = "memory:read memory:write principal:read";

const MODULE_SRC = `import { Resource, databases, server, transaction } from "harper";
import { mcpHandler } from "./mcp-handler.js";
import { txnPausePoint } from "./txn-pause-point.js";
import { agentWriteOutcomeUnknown, markAgentWriteOutcomeUnknown } from "./agent-write-lock.js";

server.http(async (request) => {
  let outer;
  try {
    let text;
    if (typeof request.text === "function") text = await request.text();
    else {
      const chunks = [];
      for await (const chunk of request.body) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      text = Buffer.concat(chunks).toString("utf8");
    }
    outer = JSON.parse(text);
  } catch {
    return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "bad_body" }) };
  }
  const res = await mcpHandler({
    method: "POST",
    mcp: outer.mcp ?? {},
    body: JSON.stringify(outer.body ?? {}),
  });
  return { status: res.status, headers: { ...(res.headers ?? {}), "content-type": "application/json" }, body: res.body };
}, { urlPath: "/zz-mcp-3489", runFirst: true });

export class McpFirstUse3489 extends Resource {
  async post(data) {
    const Agent = databases.flair.Agent;
    const Credential = databases.flair.Credential;
    if (data.op === "agent") return { row: (await Agent.get(String(data.id), {})) ?? null };
    if (data.op === "credential") return { row: (await Credential.get(String(data.id), {})) ?? null };
    if (data.op === "credentials") {
      const rows = [];
      for await (const row of Credential.search({ conditions: [] }, {})) {
        if (row?.kind === "idp" && row?.idpSubject === String(data.subject)) rows.push(row);
      }
      return { rows };
    }
    // What is stored under an id: a deleted row leaves an entry with its version.
    if (data.op === "entry") {
      const entry = await databases.flair[data.table].primaryStore.getEntry(String(data.id), { uncachedRead: true });
      return { entry: entry == null ? null : { version: entry.version, row: entry.value != null } };
    }
    if (data.op === "putCredential") { await Credential.put(data.record, data.at ? { timestamp: data.at } : {}); return { written: true }; }
    if (data.op === "putAgent") { await Agent.put(data.record, {}); return { written: true }; }
    if (data.op === "deleteCredential") { await Credential.delete(String(data.id), data.at ? { timestamp: data.at } : {}); return { deleted: true }; }
    if (data.op === "fence") {
      if (data.mark) markAgentWriteOutcomeUnknown(String(data.id));
      return { fenced: agentWriteOutcomeUnknown(String(data.id)) };
    }
    if (data.op === "writeCredential") {
      // A writer that starts BEFORE the first-use call: it stages the row in its
      // own transaction and is released before that call commits.
      const ctx = {};
      await transaction(ctx, async () => {
        await Credential.create(data.record, ctx);
        const held = txnPausePoint("zz-earlier-credential-commit");
        if (held) await held;
      });
      return { written: true };
    }
    if (data.op === "insideRequestTransaction") {
      // The first read opens the request transaction's view, before the write.
      const before = (await Agent.get(String(data.id)))?.status ?? null;
      if (data.fields) {
        const ctx = {};
        await transaction(ctx, async () => { await Agent.patch({ id: String(data.id), ...data.fields }, ctx); });
      }
      const older = (await Agent.get(String(data.id)))?.status ?? null;
      const res = await mcpHandler({ method: "POST", mcp: data.mcp, body: JSON.stringify(data.body) });
      return { before, older, answer: JSON.parse(res.body) };
    }
    if (data.op === "patch") {
      const ctx = {};
      await transaction(ctx, async () => { await Agent.patch({ id: String(data.id), ...data.fields }, ctx); });
      return { patched: true };
    }
    return { error: "unknown_op" };
  }
}
`;

function buildApp(): string {
  const dir = mkdtempSync(join(tmpdir(), "flair-3489-2c-first-use-"));
  for (const name of ["dist", "schemas", "config.yaml", "package.json"]) {
    if (existsSync(resolve(name))) cpSync(resolve(name), join(dir, name), { recursive: true });
  }
  if (!existsSync(join(dir, "dist", "resources", "agent-create.js"))) {
    throw new Error("mcp-first-use-principal-3489: dist/ is not built — run `bun run build` first");
  }
  writeFileSync(join(dir, MODULE_REL), MODULE_SRC);
  linkComponentDependencies(dir);
  return dir;
}

let harper: HarperInstance | undefined;
let appDir: string;
let pauseDir: string;

function main(): HarperInstance {
  if (!harper) throw new Error("the instance is not running");
  return harper;
}

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(url.port);
    if (url.hostname !== "127.0.0.1" || !(port > 0) || PROTECTED_PORTS.has(port)) throw new Error(`refusing ${url.href}`);
  }
  if (h.external || !h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing: not this file's own Harper");
}

function adminAuth(): string {
  return `Basic ${Buffer.from(`${main().admin.username}:${main().admin.password}`).toString("base64")}`;
}

/** One JSON-RPC tool call through the mounted handler, as `sub`. */
async function rpc(sub: string, rpcBody: Record<string, unknown>, scope = SCOPE): Promise<any> {
  const res = await fetch(`${main().httpURL}/zz-mcp-3489`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "POST", mcp: { sub, scope }, body: rpcBody }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `transport ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** One call of the test-only resource. */
async function op(op: string, body: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${main().httpURL}/McpFirstUse3489`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify({ op, ...body }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `op ${op} ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** One administrator command against the real resource. */
async function adminMutation(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${main().httpURL}/AgentAdminMutation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function arm(point: string): void {
  writeFileSync(join(pauseDir, `arm.${point}`), "");
}
function release(point: string): void {
  writeFileSync(join(pauseDir, `go.${point}`), "");
}
/** The paused marker's text (its snapshot), or null at the deadline. Read only, no stat. */
async function waitPaused(point: string, ms = 15_000): Promise<string | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(join(pauseDir, `paused.${point}`), "utf8");
      if (text) return text;
    } catch {
      // not paused yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

/** Every pause point a case arms. */
const PAUSE_POINTS = ["mcp-principal-scanned", "zz-earlier-credential-commit", "agent-create-before-commit", "agent-create-settled"];

/** Delete one pause point's markers between cases. */
function clearPause(point: string): void {
  for (const prefix of ["arm", "paused", "released", "go", "claimed", "fail"]) {
    rmSync(join(pauseDir, `${prefix}.${point}`), { force: true });
  }
}

/** Poll the server's own output for one line; the answer alone does not say why a create stopped. */
async function expectServerLog(line: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !main().getLog!().includes(line)) await new Promise((r) => setTimeout(r, 20));
  expect(main().getLog!()).toContain(line);
}
const stoppedAtCommit = (id: string) => `[flair] mcp first use: no principal was created (a row was stored or deleted under '${id}' before the commit)`;

const credId = (subject: string) => `cred_mcp_${createHash("sha256").update(subject).digest("hex")}`;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  appDir = buildApp();
  pauseDir = mkdtempSync(join(tmpdir(), "flair-3489-2c-pause-"));
  harper = await startHarper({
    cwd: appDir,
    serverEnv: {
      FLAIR_MCP_JIT_PROVISION: "1",
      FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
      FLAIR_TEST_PAUSE_DIR: pauseDir,
      FLAIR_TEST_PAUSE_LIMIT_MS: "12000",
    },
  });
  assertOwnInstance(harper);
}, HARPER_START_BUDGET_MS + 180_000);

afterAll(async () => {
  const failures: unknown[] = [];
  if (harper) {
    try { await stopHarper(harper); } catch (err) { failures.push(err); }
  }
  for (const dir of [appDir, pauseDir]) {
    if (!dir) continue;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); } catch { /* reported below */ }
  }
  if (failures.length > 0) throw failures[0];
}, HARPER_STOP_BUDGET_MS * 2);

// Runs after a failed case too: a call it left held goes on first, and its
// markers do not reach the next case.
afterEach(async () => {
  for (const point of PAUSE_POINTS) {
    if (existsSync(join(pauseDir, `paused.${point}`)) && !existsSync(join(pauseDir, `go.${point}`))) {
      release(point);
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && statSync(join(pauseDir, `released.${point}`), { throwIfNoEntry: false })?.size === 0) {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    clearPause(point);
  }
});

describe("first-use principals on a real Harper", () => {
  test("L1 two concurrent first calls create one principal", async () => {
    const sub = unique("l1-sub");
    arm("mcp-principal-scanned");
    const first = rpc(sub, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    const snapshot = await waitPaused("mcp-principal-scanned");
    expect(snapshot, "the first call reached its scan pause").not.toBeNull();
    const second = rpc(sub, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    let settled = false;
    second.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect(settled, "the second call had no answer while the first was held").toBe(false);
    release("mcp-principal-scanned");
    const [a, b] = await Promise.all([first, second]);
    expect(a.error).toBeUndefined();
    expect(b.error).toBeUndefined();
    const firstId = a.result.structuredContent.agentId;
    expect(typeof firstId).toBe("string");
    expect(b.result.structuredContent.agentId).toBe(firstId);
    const agent = (await op("agent", { id: firstId })).row;
    const credentials = (await op("credentials", { subject: sub })).rows;
    expect(agent.id).toBe(firstId);
    expect(agent.publicKey).toBe(`mcp-oauth:${sub}`);
    expect(agent.defaultTrustTier).toBe("unverified");
    expect(agent.admin).toBe(false);
    expect(credentials).toHaveLength(1);
    expect(credentials[0].id).toBe(credId(sub));
    expect(credentials[0].principalId).toBe(firstId);
    expect(credentials[0].idpSubject).toBe(sub);
  }, 60_000);

  test("L2 a Credential stored under the derived id before the commit stops the create", async () => {
    const sub = unique("l2-late");
    const id = credId(sub);
    const principalId = `agt_l2_${Date.now().toString(36)}`;
    await op("putAgent", { record: { id: principalId, name: principalId, kind: "agent", type: "agent", status: "active", publicKey: `mcp-oauth:${sub}`, defaultTrustTier: "unverified", admin: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
    const stored = { id, principalId, kind: "idp", idpSubject: sub, status: "active", idpProvider: "mcp-oauth", label: "stored before the commit", createdAt: new Date().toISOString() };

    arm("agent-create-before-commit");
    const call = rpc(sub, { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    const snapshot = await waitPaused("agent-create-before-commit");
    expect(snapshot, "the call staged its rows").not.toBeNull();
    const staged = JSON.parse(snapshot as string);
    expect(staged.id).not.toBe(principalId);
    await op("putCredential", { record: stored });
    release("agent-create-before-commit");
    const refused = await call;
    expect(refused.error.code).toBe(-32000);
    expect(refused.error.data).toEqual({ retryable: true });
    await expectServerLog(stoppedAtCommit(id));
    expect((await op("agent", { id: staged.id })).row).toBeNull();
    const unchanged = (await op("credential", { id })).row;
    expect(unchanged.principalId).toBe(principalId);
    expect(unchanged.label).toBe("stored before the commit");

    const next = await rpc(sub, { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    expect(next.error).toBeUndefined();
    expect(next.result.structuredContent.agentId).toBe(principalId);
  }, 60_000);

  test("L2 a writer that started before the call and commits first stops the create", async () => {
    const sub = unique("l2-early");
    const id = credId(sub);
    const principalId = `agt_l2e_${Date.now().toString(36)}`;
    await op("putAgent", { record: { id: principalId, name: principalId, kind: "agent", type: "agent", status: "active", publicKey: `mcp-oauth:${sub}`, defaultTrustTier: "unverified", admin: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
    const stored = { id, principalId, kind: "idp", idpSubject: sub, status: "active", idpProvider: "mcp-oauth", label: "earlier writer", createdAt: new Date().toISOString() };

    arm("zz-earlier-credential-commit");
    const earlier = op("writeCredential", { record: stored });
    expect(await waitPaused("zz-earlier-credential-commit"), "the earlier writer staged its row").not.toBeNull();
    arm("agent-create-before-commit");
    const call = rpc(sub, { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    const snapshot = await waitPaused("agent-create-before-commit");
    expect(snapshot, "the call staged its rows").not.toBeNull();
    release("zz-earlier-credential-commit");
    await earlier;
    release("agent-create-before-commit");
    const refused = await call;
    expect(refused.error.code).toBe(-32000);
    expect(refused.error.data).toEqual({ retryable: true });
    await expectServerLog(stoppedAtCommit(id));
    const staged = JSON.parse(snapshot as string);
    expect((await op("agent", { id: staged.id })).row).toBeNull();
    expect((await op("credential", { id })).row.label).toBe("earlier writer");

    const next = await rpc(sub, { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    expect(next.error).toBeUndefined();
    expect(next.result.structuredContent.agentId).toBe(principalId);
  }, 60_000);

  test("L2 a Credential stored and deleted again before the commit stops the create", async () => {
    const sub = unique("l2-gone");
    const id = credId(sub);
    arm("agent-create-before-commit");
    const call = rpc(sub, { jsonrpc: "2.0", id: 25, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    const snapshot = await waitPaused("agent-create-before-commit");
    expect(snapshot, "the call staged its rows").not.toBeNull();
    const staged = JSON.parse(snapshot as string);
    await op("putCredential", { record: { id, principalId: "agt_l2_gone", kind: "idp", idpSubject: sub, status: "active", idpProvider: "mcp-oauth", createdAt: new Date().toISOString() } });
    // Harper may give this create a version as late as its commit, which the hold
    // limit keeps within 1500 ms: a deletion two seconds ahead is newer either way.
    const deletedAt = Date.now() + 2_000;
    await op("deleteCredential", { id, at: deletedAt });
    expect((await op("entry", { table: "Credential", id })).entry).toEqual({ version: deletedAt, row: false });
    release("agent-create-before-commit");
    const refused = await call;
    expect(refused.error.code).toBe(-32000);
    expect(refused.error.data).toEqual({ retryable: true });
    await expectServerLog(stoppedAtCommit(id));
    expect((await op("agent", { id: staged.id })).row).toBeNull();
    expect((await op("credential", { id })).row).toBeNull();
    expect((await op("fence", { id: staged.id })).fenced).toBe(false);

    // Past that deletion's version the same login's next call creates the pair.
    await new Promise((r) => setTimeout(r, Math.max(0, deletedAt - Date.now()) + 100));
    const next = await rpc(sub, { jsonrpc: "2.0", id: 26, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    expect(next.error).toBeUndefined();
    expect((await op("credential", { id })).row.principalId).toBe(next.result.structuredContent.agentId);
  }, 60_000);

  test("L2 a deletion older than the create does not stop it, and both rows are stored", async () => {
    const sub = unique("l2-older");
    const id = credId(sub);
    // Both versions are older than the call's transaction; both commit while it is held.
    const deletedAt = Date.now() - 1_000;
    arm("agent-create-before-commit");
    const call = rpc(sub, { jsonrpc: "2.0", id: 27, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    const snapshot = await waitPaused("agent-create-before-commit");
    expect(snapshot, "the call staged its rows").not.toBeNull();
    const staged = JSON.parse(snapshot as string);
    await op("putCredential", { at: deletedAt - 1_000, record: { id, principalId: "agt_l2_older", kind: "idp", idpSubject: sub, status: "active", idpProvider: "mcp-oauth", createdAt: new Date().toISOString() } });
    await op("deleteCredential", { id, at: deletedAt });
    expect((await op("entry", { table: "Credential", id })).entry).toEqual({ version: deletedAt, row: false });
    release("agent-create-before-commit");
    const created = await call;
    expect(created.error).toBeUndefined();
    expect(created.result.structuredContent.agentId).toBe(staged.id);
    expect((await op("agent", { id: staged.id })).row.publicKey).toBe(`mcp-oauth:${sub}`);
    expect((await op("credential", { id })).row.principalId).toBe(staged.id);
    expect((await op("entry", { table: "Agent", id: staged.id })).entry.version).toBeGreaterThan(deletedAt);
    expect((await op("fence", { id: staged.id })).fenced).toBe(false);
  }, 60_000);

  test("L3 an Agent stored under the new id before the commit stops the create", async () => {
    const sub = unique("l3-sub");
    arm("agent-create-before-commit");
    const call = rpc(sub, { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    const snapshot = await waitPaused("agent-create-before-commit");
    expect(snapshot, "the call staged its rows").not.toBeNull();
    const staged = JSON.parse(snapshot as string);
    const now = new Date().toISOString();
    const appeared = { id: staged.id, name: staged.id, kind: "agent", type: "agent", status: "active", publicKey: "mcp-oauth:appeared", defaultTrustTier: "unverified", admin: false, createdAt: now, updatedAt: now };
    await op("putAgent", { record: appeared });
    release("agent-create-before-commit");
    const refused = await call;
    expect(refused.error.code).toBe(-32000);
    expect(refused.error.data).toEqual({ retryable: true });
    await expectServerLog(stoppedAtCommit(staged.id));
    expect((await op("agent", { id: staged.id })).row.publicKey).toBe("mcp-oauth:appeared");
    expect((await op("credentials", { subject: sub })).rows).toHaveLength(0);
  }, 60_000);

  test("L4 after its Credential row is deleted, the next call creates a new principal", async () => {
    const sub = unique("l4-sub");
    const first = await rpc(sub, { jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    expect(first.error).toBeUndefined();
    const firstId = first.result.structuredContent.agentId;
    const id = credId(sub);
    expect((await op("credential", { id })).row.principalId).toBe(firstId);
    await op("deleteCredential", { id });
    expect((await op("credential", { id })).row).toBeNull();
    const next = await rpc(sub, { jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    expect(next.error).toBeUndefined();
    const secondId = next.result.structuredContent.agentId;
    expect(secondId).not.toBe(firstId);
    const stored = (await op("credential", { id })).row;
    expect(stored.id).toBe(id);
    expect(stored.principalId).toBe(secondId);
  }, 60_000);

  test("L5 an unconfirmed create is refused, and the next call works as that principal", async () => {
    const sub = unique("l5-sub");
    arm("agent-create-settled");
    const call = rpc(sub, { jsonrpc: "2.0", id: 51, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    const snapshot = await waitPaused("agent-create-settled");
    expect(snapshot, "the call reached its settled pause").not.toBeNull();
    const { id } = JSON.parse(snapshot as string);
    await op("patch", { id, fields: { defaultTrustTier: "endorsed" } });
    release("agent-create-settled");
    const refused = await call;
    expect(refused.error.code).toBe(-32000);
    expect(refused.error.data).toEqual({ retryable: true });
    expect((await op("fence", { id })).fenced).toBe(true);

    const next = await rpc(sub, { jsonrpc: "2.0", id: 52, method: "tools/call", params: { name: "bootstrap", arguments: {} } });
    expect(next.error).toBeUndefined();
    expect(next.result.structuredContent.agentId).toBe(id);

    const blocked = await adminMutation({ op: "promote", id, defaultTrustTier: "corroborated" });
    expect(blocked.status).toBe(503);
    expect(blocked.body.error).toBe("write_outcome_unknown");
    const recheck = await adminMutation({ op: "recheck", id });
    expect(recheck.status).toBe(200);
    const promoted = await adminMutation({ op: "promote", id, defaultTrustTier: "corroborated" });
    expect(promoted.status).toBe(200);
    expect((await op("agent", { id })).row.defaultTrustTier).toBe("corroborated");
  }, 60_000);

  test("L6 the first call of a new principal can read the team directory", async () => {
    const sub = unique("l6-sub");
    const body = await rpc(sub, { jsonrpc: "2.0", id: 61, method: "tools/call", params: { name: "team_directory", arguments: {} } });
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(false);
    expect(Array.isArray(body.result.structuredContent.entries)).toBe(true);
  }, 60_000);

  test("L7 inside an open request transaction the principal is read as it is stored now", async () => {
    const sub = unique("l7");
    const body = { jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "bootstrap", arguments: {} } };
    const mcp = { sub, scope: SCOPE };
    const first = await op("insideRequestTransaction", { id: "agt_l7_absent", mcp, body });
    expect(first.answer.error).toBeUndefined();
    const id = first.answer.result.structuredContent.agentId;
    expect(id).toStartWith("agt_mcp_l7_");

    const second = await op("insideRequestTransaction", { id, fields: { status: "deactivated" }, mcp, body });
    expect([second.before, second.older], "that transaction still reads the older row").toEqual(["active", "active"]);
    expect(second.answer.error.code).toBe(-32001);
    expect(second.answer.error.message).toContain(`principal '${id}' is deactivated`);
  }, 60_000);
});
