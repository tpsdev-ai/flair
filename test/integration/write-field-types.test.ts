/**
 * write-field-types.test.ts — real Harper: a POST, PUT or PATCH of a verified
 * caller answers 400 `ValidationError` for a declared field with a value of
 * another type. The answer names the field, not the value, and nothing is
 * stored. The shape of the decoded body is covered too (400
 * `body_must_be_object`). The shapes that Flair's own clients send are stored.
 *
 * Rows are read back through the operations API.
 *
 * Build prerequisite: `bun run build && bun run build:cli`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import nacl from "tweetnacl";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getModelId } from "../../resources/embeddings-provider.ts";
import { expectedHarperRoot } from "../helpers/component-harper-links";
import { nodeBin } from "../helpers/node-runtime";
import { tempDir } from "../helpers/temp-dir";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";

const ROOT = join(import.meta.dir, "..", "..");
const PROTECTED_PORTS = new Set(["9925", "9926", "19925", "19926"]);
const PAST = "2026-01-01T00:00:00.000Z";
const TEXT = "zq-submitted-text";
const NUMBER = 41973.0525;
/** The version this run tests. */
const HARPER_VERSION: string = JSON.parse(readFileSync(join(expectedHarperRoot(), "package.json"), "utf8")).version;
/** The encoders of that Harper's own CBOR and MessagePack. CBOR carries a `Map`, a `Set` and a `Date` as such. */
const harperRequire = createRequire(join(expectedHarperRoot(), "package.json"));
const cbor = (value: unknown): Uint8Array => harperRequire("cbor-x").encode(value);
const msgpack = (value: unknown): Uint8Array => harperRequire("msgpackr").pack(value);

const agent = (name: string) => {
  const pair = nacl.sign.keyPair();
  return { id: `${name}-${randomUUID()}`, publicKey: Buffer.from(pair.publicKey).toString("base64"), secretKey: pair.secretKey };
};
type Caller = ReturnType<typeof agent> | "admin" | "anonymous";
const owner = agent("agent-a");
const other = agent("agent-b");

let harper: HarperInstance;

const basicAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;
function authorization(who: Caller, method: string, path: string): Record<string, string> {
  if (who === "anonymous") return {};
  if (who === "admin") return { Authorization: basicAuth() };
  const [ts, nonce] = [String(Date.now()), randomUUID()];
  const signed = nacl.sign.detached(new TextEncoder().encode(`${who.id}:${ts}:${nonce}:${method}:${path}`), who.secretKey);
  return { Authorization: `TPS-Ed25519 ${who.id}:${ts}:${nonce}:${Buffer.from(signed).toString("base64")}` };
}
/** `body` goes out as JSON, as a form, or, with a `type`, as it is. */
async function send(who: Caller, method: string, path: string, body?: unknown, type?: string): Promise<{ status: number; body: any }> {
  const res = await fetch(harper.httpURL + path, {
    method,
    // `fetch` sets the content type of a form, with its boundary.
    headers: { ...(body instanceof FormData ? {} : { "Content-Type": type ?? "application/json" }), ...authorization(who, method, path) },
    body: body === undefined || body instanceof FormData || type ? body as BodyInit | undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(40_000),
  });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* the text is compared */ }
  return { status: res.status, body: text === "" ? null : parsed };
}
/** A request without a body or a type, written to a socket, so that it has no `Content-Length` or the given one. */
function sendNothing(who: Caller, method: string, path: string, length?: "0"): Promise<{ status: number; body: any }> {
  const { host, hostname, port } = new URL(harper.httpURL);
  return new Promise((resolve, reject) => {
    let text = "";
    const headers = Object.entries({ Host: host, Connection: "close", ...(length ? { "Content-Length": length } : {}), ...authorization(who, method, path) }).map(([name, value]) => `${name}: ${value}`);
    const socket = connect(Number(port), hostname, () => socket.write([`${method} ${path} HTTP/1.1`, ...headers, "", ""].join("\r\n")));
    socket.setTimeout(30_000, () => socket.destroy(new Error(`${method} ${path}: no answer`)));
    socket.on("data", (chunk) => { text += chunk; }).on("error", reject).on("close", () => {
      const json = /\{.*\}/s.exec(text.slice(text.indexOf("\r\n\r\n")));
      resolve({ status: Number(text.split(" ")[1]), body: json ? JSON.parse(json[0]) : null });
    });
  });
}
async function ops(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify({ database: "flair", ...operation }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}
/** Inserts rows past the resources. A memory gets a vector and a visibility, so that the server does not add them later. */
const insert = (table: string, ...records: Record<string, unknown>[]) => ops({ operation: "insert", table, records: records.map((record) =>
  ({ createdAt: PAST, ...(table === "Memory" ? { visibility: "private", embedding: Array(768).fill(0.1), embeddingModel: getModelId() } : {}), ...record })) });
/** The same for an agent's one presence row, which may be there already. */
const seed = (table: string, record: Record<string, unknown>) => (table === "Presence" ? ops({ operation: "upsert", table, records: [record] }) : insert(table, record));
const stored = async (table: string, id: string): Promise<Record<string, any> | undefined> =>
  (await ops({ operation: `search_by_${table === "Presence" ? "value" : "id"}`, table, ...(table === "Presence" ? { search_attribute: "agentId", search_value: id } : { ids: [id] }), get_attributes: ["*"] }))[0];
async function rows(table: string, key = "id"): Promise<Record<string, any>[]> {
  const all: Record<string, any>[] = await ops({ operation: "search_by_value", table, search_attribute: key, search_value: "*", get_attributes: ["*"] });
  return all.sort((a, b) => (a[key] < b[key] ? -1 : 1));
}

/** The fields of each table as the schemas declare them: name -> type, without `!`. */
const schema: Record<string, Record<string, string>> = {};
for (const file of readdirSync(join(ROOT, "schemas"))) {
  for (const [, table, body] of readFileSync(join(ROOT, "schemas", file), "utf8").matchAll(/type\s+(\w+)\s+@table\b[^{]*\{([\s\S]*?)\n\}/g)) {
    schema[table] = Object.fromEntries([...body.matchAll(/^\s*(\w+)\s*:\s*([\w[\]!]+)(?!.*@primaryKey)/gm)].map(([, name, type]) => [name, type.replaceAll("!", "")]));
  }
}
/** What the answer calls each type, and values that are not of it. */
const types: Record<string, { words: string; wrong: unknown[] }> = {
  String: { words: "a string", wrong: [NUMBER, true, { value: TEXT }, [TEXT]] },
  "[String]": { words: "a list of strings", wrong: [TEXT, [TEXT, NUMBER], [{ value: TEXT }], [[TEXT]]] },
  Int: { words: "a 32-bit whole number", wrong: [TEXT, NUMBER, 2 ** 31, { __op__: "add", value: 1 }] },
  Float: { words: "a number", wrong: [TEXT, [0.5]] },
  "[Float]": { words: "a list of numbers", wrong: [TEXT, 0.5, [0.5, TEXT], { value: [0.5] }] },
  Boolean: { words: "a boolean", wrong: [TEXT, 1] },
  BigInt: { words: "a whole number", wrong: [TEXT, NUMBER, [1]] },
};
/** The answer to a wrong value in `field`; `TEXT` and `NUMBER` are not in it. */
function expectTypeRefusal(answer: { status: number; body: any }, field: string, type: string, label: string): void {
  const message = `${field} must be ${types[type].words}`;
  expect(answer, label).toMatchObject({ status: 400, body: { code: "ValidationError", title: message, detail: [{ path: field, code: "type", message }] } });
  expect(answer.body.detail, label).toHaveLength(1);
  expect(JSON.stringify(answer.body), label).not.toContain(TEXT);
  expect(JSON.stringify(answer.body), label).not.toContain(String(NUMBER));
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
/** The built CLI, with a HOME of its own and no Flair setting of this process. */
function flair(...args: string[]): Promise<{ code: number | null; output: string }> {
  const home = tempDir("flair-field-types-home-");
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(name)));
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1" } as Record<string, string>;
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin({ env }), [join(ROOT, "dist", "cli.js"), ...args], { env, timeout: 90_000 });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, output }));
  });
}

/** Per table a client can write: a body that a POST or PUT stores, the verbs that are checked, and who can write it if the agent cannot. */
const tables: Record<string, { body: (who: string, id: string) => Record<string, unknown>; verbs?: string[]; key?: string; id?: (who: string) => string; writer?: "admin" }> = {
  Memory: { body: (agentId, id) => ({ id, agentId, content: `a note ${id}` }) },
  Relationship: { body: (agentId, id) => ({ id, agentId, subject: "a", predicate: "knows", object: `b ${id}`, confidence: 0.5, createdAt: PAST }) },
  Soul: { writer: "admin", id: (who) => `${who}:${randomUUID()}`, body: (agentId, id) => ({ id, agentId, key: id.slice(agentId.length + 1), value: "a value", createdAt: PAST }) },
  WorkspaceState: { body: (agentId, id) => ({ id, agentId, ref: "main", provider: "git", timestamp: PAST, createdAt: PAST, filesChanged: ["a.ts"] }) },
  OrgEvent: { body: (authorId, id) => ({ id, authorId, kind: "status", summary: "a summary", targetIds: [authorId], createdAt: PAST }) },
  Integration: { body: (agentId, id) => ({ id, agentId, platform: "discord", createdAt: PAST }) },
  Credential: { body: (principalId, id) => ({ id, principalId, kind: "webauthn", webauthnCounter: 1, webauthnTransports: ["usb"], createdAt: PAST }) },
  Asset: { body: (agentId, id) => ({ id, agentId, contentType: "image/png", data: PNG, createdAt: PAST }) },
  MemoryGrant: { body: (ownerId, id) => ({ id, ownerId, granteeId: other.id, scope: "read", createdAt: PAST }) },
  MemoryCandidate: { body: (agentId, id) => ({ id, agentId, claim: "a claim", sourceMemoryIds: ["m1"], generatedAt: PAST, status: "pending" }) },
  // One row per agent. A POST takes the caller's own.
  Presence: { key: "agentId", id: (who) => who, body: (agentId) => ({ agentId, currentTask: "a task", activity: "coding", lastHeartbeatAt: 1_790_000_000_000 }) },
  // A direct PUT or PATCH is an administrator's; a client's POST is checked by its signature.
  Message: { writer: "admin", body: (from, id) => ({ id, from, to: other.id, seq: 1, kind: "message", body: "a text", createdAt: PAST }) },
  MemoryUsage: { writer: "admin", body: (agentId, id) => ({ id, agentId, memoryId: "m1", createdAt: PAST }) },
  // The field types of a PATCH: the other verbs are an administrator's, and their field types are checked at the commit.
  Agent: { verbs: ["PATCH"], id: (who) => who, body: (id) => ({ id, name: id, displayName: "a name" }) },
};
const body = (table: string, id: string) => tables[table].body(owner.id, id);
const idFor = (table: string, who: string) => tables[table].id?.(who) ?? `${table.toLowerCase()}-${randomUUID()}`;

beforeAll(async () => {
  harper = await startHarper({ serverEnv: { FLAIR_RETRIEVAL_MODE: "bm25-only" } });
  for (const url of [harper.httpURL, harper.opsURL]) {
    if (PROTECTED_PORTS.has(new URL(url).port)) throw new Error(`refusing to run against ${url}: not this test's instance`);
  }
  await insert("Agent", ...[owner, other].map(({ id, publicKey }) => ({ id, name: id, role: "agent", publicKey })));
  // The embedding provider may still be starting: ask again on a 503.
  const id = idFor("Memory", owner.id);
  let answer = await send(owner, "PUT", `/Memory/${id}`, tables.Memory.body(owner.id, id));
  for (let attempt = 0; attempt < 10 && answer.status === 503; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    answer = await send(owner, "PUT", `/Memory/${id}`, tables.Memory.body(owner.id, id));
  }
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}, HARPER_START_BUDGET_MS + 60_000);
afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

describe("a declared field with a value of another type", () => {
  for (const [table, { verbs = ["POST", "PUT", "PATCH"], key = "id" }] of Object.entries(tables)) {
    test(`${table}: ${verbs.join(", ")} answer 400 with the field's name, for each declared type, and store nothing`, async () => {
      const known = idFor(table, owner.id);
      if (table !== "Agent") await insert(table, body(table, known));
      const before = await rows(table, key);
      expect(before.some((row) => row[key] === known)).toBe(true);
      const checked = new Set<string>();
      for (const who of [owner, "admin"] as const) {
        for (const [field, type] of Object.entries(schema[table])) {
          // An agent's own `status` is refused before its type is read (403).
          if (!types[type] || (who === owner && field === "status" && table === "Agent")) continue;
          // Each field gets one wrong value, the first one of each type all of them.
          const wrong = checked.has(`${type} ${who === owner}`) ? types[type].wrong.slice(0, 1) : types[type].wrong;
          checked.add(`${type} ${who === owner}`);
          for (const value of wrong) {
            for (const method of verbs) {
              const id = method === "PATCH" ? known : idFor(table, owner.id);
              const path = method === "POST" ? `/${table}` : `/${table}/${encodeURIComponent(id)}`;
              const sent = method === "PATCH" ? { [field]: value } : { ...body(table, id), [field]: value };
              expectTypeRefusal(await send(who, method, path, sent), field, type, `${who === owner ? "owner" : who} ${method} ${path} ${field} ${JSON.stringify(value)}`);
            }
          }
        }
      }
      expect(checked.size).toBeGreaterThanOrEqual(2);
      expect(await rows(table, key)).toEqual(before);
    }, 120_000);
  }

  test("a list PUT with one wrong record answers 400 and stores none of them", async () => {
    for (const table of ["Memory", "Relationship", "Credential", "OrgEvent"]) {
      const before = await rows(table);
      const [first, second] = [idFor(table, owner.id), idFor(table, owner.id)];
      const field = table === "Relationship" ? "confidence" : "createdAt";
      const list = [body(table, first), { ...body(table, second), [field]: [TEXT] }];
      expectTypeRefusal(await send("admin", "PUT", `/${table}/`, list), field, schema[table][field], table);
      const refused = await send(owner, "PUT", `/${table}/`, [body(table, first)]);
      expect(refused.status, `${table}: ${JSON.stringify(refused.body)}`).toBe(403);
      expect(await send(owner, "PUT", `/${table}/`, list), table).toEqual(refused);
      expect(await rows(table), table).toEqual(before);
    }
  }, 60_000);

  test("another agent's row: the owner refusal, with a wrong type too", async () => {
    for (const [table, fields] of [["Memory", { content: { value: TEXT } }], ["Relationship", { object: NUMBER }], ["MemoryGrant", { scope: NUMBER }], ["Agent", { displayName: NUMBER }]] as const) {
      const id = table === "Agent" ? other.id : idFor(table, other.id);
      if (table !== "Agent") await insert(table, tables[table].body(other.id, id));
      const row = await stored(table, id);
      for (const method of table === "Agent" ? ["PATCH"] : ["PUT", "PATCH"]) {
        const [right, wrong] = [await send(owner, method, `/${table}/${id}`, body(table, id)), await send(owner, method, `/${table}/${id}`, { ...body(table, id), ...fields })];
        expect(right.status, `${method} ${table}: ${JSON.stringify(right.body)}`).toBe(403);
        expect(wrong, `${method} ${table}`).toEqual(right);
      }
      expect(await stored(table, id), table).toEqual(row);
    }
  }, 60_000);

  test("an agent's own `status`: the refusal of its caller check, and the row is unchanged", async () => {
    const row = await stored("Agent", owner.id);
    const right = await send(owner, "PATCH", `/Agent/${owner.id}`, { status: "active" });
    expect(right.status, JSON.stringify(right.body)).toBe(403);
    expect(await send(owner, "PATCH", `/Agent/${owner.id}`, { status: NUMBER })).toEqual(right);
    expect(await stored("Agent", owner.id)).toEqual(row);
  }, 30_000);

  test("a multipart/form-data body is refused with 400 on Harper 5.4: none of its fields is stored, and another agent's row keeps its owner refusal", async () => {
    const png = new Blob([Buffer.from(PNG, "base64")], { type: "image/png" });
    const form = (fields: Record<string, unknown>) => Object.entries(fields).reduce((data, [name, value]) => (data.append(name, value as string | Blob), data), new FormData());
    // Harper 5.3 makes one object of the body, with a `contentType` and the unread form as `data`.
    const onOneObject = HARPER_VERSION.startsWith("5.3.");
    for (const [table, method, field, value] of [["Memory", "PATCH", "tags", TEXT], ["Asset", "PUT", "data", png]] as const) {
      const [mine, theirs] = [owner, other].map(({ id }) => tables[table].body(id, idFor(table, id)));
      await insert(table, mine, theirs);
      const before = await rows(table);
      const sent = { ...(method === "PUT" ? mine : {}), [field]: value };
      const refused = await send(owner, method, `/${table}/${theirs.id}`, theirs);
      expect(refused.status, `${table}: ${JSON.stringify(refused.body)}`).toBe(403);
      expect(await send(owner, method, `/${table}/${theirs.id}`, form(sent)), table).toEqual(refused);
      const answers = [await send(owner, method, `/${table}/${mine.id}`, form(sent)), await send("admin", method, `/${table}/${mine.id}`, form(sent))];
      const after = await rows(table);
      if (onOneObject) {
        // A memory has neither field; an asset refuses that type, or first the missing `agentId`.
        expect(answers.map(({ status }) => status), JSON.stringify(answers)).toEqual(table === "Memory" ? [204, 204] : [403, 400]);
        const { updatedAt, instanceToken, ...row } = after.find((one) => one.id === mine.id)!;
        expect(after.map((one) => (one.id === mine.id ? row : one)), table).toEqual(before);
      } else {
        for (const answer of answers) expect(answer, table).toMatchObject({ status: 400, body: { error: "write_body_unreadable" } });
        expect(after, table).toEqual(before);
      }
    }
    // `Agent.patch()` checks a form once it is read.
    if (!onOneObject) {
      expectTypeRefusal(await send(owner, "PATCH", `/Agent/${owner.id}`, form({ subjects: TEXT })), "subjects", "[String]", "Agent");
      const right = await send(owner, "PATCH", `/Agent/${owner.id}`, form({ displayName: "a name in a form" }));
      expect(right.status, JSON.stringify(right.body)).toBeLessThan(300);
      expect(await stored("Agent", owner.id)).toMatchObject({ displayName: "a name in a form" });
    }
  }, 60_000);

  test("without a verified caller the answer is the one of a request with the right types", async () => {
    for (const [table, { verbs = ["POST", "PUT", "PATCH"], key = "id" }] of Object.entries(tables)) {
      const known = (await rows(table, key))[0][key];
      const field = Object.entries(schema[table]).find(([name, type]) => type === "String" && !/Id$/.test(name) && name !== "from")![0];
      for (const method of verbs) {
        const path = method === "POST" ? `/${table}` : `/${table}/${encodeURIComponent(known)}`;
        const right = await send("anonymous", method, path, body(table, known));
        expect([401, 403], `${method} ${path}: ${JSON.stringify(right.body)}`).toContain(right.status);
        expect(await send("anonymous", method, path, { ...body(table, known), [field]: NUMBER }), `${method} ${path} ${field}`).toEqual(right);
      }
    }
  }, 60_000);
});

describe("a body that is neither a plain object nor a list of them", () => {
  const [CBOR, MSGPACK] = ["application/cbor", "application/x-msgpack"];
  const refused = (error: string) => ({ status: 400, body: { error } });
  /** Bodies that Harper reads as undefined, null, an empty text or no bytes. */
  const empties: Record<string, [body: unknown, type?: string]> = {
    "null": [null], "an empty JSON body": ["", "application/json"], "CBOR's undefined": [new Uint8Array([0xf7]), CBOR], "MessagePack's undefined": [new Uint8Array([0xd4, 0, 0]), MSGPACK],
    "an empty text": ["", "text/plain"], "no bytes": ["", "application/octet-stream"],
  };
  /** Bodies with the right types, which Harper reads as something else than a plain object or a list of them. */
  const others = (record: Record<string, unknown>): Record<string, [body: unknown, type?: string]> => {
    const map = new Map(Object.entries(record));
    return {
      "a Map": [cbor(map), CBOR], "a Set": [cbor(new Set(["a"])), CBOR], "a Date": [cbor(new Date(0)), CBOR], "a tagged record": [new Uint8Array([0xc6, ...cbor(record)]), CBOR],
      "a list of numbers with a type": [cbor(new Float32Array(2)), CBOR], "a MessagePack Date": [msgpack(new Date(0)), MSGPACK], "bytes": [Buffer.from("abc"), "application/octet-stream"],
      "a text": [TEXT], "a text/plain body": ["abc", "text/plain"], "a number": [7], "a boolean": [true],
      "a list with a Map": [cbor([record, map]), CBOR], "a list with null": [[record, null]], "a list in a list": [[[record]]], "a line that is no record": [`${JSON.stringify(record)}\n7\n`, "application/x-ndjson"],
    };
  };

  for (const [table, { key = "id" }] of Object.entries(tables)) {
    test(`${table}: POST, PUT, PATCH answer 400 body_must_be_object and store nothing`, async () => {
      const known = idFor(table, owner.id);
      if (table !== "Agent") await seed(table, body(table, known));
      const before = await rows(table, key);
      expect(before.some((row) => row[key] === known)).toBe(true);
      for (const who of [owner, "admin"] as const) {
        for (const method of ["POST", "PUT", "PATCH"]) {
          // Only an administrator reaches `Agent.post()`.
          if (table === "Agent" && method === "POST" && who === owner) continue;
          const id = method === "PATCH" ? known : idFor(table, owner.id);
          const path = method === "POST" ? `/${table}` : `/${table}/${encodeURIComponent(id)}`;
          const label = `${who === owner ? "owner" : who} ${method} ${table}`;
          // A heartbeat may be empty (below).
          const heartbeat = table === "Presence" && method === "POST";
          for (const [name, [sent, type]] of Object.entries({ ...others(body(table, id)), ...(heartbeat ? {} : empties) })) {
            expect(await send(who, method, path, sent, type), `${label}: ${name}`).toMatchObject(refused("body_must_be_object"));
          }
          if (!heartbeat) expect(await sendNothing(who, method, path), `${label}: no body`).toMatchObject(refused("body_must_be_object"));
        }
      }
      expect(await rows(table, key)).toEqual(before);
    }, 120_000);
  }

  test("a collection PUT with a list that holds something else stores none of its records, with and without a slash after the table's name", async () => {
    for (const [table, { key = "id" }] of Object.entries(tables).filter(([name]) => name !== "Agent")) {
      if (table === "Presence") await seed(table, body(table, owner.id));
      const before = await rows(table, key);
      const [first, second] = [body(table, idFor(table, owner.id)), body(table, idFor(table, owner.id))];
      for (const path of [`/${table}`, `/${table}/`]) {
        for (const [sent, type] of [[cbor([first, new Map(Object.entries(second))]), CBOR], [[first, null]], [[first, [second]]]] as const) {
          expect(await send("admin", "PUT", path, sent, type), path).toMatchObject(refused("body_must_be_object"));
        }
      }
      expect(await rows(table, key), table).toEqual(before);
    }
  }, 60_000);

  test("PUT /Agent/ takes a list: it answers 400 for a Map or a list in it, and the other record is stored; POST and PUT /Agent, and PUT and PATCH of one record, refuse a list", async () => {
    const row = (await stored("Agent", other.id))!;
    for (const [method, path] of [["POST", "/Agent"], ["PUT", "/Agent"], ["PUT", `/Agent/${other.id}`], ["PATCH", `/Agent/${other.id}`]]) {
      expect(await send("admin", method, path, [{ ...row, displayName: TEXT }]), `${method} ${path}`).toMatchObject(refused("body_must_be_object"));
    }
    expect(await stored("Agent", other.id)).toEqual(row);
    for (const [displayName, wrong] of [["with a Map", new Map([["id", owner.id]])], ["with a list", [{ ...row, id: owner.id }]]] as const) {
      const mine = await stored("Agent", owner.id);
      expect(await send("admin", "PUT", "/Agent/", cbor([{ ...row, displayName }, wrong]), CBOR), displayName).toMatchObject(refused("body_must_be_object"));
      expect(await stored("Agent", other.id)).toMatchObject({ displayName });
      expect(await stored("Agent", owner.id)).toEqual(mine);
    }
  }, 30_000);

  test("PUT /Agent/ with null, a string, a number or a boolean in the list: Harper refuses the whole list, and no record is stored", async () => {
    const row = (await stored("Agent", other.id))!;
    for (const wrong of [null, TEXT, 7, true]) {
      const answer = await send("admin", "PUT", "/Agent/", [{ ...row, displayName: "in a refused list" }, wrong]);
      expect(answer.status, JSON.stringify([wrong, answer.body])).toBe(400);
      expect(JSON.stringify(answer.body)).not.toContain("body_must_be_object");
      expect(await stored("Agent", other.id), String(wrong)).toEqual(row);
    }
  }, 30_000);

  test("another agent's row, and a caller without credentials: the refusal for that, with a Map too", async () => {
    for (const [who, table] of [[owner, "Memory"], [owner, "Presence"], ["anonymous", "Memory"], ["anonymous", "Presence"], ["anonymous", "Agent"]] as const) {
      const id = table === "Memory" ? idFor(table, other.id) : other.id;
      if (table !== "Agent") await seed(table, tables[table].body(other.id, id));
      const row = await stored(table, id);
      for (const method of table === "Agent" ? ["PATCH"] : ["PUT", "PATCH"]) {
        const right = await send(who, method, `/${table}/${id}`, tables[table].body(other.id, id));
        expect([401, 403], `${method} ${table}: ${JSON.stringify(right.body)}`).toContain(right.status);
        expect(await send(who, method, `/${table}/${id}`, cbor(new Map(Object.entries(tables[table].body(other.id, id)))), CBOR), `${method} ${table}`).toEqual(right);
      }
      expect(await stored(table, id), table).toEqual(row);
    }
  }, 60_000);

  test("PUT and PATCH /Agent of another agent's record: the shape of the body comes first, and the record stays", async () => {
    const row = await stored("Agent", other.id);
    for (const method of ["PUT", "PATCH"]) {
      expect((await send(owner, method, `/Agent/${other.id}`, { displayName: TEXT })).status, method).toBe(403);
      expect(await send(owner, method, `/Agent/${other.id}`, cbor(new Map([["displayName", TEXT]])), CBOR), method).toMatchObject(refused("body_must_be_object"));
    }
    expect(await stored("Agent", other.id)).toEqual(row);
  }, 30_000);

  test("a record in each format that Harper reads as a plain object is stored, and so is a list of them", async () => {
    const formats = (record: Record<string, unknown>): Record<string, [body: unknown, type?: string]> => ({
      JSON: [record], CBOR: [cbor(record), CBOR], MessagePack: [msgpack(record), MSGPACK], "a JSON text of any type": [JSON.stringify(record), "*/*"],
      "a form": [new URLSearchParams(Object.entries(record).map(([name, value]) => [name, String(value)])).toString(), "application/x-www-form-urlencoded"],
    });
    for (const [table, field] of [["Memory", "content"], ["Presence", "currentTask"], ["Agent", "displayName"]] as const) {
      const id = idFor(table, owner.id);
      if (table !== "Agent") await seed(table, body(table, id));
      for (const method of table === "Agent" ? ["PATCH"] : ["PUT", "PATCH"]) {
        for (const format of Object.keys(formats({}))) {
          const text = `${method} ${format}`;
          const [sent, type] = formats({ ...body(table, id), [field]: text })[format];
          const answer = await send(owner, method, `/${table}/${id}`, sent, type);
          expect(answer.status, `${method} ${table} ${format}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
          expect((await stored(table, id))![field], `${method} ${table} ${format}`).toBe(text);
        }
      }
    }
    // Harper wraps a type that it does not know: an object with the fields `contentType` and `data`.
    expect((await send(owner, "PATCH", `/Agent/${owner.id}`, "a,b\n1,2\n", "text/csv")).status).toBe(204);
    for (const encode of [(list: unknown[]) => [list], (list: unknown[]) => [cbor(list), CBOR], (list: unknown[]) => [list.map((one) => JSON.stringify(one)).join("\n"), "application/x-ndjson"]] as ((list: unknown[]) => [unknown, string?])[]) {
      const events = [0, 1].map(() => body("OrgEvent", idFor("OrgEvent", owner.id)));
      const answer = await send("admin", "PUT", "/OrgEvent/", ...encode(events));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      for (const { id } of events) expect(await stored("OrgEvent", id as string)).toMatchObject({ summary: "a summary" });
    }
  }, 60_000);

  test("an empty body with `Content-Length: 0` and without a type is not refused for its shape: Harper reads an object with `contentType` and `data`", async () => {
    for (const table of ["Relationship", "Agent"]) {
      const id = idFor(table, owner.id);
      if (table !== "Agent") await seed(table, body(table, id));
      for (const who of [owner, "admin"] as const) expect((await sendNothing(who, "PATCH", `/${table}/${id}`, "0")).status, table).toBe(204);
      const row = await stored(table, id);
      expect(row, table).toMatchObject({ contentType: "application/octet-stream", data: expect.anything() });
      // That object lacks the fields that a new row must have.
      const before = await rows(table);
      for (const [method, path] of [["POST", `/${table}`], ["PUT", `/${table}/${id}`]]) {
        const answer = await sendNothing("admin", method, path, "0");
        expect(answer.status, `${method} ${table}`).toBe(400);
        expect(JSON.stringify(answer.body), `${method} ${table}`).not.toContain("body_must_be_object");
      }
      expect(await rows(table), table).toEqual(before);
    }
  }, 30_000);

  test("a heartbeat without a body, or with one of the empty bodies above, is stored", async () => {
    const heartbeats = Object.entries(empties).map(([name, [sent, type]]) => [name, () => send(owner, "POST", "/Presence", sent, type)] as const);
    for (const [name, beat] of [["no body", () => sendNothing(owner, "POST", "/Presence")] as const, ...heartbeats]) {
      await seed("Presence", body("Presence", owner.id));
      expect((await beat()).status, name).toBe(200);
      expect(await stored("Presence", owner.id)).toMatchObject({ activity: "coding", lastHeartbeatAt: expect.any(Number) });
      expect((await stored("Presence", owner.id))!.lastHeartbeatAt).not.toBe(1_790_000_000_000);
    }
  }, 30_000);
});

describe("what Flair's own clients send is stored", () => {
  /** The write is stored; returns the row. */
  async function written(who: Caller, method: string, table: string, id: string, fields: Record<string, unknown>): Promise<Record<string, any>> {
    const answer = await send(who, method, method === "POST" ? `/${table}` : `/${table}/${encodeURIComponent(id)}`, fields);
    expect([200, 201, 204], `${method} ${table} ${JSON.stringify(fields).slice(0, 200)}: ${answer.status} ${JSON.stringify(answer.body)}`).toContain(answer.status);
    return (await stored(table, id))!;
  }

  for (const [table, { key = "id", verbs = ["POST", "PUT", "PATCH"], writer: who = owner }] of Object.entries(tables)) {
    if (table === "MemoryCandidate") continue; // below: a PUT creates none, and its list is fixed (flair#3666)
    test(`${table}: a body with the right types, the stored row sent back whole, and a list where one is declared`, async () => {
      const id = idFor(table, owner.id);
      if (verbs.includes("PUT")) await written(who, "PUT", table, id, body(table, id));
      if (verbs.includes("POST") && table !== "Message") {
        const posted = table === "Presence" ? id : idFor(table, owner.id);
        await written(who, "POST", table, posted, body(table, posted));
      }
      const row = await stored(table, id);
      expect(row![key]).toBe(id);
      for (const method of verbs.filter((verb) => verb !== "POST")) await written("admin", method, table, id, { ...row, ...(table === "Asset" ? { data: PNG } : {}) });
      const list = Object.keys(schema[table]).find((field) => schema[table][field] === "[String]");
      for (const value of list ? [["m1", "m2"], ["m1", null], [], null] : []) {
        expect((await written("admin", "PATCH", table, id, { [list!]: value }))[list!], list).toEqual(value);
      }
      // A whole number may come as text.
      if (table === "Presence") expect(await written("admin", "PATCH", table, id, { lastHeartbeatAt: "1790000000001" })).toMatchObject({ lastHeartbeatAt: 1_790_000_000_001 });
    }, 60_000);
  }

  test("MemoryCandidate: a body with the right types, with each list, and the stored row sent back whole", async () => {
    const { id: _, ...fields } = body("MemoryCandidate", "posted");
    for (const sourceMemoryIds of [["m1", "m2"], ["m1", null], [], null]) {
      const posted = await send(owner, "POST", "/MemoryCandidate", { ...fields, sourceMemoryIds });
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      const row = await stored("MemoryCandidate", posted.body.id ?? posted.body);
      expect(row).toMatchObject({ ...fields, sourceMemoryIds });
      for (const method of ["PUT", "PATCH"]) expect(await written("admin", method, "MemoryCandidate", row!.id, row!)).toEqual(row!);
    }
  }, 60_000);

  test("Memory: `meta` with an object, a vector or null, metadata as a text, and the fields that the server takes out of the body", async () => {
    const id = idFor("Memory", owner.id);
    const meta = { seq: 1, processUUID: randomUUID(), hook: "stop", nested: [{ tool: "Bash" }, null] };
    const row = await written(owner, "PUT", "Memory", id, {
      ...body("Memory", id), type: "session", durability: "standard", tags: [], meta, metadata: JSON.stringify({ a: 1 }), sessionId: "s1", validTo: null, archived: false,
      hostSource: { v: 1, host: "cursor", kind: "launch", id: "launch-2bbbbbbb" }, dedup: true, dedupThreshold: 0.95, usedMemoryIds: [], claimedClient: "a client", foreignId: "f1", unknownField: { a: [1] },
    });
    expect(row).toMatchObject({ meta, metadata: JSON.stringify({ a: 1 }), tags: [], sessionId: "s1", archived: false });
    for (const field of ["foreignId", "unknownField", "dedup", "hostSource"]) expect(row).not.toHaveProperty(field);
    for (const value of [["a", 1], "a text", 7, null]) expect((await written(owner, "PATCH", "Memory", id, { meta: value })).meta).toEqual(value);
    const vector = Array.from({ length: 768 }, (_, i) => (i % 7 === 0 ? 1 : i / 1000));
    expect((await written("admin", "PUT", "Memory", id, { ...row, embedding: vector, embeddingModel: "a-model" })).embedding).toHaveLength(768);
    await written(owner, "PATCH", "Memory", id, { embedding: null, embeddingModel: null });
  }, 60_000);

  test("a number or null as `confidence`; an undeclared field with an object; the home stamp of an administrator", async () => {
    const id = idFor("Relationship", owner.id);
    for (const confidence of [0.25, 1, null]) expect((await written(owner, "PUT", "Relationship", id, { ...body("Relationship", id), confidence })).confidence).toBe(confidence ?? 1);
    expect(await written(owner, "PATCH", "Relationship", id, { note: { a: [1] } })).toMatchObject({ note: { a: [1] } });
    expect((await send("admin", "PATCH", `/Agent/${owner.id}`, { id: owner.id, originatorInstanceId: "an-instance", flairStampHome: true })).body).not.toMatchObject({ code: "ValidationError" });
  }, 60_000);

  test("a required field that is absent is judged at commit, as before", async () => {
    const { ref: _, ...fields } = body("WorkspaceState", idFor("WorkspaceState", owner.id));
    expect(await send(owner, "PUT", `/WorkspaceState/${fields.id}`, fields)).toMatchObject({ status: 400, body: { code: "ValidationError", detail: [{ path: "ref", code: "required" }] } });
  }, 30_000);

  test("backup, then restore: the deleted memories and the other rows are as they were", async () => {
    const kept = agent("agent-c");
    await insert("Agent", { id: kept.id, name: kept.id, role: "agent", publicKey: kept.publicKey, subjects: ["a"], displayName: null, admin: false });
    for (const fields of [{ meta: { a: { b: [1, null] } }, tags: ["one"], usageCount: 3 }, { summary: null, validFrom: PAST, derivedFrom: [] }, { metadata: "{}", archived: true, archivedAt: PAST, archivedBy: kept.id }]) {
      const id = idFor("Memory", kept.id);
      await written("admin", "PUT", "Memory", id, { ...tables.Memory.body(kept.id, id), ...fields });
    }
    const soul = idFor("Soul", kept.id);
    await written("admin", "PUT", "Soul", soul, tables.Soul.body(kept.id, soul));
    // Without what the server stamps on each write.
    const own = async () => Object.fromEntries(await Promise.all(["Agent", "Memory", "Soul"].map(async (table) =>
      [table, (await rows(table)).filter((row) => row.agentId === kept.id || row.id === kept.id)
        .map(({ updatedAt, provenance, instanceToken, originatorInstanceId, embeddedContentHash, __createdtime__, __updatedtime__, ...row }) => row)] as const)));
    const before = await own();
    expect([before.Agent.length, before.Memory.length, before.Soul.length]).toEqual([1, 3, 1]);

    const [archive, passFile] = [join(tempDir("flair-field-types-"), "archive.json"), join(tempDir("flair-field-types-"), "admin-pass")];
    writeFileSync(passFile, `${harper.admin.password}\n`, { mode: 0o600 });
    const target = ["--url", harper.httpURL, "--admin-pass-file", passFile];
    const backup = await flair("backup", ...target, "--ops-target", harper.opsURL, "--agents", kept.id, "--output", archive);
    expect(backup.code, backup.output).toBe(0);
    await ops({ operation: "delete", table: "Memory", ids: before.Memory.map((row) => row.id) });
    expect((await own()).Memory).toEqual([]);
    const restore = await flair("restore", archive, ...target);
    expect(restore.code, restore.output).toBe(0);
    expect(await own()).toEqual(before);
  }, 240_000);
});
