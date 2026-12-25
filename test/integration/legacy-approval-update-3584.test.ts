// legacy-approval-update-3584.test.ts — flair#3584, against a REAL Harper: a
// memory whose stored approval no read shows can be updated and archived with
// Flair's own tools.
//
// A read shows an approval without a content hash, or with the hash of another
// text, as four nulls. Our tools send such a read back whole. Each way in is
// driven here with rows stored in that shape, and the stored row is read back
// through the operations API. The refusals that stay are driven the same way,
// those of another agent and of a caller without credentials included.
//
// Build prerequisite: dist/resources/*.js (`bun run build`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { FlairClient } from "../../packages/flair-client/src/client.js";
import { getModelId } from "../../resources/embeddings-provider.ts";
import { provisionIdpIdentityMapping } from "../../src/lib/mcp-enable.ts";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const REPO_ROOT = process.cwd();
const FIXTURE = join(REPO_ROOT, "test", "fixtures", "inproc-app");
const PROTECTED_PORTS = new Set(["9925", "9926", "19925", "19926"]);
const FIELDS = ["promotionStatus", "promotedAt", "promotedBy", "promotionContentHash"] as const;
const FOUR_NULLS = { promotionStatus: null, promotedAt: null, promotedBy: null, promotionContentHash: null };
const SEEDED_AT = "2026-09-01T00:00:00.000Z";
const VERDICT = { promotionStatus: "approved", promotedAt: "2026-09-02T00:00:00.000Z", promotedBy: "reviewer" };
const sfx = Date.now().toString(36);

const mkAgent = (name: string) => ({ id: `${name}-${sfx}`, keys: nacl.sign.keyPair() });
type TestAgent = ReturnType<typeof mkAgent>;
const owner = mkAgent("legacy-approval-owner");
const other = mkAgent("legacy-approval-other");
const SUB = `legacy-approval-sub-${sfx}`;
/** An agent's signature, the administrator's Basic credentials, or no credentials. */
type Caller = TestAgent | "admin" | null;

let harper: HarperInstance;
let appDir = "";
let keyDir = "";
let client: FlairClient;

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

interface Answer { status: number; body: any }

/** The server states that this 503 wrote nothing: the embedding model may still be loading. */
async function untilProviderAnswers<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let outcome: { value: T } | { error: unknown };
    try { outcome = { value: await call() }; } catch (error) { outcome = { error }; }
    const text = "error" in outcome ? String(outcome.error) : JSON.stringify(outcome.value) ?? "";
    if (attempt === 6 || !text.includes("memory_provider_timeout")) {
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    }
    await Bun.sleep(1_000);
  }
}

async function send(caller: Caller, method: string, path: string, body?: unknown): Promise<Answer> {
  return untilProviderAnswers(async () => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (caller === "admin") headers.Authorization = adminAuth();
    else if (caller) {
      const ts = String(Date.now());
      const nonce = randomUUID();
      const signature = nacl.sign.detached(new TextEncoder().encode(`${caller.id}:${ts}:${nonce}:${method}:${path}`), caller.keys.secretKey);
      headers.Authorization = `TPS-Ed25519 ${caller.id}:${ts}:${nonce}:${Buffer.from(signature).toString("base64")}`;
    }
    const res = await fetch(`${harper.httpURL}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  });
}

async function op(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${String(body.operation)}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

/** One tools/call through the shipped mcpHandler as the owner. */
async function mcpTool(name: string, args: Record<string, unknown>): Promise<any> {
  return untilProviderAnswers(async () => {
    const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() },
      body: JSON.stringify({
        op: "mcpRpc", sub: SUB, scope: "memory:write",
        rpc: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const out = JSON.parse(await res.text());
    expect(out.value?.rpc?.result, JSON.stringify(out).slice(0, 300)).toBeDefined();
    return out.value.rpc.result;
  });
}

type Approval = "no hash" | "hash of another text" | "matching hash" | "never approved";
const UNSHOWN = ["no hash", "hash of another text"] as const;
const hashOf = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
let seq = 0;

/** Store a memory of the owner as an older version left it, past every resource. */
async function seed(approval: Approval, extra: Record<string, unknown> = {}): Promise<{ id: string; content: string; approval: Record<string, unknown> }> {
  const id = `legacy-approval-${sfx}-${++seq}`;
  const content = `the reviewed text of ${id}`;
  const fields: Record<Approval, Record<string, unknown>> = {
    "no hash": VERDICT,
    "hash of another text": { ...VERDICT, promotionContentHash: hashOf("the text it had before") },
    "matching hash": { ...VERDICT, promotionContentHash: hashOf(content) },
    "never approved": {},
  };
  await op({
    operation: "insert", database: "flair", table: "Memory",
    records: [{
      id, agentId: owner.id, content, durability: "persistent", visibility: "shared", archived: false, createdAt: SEEDED_AT,
      instanceToken: randomUUID(), embedding: Array(768).fill(0.01), embeddingModel: getModelId(), ...fields[approval], ...extra,
    }],
  });
  return { id, content, approval: await storedApproval(id) };
}

const stored = async (id: string): Promise<any> =>
  (await op({ operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"] }))[0];

/** The four fields as stored; an attribute the row does not have is left out. */
async function storedApproval(id: string): Promise<Record<string, unknown>> {
  const row = await stored(id);
  return Object.fromEntries(FIELDS.filter((field) => row[field] !== undefined).map((field) => [field, row[field]]));
}

/** The whole row as the caller reads it. */
async function readRow(caller: Caller, id: string): Promise<any> {
  const { status, body } = await send(caller, "GET", `/Memory/${id}`);
  expect(status).toBe(200);
  return body;
}

const without = (row: any, ...fields: string[]) => Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key)));
const refusal = (field: string) => ({ error: `forbidden: ${field} is set by the promotion workflow` });

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  appDir = await mkdtemp(join(tmpdir(), "flair-inproc-3584-"));
  await cp(FIXTURE, appDir, { recursive: true });
  await mkdir(join(appDir, "node_modules", "@tpsdev-ai"), { recursive: true });
  await symlink(REPO_ROOT, join(appDir, "node_modules", "@tpsdev-ai", "flair"), "dir");
  harper = await startHarper({ cwd: appDir, harperBinDir: REPO_ROOT });
  for (const url of [new URL(harper.httpURL), new URL(harper.opsURL)]) {
    if (url.hostname !== "127.0.0.1" || PROTECTED_PORTS.has(url.port)) throw new Error(`refusing ${url.href}: not this file's own Harper`);
  }
  await op({
    operation: "insert", database: "flair", table: "Agent",
    records: [owner, other].map((a) => ({
      id: a.id, name: a.id, kind: "agent", role: "agent", status: "active", publicKey: Buffer.from(a.keys.publicKey).toString("base64"), createdAt: SEEDED_AT,
    })),
  });
  keyDir = await mkdtemp(join(tmpdir(), "flair-3584-keys-"));
  const keyPath = join(keyDir, `${owner.id}.key`);
  writeFileSync(keyPath, Buffer.from(owner.keys.secretKey.slice(0, 32)));
  chmodSync(keyPath, 0o600);
  client = new FlairClient({ agentId: owner.id, url: harper.httpURL, keyPath });
  await provisionIdpIdentityMapping({
    opsPortOrUrl: Number(new URL(harper.opsURL).port), adminUser: harper.admin.username, adminPass: harper.admin.password,
    principal: owner.id, principalKind: "agent", idpProvider: "github", idpSubject: SUB,
  });
}, HARPER_START_BUDGET_MS + 60_000);

afterAll(async () => {
  const dataDir = harper?.installDir;
  if (harper) await stopHarper(harper);
  for (const dir of [dataDir, appDir, keyDir]) if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}, HARPER_STOP_BUDGET_MS);

describe.each([...UNSHOWN])("a stored approval with %s", (approval) => {
  test("a read shows four nulls, and the row is stored as approved", async () => {
    const row = await seed(approval);
    expect(row.approval.promotionStatus).toBe("approved");
    expect(await readRow(owner, row.id)).toMatchObject(FOUR_NULLS);
  }, 30_000);

  test("PUT and PATCH: the read sent back updates the row and keeps the stored approval", async () => {
    const put = await seed(approval);
    expect(await send(owner, "PUT", `/Memory/${put.id}`, { ...(await readRow(owner, put.id)), summary: "by PUT" })).toMatchObject({ status: 200 });
    const patch = await seed(approval);
    expect(await send(owner, "PATCH", `/Memory/${patch.id}`, { ...FOUR_NULLS, summary: "by PATCH" })).toMatchObject({ status: 204 });
    for (const [row, summary] of [[put, "by PUT"], [patch, "by PATCH"]] as const) {
      expect((await stored(row.id)).summary).toBe(summary);
      expect(await storedApproval(row.id)).toEqual(row.approval);
      expect(await readRow(owner, row.id)).toMatchObject(FOUR_NULLS);
    }
  }, 60_000);

  test("PUT and PATCH: a new text drops the approval", async () => {
    const put = await seed(approval);
    const body = without(await readRow(owner, put.id), "embedding", "embeddingModel");
    expect(await send(owner, "PUT", `/Memory/${put.id}`, { ...body, content: "a new text" })).toMatchObject({ status: 200 });
    const patch = await seed(approval);
    expect(await send(owner, "PATCH", `/Memory/${patch.id}`, { ...FOUR_NULLS, content: "a new text" })).toMatchObject({ status: 204 });
    for (const row of [put, patch]) {
      expect((await stored(row.id)).content).toBe("a new text");
      expect(await storedApproval(row.id)).toEqual(FOUR_NULLS);
    }
  }, 120_000);

  test("POST /MemoryArchive archives and restores the row and keeps the stored approval", async () => {
    const row = await seed(approval);
    for (const [action, archived] of [["basement", true], ["restore", false]] as const) {
      expect(await send(owner, "POST", "/MemoryArchive", { id: row.id, action })).toMatchObject({ status: 200 });
      expect((await stored(row.id)).archived).toBe(archived);
      expect(await storedApproval(row.id)).toEqual(row.approval);
    }
  }, 60_000);

  test("memory_basement and memory_restore keep the stored approval; memory_update with a new text drops it", async () => {
    const row = await seed(approval);
    for (const [tool, archived] of [["memory_basement", true], ["memory_restore", false]] as const) {
      expect(await mcpTool(tool, { id: row.id })).toMatchObject({ isError: false });
      expect((await stored(row.id)).archived).toBe(archived);
      expect(await storedApproval(row.id)).toEqual(row.approval);
    }
    expect(await mcpTool("memory_update", { id: row.id, content: "a new text" })).toMatchObject({ isError: false });
    expect((await stored(row.id)).content).toBe("a new text");
    expect(await storedApproval(row.id)).toEqual(FOUR_NULLS);
  }, 120_000);

  test("flair-client: update keeps the approval with the same text and drops it with a new one; archive and restore keep it", async () => {
    const row = await seed(approval);
    for (const [action, archived] of [["basement", true], ["restore", false]] as const) {
      expect(await client.request<any>("POST", "/MemoryArchive", { id: row.id, action })).toMatchObject({ id: row.id });
      expect((await stored(row.id)).archived).toBe(archived);
      expect(await storedApproval(row.id)).toEqual(row.approval);
    }
    await untilProviderAnswers(() => client.memory.update(row.id, row.content, { metadata: { note: "same text" } }));
    expect((await stored(row.id)).metadata).toContain("same text");
    expect(await storedApproval(row.id)).toEqual(row.approval);
    await untilProviderAnswers(() => client.memory.update(row.id, "a new text"));
    expect((await stored(row.id)).content).toBe("a new text");
    expect(await storedApproval(row.id)).toEqual(FOUR_NULLS);
  }, 120_000);

  test("an administrator's PUT of the row as read, the request flair restore sends, keeps the stored approval", async () => {
    const row = await seed(approval);
    expect(await send("admin", "PUT", `/Memory/${row.id}`, await readRow("admin", row.id))).toMatchObject({ status: 200 });
    expect(await storedApproval(row.id)).toEqual(row.approval);
  }, 60_000);

  test("POST /Memory/<id> of the row as read is refused because the row exists, and POST /FeedMemories with a new text replaces the row", async () => {
    const row = await seed(approval);
    expect(await send(owner, "POST", `/Memory/${row.id}`, await readRow(owner, row.id))).toMatchObject({ status: 409, body: { title: "Record already exists" } });
    expect(await storedApproval(row.id)).toEqual(row.approval);
    const body = without(await readRow(owner, row.id), "embedding", "embeddingModel", "embeddedContentHash");
    expect(await send(owner, "POST", "/FeedMemories", { ...body, content: `a new text for ${row.id}` })).toMatchObject({ status: 200 });
    expect((await stored(row.id)).content).toBe(`a new text for ${row.id}`);
    expect(await storedApproval(row.id)).toEqual({});
  }, 60_000);

  test("a skill: archive and PATCH are refused, PUT and memory_update write a new version without an approval, and the old version keeps its fields", async () => {
    const skill = { tags: ["skill"], trigger: "when an old skill changes", metadata: JSON.stringify({ name: "old-skill", description: "approved before" }) };
    const kept = await seed(approval, skill);
    const requiresDelete = { error: "skill_state_requires_delete" };
    expect(await send(owner, "POST", "/MemoryArchive", { id: kept.id, action: "basement" })).toEqual({ status: 400, body: requiresDelete });
    const basement = await mcpTool("memory_basement", { id: kept.id });
    expect(basement.isError).toBeTrue();
    expect(JSON.parse(basement.content[0].text)).toMatchObject(requiresDelete);
    expect(await send(owner, "PATCH", `/Memory/${kept.id}`, { ...FOUR_NULLS, summary: "refused" })).toMatchObject({ status: 400, body: { error: "skill_write_path" } });
    expect(await stored(kept.id)).toMatchObject({ archived: false, content: kept.content, ...kept.approval });

    const put = async (id: string, content: string): Promise<string> => {
      const body = without(await readRow(owner, id), "embedding", "embeddingModel");
      const answer = await send(owner, "PUT", `/Memory/${id}`, { ...body, summary: "a new version", content });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return answer.body.id;
    };
    const update = async (id: string, content: string): Promise<string> => {
      const result = await mcpTool("memory_update", { id, content });
      expect(result.isError, result.content[0].text).toBeFalse();
      return JSON.parse(result.content[0].text).id;
    };
    for (const [write, sameText] of [[put, true], [put, false], [update, false]] as const) {
      const row = await seed(approval, skill);
      const content = sameText ? row.content : "a new text";
      const id = await write(row.id, content);
      expect(id).not.toBe(row.id);
      expect(await stored(id)).toMatchObject({ content, supersedes: row.id });
      expect(await storedApproval(id)).toEqual({});
      const old = await stored(row.id);
      expect(old.content).toBe(row.content);
      expect(old.validTo).toBeTruthy();
      expect(await storedApproval(row.id)).toEqual(row.approval);
    }
  }, 120_000);

  test("PUT and PATCH refuse one field that differs from the read, and a part of the four fields", async () => {
    const row = await seed(approval);
    const read = await readRow(owner, row.id);
    for (const method of ["PUT", "PATCH"]) {
      const base = method === "PUT" ? without(read, ...FIELDS) : {};
      for (const field of FIELDS) {
        const forged = await send(owner, method, `/Memory/${row.id}`, { ...base, ...FOUR_NULLS, [field]: "forged", summary: "refused" });
        expect(forged.status, `${method} ${field} forged`).toBe(403);
        const part = await send(owner, method, `/Memory/${row.id}`, { ...base, ...without(FOUR_NULLS, field), summary: "refused" });
        expect(part, `${method} without ${field}`).toEqual({ status: 403, body: refusal(field === "promotionStatus" ? "promotedAt" : "promotionStatus") });
      }
    }
    expect((await stored(row.id)).summary ?? null).toBeNull();
    expect(await storedApproval(row.id)).toEqual(row.approval);
  }, 120_000);
});

describe("rows whose approval a read shows, or that have none", () => {
  test("an approval with the hash of its text: four nulls are refused, the read sent back keeps it, a new text drops it", async () => {
    const row = await seed("matching hash");
    const read = await readRow(owner, row.id);
    expect(read).toMatchObject(row.approval);
    for (const [method, body] of [["PUT", { ...read, ...FOUR_NULLS }], ["PATCH", FOUR_NULLS]] as const) {
      expect(await send(owner, method, `/Memory/${row.id}`, body)).toEqual({ status: 403, body: refusal("promotionStatus") });
    }
    expect(await storedApproval(row.id)).toEqual(row.approval);
    expect(await send(owner, "PUT", `/Memory/${row.id}`, { ...read, summary: "kept" })).toMatchObject({ status: 200 });
    expect(await send(owner, "POST", "/MemoryArchive", { id: row.id, action: "basement" })).toMatchObject({ status: 200 });
    expect(await storedApproval(row.id)).toEqual(row.approval);
    expect(await send(owner, "PATCH", `/Memory/${row.id}`, { content: "a new text" })).toMatchObject({ status: 204 });
    expect(await storedApproval(row.id)).toEqual(FOUR_NULLS);
  }, 120_000);

  test("a memory that was never approved, and an id with no row, refuse four nulls", async () => {
    const row = await seed("never approved");
    for (const method of ["PUT", "PATCH"]) {
      const body = method === "PUT" ? { ...(await readRow(owner, row.id)), ...FOUR_NULLS } : FOUR_NULLS;
      expect(await send(owner, method, `/Memory/${row.id}`, body)).toEqual({ status: 403, body: refusal("promotionStatus") });
    }
    const id = `legacy-approval-${sfx}-none`;
    expect(await send(owner, "PUT", `/Memory/${id}`, { id, agentId: owner.id, content: "new", ...FOUR_NULLS })).toEqual({ status: 403, body: refusal("promotionStatus") });
    expect(await stored(id)).toBeUndefined();
  }, 60_000);
});

describe("a caller who may not write the row", () => {
  test.each([
    ["without credentials", null, "never approved", 401, "authentication required"],
    ["by another agent", other, "no hash", 403, "forbidden: cannot modify Memory owned by another principal"],
  ] as const)("PUT, PATCH and POST %s are refused", async (_name, caller, approval, status, error) => {
    const row = await seed(approval);
    for (const method of ["PUT", "PATCH", "POST"]) {
      for (const fields of [FOUR_NULLS, { promotionStatus: "approved" }, {}]) {
        const body = { id: row.id, agentId: caller?.id ?? owner.id, content: "not theirs", ...fields };
        expect(await send(caller, method, `/Memory/${row.id}`, body), `${method} ${JSON.stringify(fields)}`).toEqual({ status, body: { error } });
      }
    }
    if (!caller) expect(await send(null, "POST", "/Memory", { id: row.id, agentId: owner.id, content: "not theirs", ...FOUR_NULLS })).toEqual({ status, body: { error } });
    expect((await stored(row.id)).content).toBe(row.content);
    expect(await storedApproval(row.id)).toEqual(row.approval);
  }, 60_000);

  test("another agent cannot archive the row", async () => {
    const row = await seed("no hash");
    expect(await send(other, "POST", "/MemoryArchive", { id: row.id, action: "basement" })).toEqual({
      status: 403, body: { error: "forbidden: cannot modify Memory owned by another principal" },
    });
    expect((await stored(row.id)).archived).toBe(false);
  }, 30_000);
});
