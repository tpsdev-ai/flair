// path-id-endings-3562.test.ts — on a real Harper, a path under a table names
// the row with that whole id (flair#3562).
//
// Harper's own path rule cuts an id at its first dot when the text after it is
// a content type (`json`, `csv`, …), a name every JavaScript object has
// (`constructor`) or a column, so a request for `x.json` reached the row `x`.
// Each case stores a row `x`, sends requests for `x<ending>`, and compares the
// whole stored row `x` afterwards.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import nacl from "tweetnacl";
import { ensureFlairAgentRole, ensureFlairAgentUser } from "../../src/cli";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { getModelId } from "../../resources/embeddings-provider.ts";
import { resourceClasses } from "../helpers/owner-scoped-resource-inventory";

const NOW = "2026-01-01T00:00:00.000Z";
const mkAgent = (id: string) => {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
};
const agentA = mkAgent("agent-a");
const agentB = mkAgent("agent-b");
type Caller = typeof agentA | "admin";
type Row = Record<string, unknown>;

interface TableCase {
  table: string;
  /** Who writes the rows here: an agent its own, an administrator, or nobody over REST. */
  writer: "agent" | "admin" | "nobody";
  pk?: string;
  /** A string column a write may change. */
  column: string;
  /** Ids of this table start with an agent id and a colon. */
  prefixed?: true;
  row: (id: string, owner: string) => Row;
  /** The table has a column naming the row's owner. */
  owned?: true;
  /** GET /<table>/<id> answers with a list, not the row. */
  getAnswersList?: true;
  /** PUT and PATCH answer 400: the table's id rule allows no dot. */
  idRefusesDot?: true;
  /** A PUT without an id in its body is refused with 400. */
  putNeedsId?: true;
}

const keyOf = (id: string) => id.slice(id.indexOf(":") + 1);
const CASES: TableCase[] = [
  { table: "Memory", writer: "agent", owned: true, column: "summary", row: (id, o) => ({ id, agentId: o, content: `text ${id}`, durability: "standard", visibility: "private", summary: "s", createdAt: NOW, updatedAt: NOW }) },
  { table: "Relationship", writer: "agent", owned: true, column: "object", row: (id, o) => ({ id, agentId: o, subject: "s", predicate: "p", object: "o", createdAt: NOW }) },
  { table: "OrgEvent", writer: "agent", owned: true, column: "summary", putNeedsId: true, row: (id, o) => ({ id, authorId: o, kind: "k", summary: "s", createdAt: NOW }) },
  { table: "WorkspaceState", writer: "agent", owned: true, column: "summary", prefixed: true, row: (id, o) => ({ id, agentId: o, ref: keyOf(id), provider: "cli", summary: "s", timestamp: NOW, createdAt: NOW }) },
  { table: "Credential", writer: "agent", owned: true, column: "label", row: (id, o) => ({ id, principalId: o, kind: "bearer-token", status: "active", label: "l", createdAt: NOW }) },
  { table: "Integration", writer: "agent", owned: true, column: "username", row: (id, o) => ({ id, agentId: o, platform: "slack", username: "u", createdAt: NOW }) },
  { table: "Asset", writer: "agent", owned: true, column: "memoryId", row: (id, o) => ({ id, agentId: o, memoryId: "m", contentType: "image/png", createdAt: NOW }) },
  { table: "MemoryCandidate", writer: "agent", owned: true, column: "reviewRationale", row: (id, o) => ({ id, agentId: o, claim: "c", reviewRationale: "r", generatedAt: NOW, status: "pending" }) },
  { table: "MemoryGrant", writer: "agent", owned: true, column: "scope", row: (id, o) => ({ id, ownerId: o, granteeId: "agent-c", scope: "read", createdAt: NOW }) },
  { table: "Soul", writer: "admin", owned: true, column: "value", prefixed: true, row: (id, o) => ({ id, agentId: o, key: keyOf(id), value: "v", durability: "permanent", createdAt: NOW, updatedAt: NOW }) },
  { table: "MemoryUsage", writer: "admin", owned: true, column: "attribution", prefixed: true, row: (id, o) => ({ id, agentId: o, memoryId: keyOf(id), attribution: "a", createdAt: NOW }) },
  { table: "Message", writer: "admin", owned: true, column: "body", row: (id, o) => ({ id, from: o, to: o, kind: "text", body: "b", state: "pending", createdAt: NOW }) },
  { table: "OrgSkillAssignment", writer: "admin", column: "skillRef", row: (id) => ({ id, skillName: id, skillRef: "r", priority: "low", createdAt: NOW, sourceClass: "operator" }) },
  { table: "Presence", writer: "admin", pk: "agentId", column: "currentTask", getAnswersList: true, row: (id) => ({ agentId: id, lastHeartbeatAt: 1, currentTask: "t", activity: "idle" }) },
  { table: "Agent", writer: "admin", column: "displayName", idRefusesDot: true, row: (id) => ({ id, name: "n", displayName: "d", role: "agent", publicKey: agentB.publicKey, createdAt: NOW }) },
  { table: "OAuthClient", writer: "admin", column: "scope", row: (id) => ({ id, name: "n", redirectUris: ["https://example.com/cb"], scope: "s", createdAt: NOW }) },
  { table: "IdpConfig", writer: "admin", column: "name", row: (id) => ({ id, name: "n", issuer: "https://idp.example.com", jwksUri: "https://idp.example.com/jwks", clientId: "c", enabled: false, createdAt: NOW }) },
  { table: "PairingToken", writer: "admin", column: "createdBy", row: (id) => ({ id, createdBy: "c", expiresAt: NOW, createdAt: NOW }) },
  { table: "Peer", writer: "admin", column: "endpoint", row: (id) => ({ id, publicKey: agentB.publicKey, role: "spoke", endpoint: "e", status: "revoked", createdAt: NOW }) },
  { table: "FederationRetry", writer: "admin", column: "lastReason", row: (id) => ({ id, peerId: "p", table: "Memory", recordId: "r", state: "terminal", firstRefusedAt: NOW, attempts: 1, lastReason: "l", createdAt: NOW }) },
  { table: "Instance", writer: "admin", column: "fabricEndpoint", row: (id) => ({ id, publicKey: agentB.publicKey, role: "spoke", fabricEndpoint: "f", status: "decommissioned", createdAt: NOW }) },
  { table: "MemoryHostSource", writer: "nobody", pk: "memoryId", column: "scopeAtWrite", row: (id, o) => ({ memoryId: id, hostSource: "{}", scopeAtWrite: "private", authorId: o, receivedAt: NOW }) },
  { table: "InstructionVersion", writer: "nobody", column: "key", row: (id, o) => ({ id, subjectType: "soul", subjectId: "s", agentId: o, key: "k", version: 1, kind: "create", rowId: "r", recordHash: "h", actorKind: "agent", sourceClass: "agent", createdAt: NOW, guarded: false }) },
  { table: "AgentKeyRegistration", writer: "nobody", column: "operator", row: (id, o) => ({ id, actorId: "a", operator: "op", agentId: o, keyFingerprint: "f", createdAt: NOW }) },
];
const CONTENT_ENDINGS = [".json", ".csv", ".cbor", ".msgpack", ".constructor"];

let harper: HarperInstance;
const basicAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

async function operation(op: Row): Promise<string> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify(op),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${op.operation} ${op.table}: ${text.slice(0, 200)}`).toBe(200);
  return text;
}

/**
 * A Memory row gets the current model's stamp: the embedding migration, which runs
 * in the background, writes to every row without it (its vector fields, `updatedAt`
 * and an `instanceToken`), at a time no request here decides.
 */
const insert = (table: string, ...records: Row[]) => operation({
  operation: "insert", database: "flair", table,
  records: table === "Memory" ? records.map((record) => ({ ...record, embeddingModel: getModelId() })) : records,
});

/** The whole stored row as JSON; "[]" when there is none. */
async function stored(c: TableCase, id: string): Promise<string> {
  return operation({ operation: "search_by_value", database: "flair", table: c.table, search_attribute: c.pk ?? "id", search_value: id, get_attributes: ["*"] });
}

async function send(caller: Caller, method: string, table: string, id: string, body?: unknown): Promise<{ status: number; text: string }> {
  const path = `/${table}/${encodeURIComponent(id)}`;
  let authorization = basicAuth();
  if (caller !== "admin") {
    const signed = `${caller.id}:${Date.now()}:${randomUUID()}`;
    const sig = nacl.sign.detached(new TextEncoder().encode(`${signed}:${method}:${path}`), caller.secretKey);
    authorization = `TPS-Ed25519 ${signed}:${Buffer.from(sig).toString("base64")}`;
  }
  const res = await fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: authorization },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, text: await res.text() };
}

/** The id of a new row `x`; `x<ending>` is the row next to it. */
const newId = (c: TableCase) => `${c.prefixed ? `${agentA.id}:` : ""}row-${randomUUID().slice(0, 8)}`;

describe("a path names the row with that whole id (#3562)", () => {
  beforeAll(async () => {
    harper = await startHarper();
    await ensureFlairAgentRole(harper.opsURL, harper.admin.username, harper.admin.password);
    await ensureFlairAgentUser(harper.opsURL, harper.admin.username, harper.admin.password);
    await insert("Agent", ...[agentA, agentB].map((a) => ({ id: a.id, name: a.id, role: "agent", publicKey: a.publicKey, createdAt: NOW })));
  }, HARPER_START_BUDGET_MS);
  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("each table served by a class has a case here", () => {
    const served = resourceClasses(join(import.meta.dir, "..", "..", "resources")).filter((c) => c.table !== null).map((c) => c.table as string);
    expect(served.length).toBeGreaterThan(0);
    expect(CASES.map((c) => c.table).sort()).toEqual([...new Set(served)].sort());
  });

  for (const c of CASES.filter((x) => x.writer !== "nobody")) {
    // Memory answers a column after the dot by its own rule (#3435, #2199).
    const endings = [...CONTENT_ENDINGS, ...(c.table === "Memory" ? [] : [`.${c.column}`]), "-json"];
    for (const ending of endings) {
      test(`${c.table}: GET, PATCH, PUT and DELETE of x${ending} leave the row x as it was`, async () => {
        const pk = c.pk ?? "id";
        const caller: Caller = c.writer === "agent" ? agentA : "admin";
        const x = newId(c);
        const named = `${x}${ending}`;
        await insert(c.table, c.row(x, agentA.id), c.row(named, agentA.id));
        const before = await stored(c, x);
        expect(JSON.parse(before)).toHaveLength(1);
        const step = async (method: string, body?: Row) => {
          const res = await send(caller, method, c.table, named, body);
          expect(await stored(c, x), `${method} x${ending} changed the row x`).toBe(before);
          if (c.idRefusesDot && ending.startsWith(".") && body) expect(res.status, res.text.slice(0, 200)).toBe(400);
          else expect(res.status, `${method} x${ending}: ${res.text.slice(0, 200)}`).toBeLessThan(300);
          return res;
        };
        const written = async (value: string) => {
          if (c.idRefusesDot && ending.startsWith(".")) return;
          expect(JSON.parse(await stored(c, named))[0]?.[c.column]).toBe(value);
        };

        const got = await step("GET");
        if (!c.getAnswersList) expect(JSON.parse(got.text)[pk]).toBe(named);
        await step("PATCH", { [c.column]: "patched" });
        await written("patched");
        await step("PUT", { ...c.row(named, agentA.id), [c.column]: "put" });
        await written("put");
        if (!c.putNeedsId) {
          const { [pk]: _id, ...withoutId } = c.row(named, agentA.id);
          await step("PUT", { ...withoutId, [c.column]: "put without an id" });
          await written("put without an id");
        }
        await step("DELETE");
        expect(await stored(c, named)).toBe("[]");
      }, 60_000);
    }
  }

  for (const c of CASES.filter((x) => x.writer === "nobody")) {
    for (const ending of [...CONTENT_ENDINGS, `.${c.column}`, "-json"]) {
      test(`${c.table}: GET of x${ending} answers with that row, and POST, PUT, PATCH and DELETE are refused with 403`, async () => {
        const x = newId(c);
        const named = `${x}${ending}`;
        await insert(c.table, c.row(x, agentA.id), c.row(named, agentA.id));
        const before = [await stored(c, x), await stored(c, named)];
        const got = await send("admin", "GET", c.table, named);
        expect(got.status, got.text.slice(0, 200)).toBe(200);
        expect(JSON.parse(got.text)[c.pk ?? "id"]).toBe(named);
        for (const caller of ["admin", agentA] as const) {
          for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
            const res = await send(caller, method, c.table, named, method === "DELETE" ? undefined : c.row(named, agentA.id));
            expect(res.status, `${method}: ${res.text.slice(0, 200)}`).toBe(403);
          }
        }
        expect([await stored(c, x), await stored(c, named)]).toEqual(before);
      }, 60_000);
    }
  }

  // FeedMemories is no table class, but a POST under it writes the Memory row its path names.
  for (const ending of [".json", ".constructor"]) {
    test(`FeedMemories: a POST to x${ending} writes that row and leaves the row x as it was`, async () => {
      const c = CASES.find((k) => k.table === "Memory")!;
      const x = newId(c);
      const named = `${x}${ending}`;
      await insert(c.table, c.row(x, agentA.id));
      const before = await stored(c, x);
      // Text of its own: a feed write that repeats a stored text answers with that row instead.
      const content = Array.from({ length: 12 }, () => randomUUID().slice(0, 8)).join(" ");
      const res = await send(agentA, "POST", "FeedMemories", named, { content });
      expect(await stored(c, x), `POST x${ending} changed the row x`).toBe(before);
      expect(res.status, res.text.slice(0, 200)).toBe(200);
      expect(JSON.parse(await stored(c, named))[0]?.content).toBe(content);
    }, 60_000);
  }

  for (const c of CASES.filter((x) => x.owned)) {
    for (const ending of [".json", ...(c.table === "Memory" ? [] : [`.${c.column}`])]) {
      test(`${c.table}: agent-a's requests for x${ending} are decided by the owner of x${ending}, not of x`, async () => {
        // agent-a owns x, agent-b owns x<ending>: each write is refused.
        const x = newId(c);
        const theirs = `${x}${ending}`;
        const control = `${x}-control`;
        await insert(c.table, c.row(x, agentA.id), c.row(theirs, agentB.id), c.row(control, agentB.id));
        const before = [await stored(c, x), await stored(c, theirs)];
        for (const [method, body] of [["PATCH", { [c.column]: "changed" }], ["PUT", c.row(theirs, agentA.id)], ["DELETE", undefined]] as const) {
          const res = await send(agentA, method, c.table, theirs, body);
          expect(res.status, `${method}: ${res.text.slice(0, 200)}`).toBe(403);
          expect([await stored(c, x), await stored(c, theirs)], `${method} changed a row`).toEqual(before);
        }
        // A read answers as for any other row of agent-b, and not with the row x.
        const read = await send(agentA, "GET", c.table, theirs);
        expect(read.status).toBe((await send(agentA, "GET", c.table, control)).status);
        if (read.status === 200) expect(JSON.parse(read.text).id).toBe(theirs);

        // agent-b owns y, agent-a owns y<ending>: agent-a reaches its own row.
        const y = newId(c);
        const mine = `${y}${ending}`;
        await insert(c.table, c.row(y, agentB.id), c.row(mine, agentA.id));
        const other = await stored(c, y);
        const own = await send(agentA, "GET", c.table, mine);
        if (c.table !== "MemoryUsage") expect([own.status, JSON.parse(own.text).id]).toEqual([200, mine]);
        for (const [method, body] of [["PATCH", { [c.column]: "changed" }], ["DELETE", undefined]] as const) {
          const res = await send(agentA, method, c.table, mine, body);
          expect(res.status < 300, `${method}: ${res.status} ${res.text.slice(0, 200)}`).toBe(c.writer === "agent");
          expect(await stored(c, y), `${method} changed agent-b's row`).toBe(other);
        }
        if (c.writer === "agent") expect(await stored(c, mine)).toBe("[]");
      }, 60_000);
    }
  }
});
