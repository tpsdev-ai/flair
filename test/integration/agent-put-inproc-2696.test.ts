/**
 * agent-put-inproc-2696.test.ts — flair#2696, against a REAL Harper.
 *
 * An Agent PUT called in-process, the way an embedding application's
 * provisioning code calls it: through Flair's Agent RESOURCE (not the raw
 * table), bound to a trusted internal context (`internalContext()`), as a
 * collection resource with NO URL target. With no URL target, the body `id`
 * names the row the PUT updates (resources/Agent.ts's writeTargetId and
 * resources/originator-instance.ts's resolveStoredRow).
 *
 * The call runs inside the Harper process through the inproc-app fixture
 * (test/fixtures/inproc-app/resources/AgentFleet.js, op `putAgent`), which
 * loads Flair as a sub-component exactly as an embedding app does. Each case
 * reads the committed row through an operations search_by_id in a separate
 * request:
 *   (a) an existing body id: the update lands; the stored createdAt,
 *       publicKey, originatorInstanceId and receiver federation fields
 *       (_originatorInstanceId, _syncedFrom, _syncedAt) are carried although
 *       the body supplies other values; updatedAt is set by the handler, not
 *       taken from the body;
 *   (b) a body id with no stored row: refused with 404
 *       `agent_put_requires_existing`, and no row is written.
 *
 * Build prerequisite: dist/resources/*.js (`bun run build`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { cp, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

const STORED = {
  createdAt: "2026-01-02T03:04:05.000Z",
  publicKey: "stored-inproc-key",
  originatorInstanceId: "inst-home-inproc-2696",
  _originatorInstanceId: "peer-origin-inproc-2696",
  _syncedFrom: "peer-origin-inproc-2696",
  _syncedAt: "2026-01-03T04:05:06.000Z",
};
const BODY_UPDATED_AT = "1999-01-01T00:00:00.000Z";

let harper: HarperInstance;
let appDir = "";

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error(`refusing to run against ${url}`);
    if (u.port === "9925" || u.port === "9926") throw new Error(`refusing to run against ${url}: not this test's own Harper`);
  }
  if (!h.process?.pid) throw new Error(`refusing to run: ${h.httpURL} is not an instance this test started`);
}

const basicAuth = () => "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`);

async function ops(operation: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify(operation),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  expect(res.status, `${operation.operation}: ${text.slice(0, 300)}`).toBe(200);
  return text.length > 0 ? JSON.parse(text) : undefined;
}

async function rowIn(id: string): Promise<any | null> {
  const rows = await ops({ operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["*"] });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

/** Drive the fixture's in-process `putAgent` op; returns its run() envelope. */
async function putInProcess(record: Record<string, unknown>): Promise<{ ok: boolean; status?: number; body?: string; value?: unknown; error?: string }> {
  const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicAuth() },
    body: JSON.stringify({ op: "putAgent", record }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  expect(res.status, `AgentFleet answered ${res.status}: ${text.slice(0, 300)}`).toBe(200);
  return JSON.parse(text);
}

beforeAll(async () => {
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  appDir = mkdtempSync(join(tmpdir(), "flair-2696-inproc-app-"));
  await cp(join(process.cwd(), "test/fixtures/inproc-app"), appDir, { recursive: true });
  await mkdir(join(appDir, "node_modules/@tpsdev-ai"), { recursive: true });
  await symlink(process.cwd(), join(appDir, "node_modules/@tpsdev-ai/flair"), "dir");
  harper = await startHarper({ cwd: appDir, harperBinDir: process.cwd() });
  assertOwnInstance(harper);
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (appDir) rmSync(appDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#2696 — an in-process Agent PUT with no URL target names its row by the body id", () => {
  test("(a) an existing body id: the update lands and the stored fields are carried", async () => {
    const id = `inproc2696-${randomUUID().slice(0, 8)}`;
    await ops({
      operation: "insert", database: "flair", table: "Agent",
      records: [{ id, name: id, role: "agent", admin: false, status: "active", displayName: "stored-name", ...STORED }],
    });
    const before = await rowIn(id);
    for (const [field, value] of Object.entries(STORED)) expect(before?.[field], `seeded ${field}`).toBe(value);
    const startedAt = Date.now();

    const result = await putInProcess({
      id, name: id, role: "agent", status: "active", displayName: "inproc-put",
      // Deliberately different values for every carried field.
      createdAt: "1999-01-01T00:00:00.000Z", publicKey: "client-supplied-key",
      originatorInstanceId: "inst-forged", _originatorInstanceId: "forged", _syncedFrom: "forged", _syncedAt: "1999-01-01T00:00:00.000Z",
      updatedAt: BODY_UPDATED_AT,
    });

    expect(result.ok, `the in-process PUT did not succeed: ${JSON.stringify(result)}`).toBe(true);
    const after = await rowIn(id);
    expect(after?.displayName, "the PUT's displayName was not stored").toBe("inproc-put");
    for (const [field, value] of Object.entries(STORED)) {
      expect(after?.[field], `the PUT replaced the stored ${field}`).toBe(value);
    }
    expect(after?.updatedAt, "updatedAt was taken from the body").not.toBe(BODY_UPDATED_AT);
    expect(Date.parse(after?.updatedAt), "updatedAt was not set by this PUT").toBeGreaterThanOrEqual(startedAt - 5_000);
  }, 60_000);

  test("(b) a body id with no stored row: refused 404 agent_put_requires_existing, and no row is written", async () => {
    const id = `inproc2696-missing-${randomUUID().slice(0, 8)}`;
    expect(await rowIn(id)).toBeNull();

    const result = await putInProcess({
      id, name: id, role: "agent", displayName: "inproc-create", publicKey: "new-key", createdAt: "2026-02-03T04:05:06.000Z",
    });

    expect(result.ok, `the in-process PUT to a missing row succeeded: ${JSON.stringify(result)}`).toBe(false);
    expect(result.status, `the in-process PUT answered ${JSON.stringify(result)}`).toBe(404);
    expect(JSON.parse(String(result.body)).error).toBe("agent_put_requires_existing");
    expect(await rowIn(id), "a refused in-process PUT wrote a row").toBeNull();
  }, 60_000);
});

// flair#2084: the in-process routes into the Agent resource refuse a kind
// that may not act. The facade's raw provisioning call posts the record (400 in
// its unwrapped result); an unbound in-process PUT throws the handler's typed
// refusal, which the fixture's run() surfaces as `statusCode` and `code`.
describe("flair#2084 — the in-process Agent writes refuse a kind that may not act", () => {
  async function facadePut(record: Record<string, unknown>): Promise<{ ok: boolean; value?: any; error?: string }> {
    const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: basicAuth() },
      body: JSON.stringify({ op: "facadeInternalAgentPut", record }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    expect(res.status, `AgentFleet answered ${res.status}: ${text.slice(0, 300)}`).toBe(200);
    return JSON.parse(text);
  }
  const seeded = (id: string, extra: Record<string, unknown> = {}) => ops({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id, name: id, role: "agent", admin: false, status: "active", displayName: "stored", publicKey: `pk-${id}`, createdAt: "2026-01-02T03:04:05.000Z", ...extra }],
  });

  test("internal-agent-put:reject-surface", async () => {
    const id = `inproc2084-facade-r-${randomUUID().slice(0, 8)}`;
    const result = await facadePut({ id, name: id, publicKey: "pending", kind: "surface" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.value?.status, JSON.stringify(result)).toBe(400);
    expect(result.value?.error).toBe("invalid_agent_kind");
    expect(await rowIn(id), "a refused facade put wrote a row").toBeNull();
  }, 60_000);

  test("internal-agent-put:create-agent", async () => {
    const id = `inproc2084-facade-c-${randomUUID().slice(0, 8)}`;
    const result = await facadePut({ id, name: id, publicKey: "pending", kind: "agent" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.value?.error, JSON.stringify(result)).toBeUndefined();
    expect((await rowIn(id))?.kind).toBe("agent");
  }, 60_000);

  test("inproc-agent-put:reject-surface-target", async () => {
    const id = `inproc2084-put-r-${randomUUID().slice(0, 8)}`;
    await seeded(id, { kind: "surface" });
    const result = await putInProcess({ id, name: id, role: "agent", status: "active", displayName: "inproc-put", kind: "human" });
    expect(result.ok, JSON.stringify(result)).toBe(false);
    expect((result as any).statusCode, JSON.stringify(result)).toBe(403);
    expect((result as any).code).toBe("surface_principal_dormant");
    const row = await rowIn(id);
    expect(row?.kind).toBe("surface");
    expect(row?.displayName).toBe("stored");
  }, 60_000);

  test("inproc-agent-put:replace-human", async () => {
    const id = `inproc2084-put-c-${randomUUID().slice(0, 8)}`;
    await seeded(id, { kind: "human" });
    const result = await putInProcess({ id, name: id, role: "agent", status: "active", displayName: "inproc-put", kind: "human" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const row = await rowIn(id);
    expect(row?.kind).toBe("human");
    expect(row?.displayName).toBe("inproc-put");
  }, 60_000);
});

// flair#2084: in-process Agent writes with unusual records. The getter cases
// supply a kind that answers differently on its later reads; the pending-call
// cases change a plain record after the handler is invoked; the shape cases
// supply id and kind as non-enumerable or inherited properties.
describe("flair#2084 — an in-process Agent write checks and writes one kind", () => {
  async function write(body: Record<string, unknown>): Promise<any> {
    const res = await fetch(`${harper.httpURL}/AgentFleet/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: basicAuth() },
      body: JSON.stringify({ op: "agentWriteInput", ...body }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    expect(res.status, `AgentFleet answered ${res.status}: ${text.slice(0, 300)}`).toBe(200);
    return JSON.parse(text);
  }
  const seeded = (id: string) => ops({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id, name: id, role: "agent", admin: false, status: "active", displayName: "stored", publicKey: `pk-${id}`, createdAt: "2026-01-02T03:04:05.000Z" }],
  });
  const fresh = (label: string) => `inproc2084-${label}-${randomUUID().slice(0, 8)}`;

  for (const verb of ["post", "put", "patch"] as const) {
    test(`inproc-agent-${verb}:writes-the-checked-kind`, async () => {
      const id = fresh(`${verb}-snap`);
      if (verb !== "post") await seeded(id);
      const result = await write({ verb, shape: "changing", record: { id, name: id, displayName: "changed", publicKey: "pending" }, first: "agent", later: "surface" });
      const row = await rowIn(id);
      expect(row?.kind, JSON.stringify(result)).toBe("agent");
      expect(row?.displayName).toBe("changed");
    }, 60_000);

    test(`inproc-agent-${verb}:ignores-changes-after-the-call`, async () => {
      const id = fresh(`${verb}-pending`);
      const other = fresh(`${verb}-moved`);
      if (verb !== "post") await seeded(id);
      const result = await write({ verb, shape: "plain", record: { id, name: id, kind: "agent", displayName: "changed", publicKey: "pending" }, after: { id: other, kind: "human" } });
      const row = await rowIn(id);
      expect(row?.kind, JSON.stringify(result)).toBe("agent");
      expect(row?.displayName).toBe("changed");
      expect(await rowIn(other), "the write followed the changed id").toBeNull();
    }, 60_000);

    for (const shape of ["hidden", "inherited"] as const) {
      test(`inproc-agent-${verb}:${shape}-kind-refuse-surface-accept-human`, async () => {
        for (const kind of ["surface", "human"]) {
          const id = fresh(`${verb}-${shape}-${kind}`);
          if (verb !== "post") await seeded(id);
          const result = await write({ verb, shape, record: { id, name: id, kind, displayName: "changed", publicKey: "pending" } });
          const row = await rowIn(id);
          if (kind === "surface") {
            expect(result.ok, JSON.stringify(result)).toBe(false);
            expect(row === null ? null : [row.kind, row.displayName]).toEqual(verb === "post" ? null : [undefined, "stored"]);
          } else {
            expect([row?.kind, row?.displayName], JSON.stringify(result)).toEqual(["human", "changed"]);
          }
        }
      }, 60_000);
    }

    test(`inproc-agent-${verb}:refuse-the-row-of-Agent.get-accept-a-copy`, async () => {
      const id = fresh(`${verb}-row`);
      await seeded(id);
      const before = await rowIn(id);
      const refused = await write({ op: "writeStoredRow", verb, id });
      // Only put() throws its refusal.
      expect([refused.status, refused.thrown === true, refused.body && JSON.parse(refused.body).error], JSON.stringify(refused)).toEqual([400, verb === "put", "body_must_be_object"]);
      expect(await rowIn(id)).toEqual(before);
      // A POST creates a row, so its copy names an id of its own.
      const target = verb === "post" ? fresh("post-copy") : id;
      const copied = await write({ op: "writeStoredRow", verb, id, fields: { id: target, displayName: "copied" } });
      expect(await rowIn(target), JSON.stringify(copied)).toMatchObject({ name: id, status: "active", publicKey: `pk-${id}`, displayName: "copied" });
    }, 60_000);
  }

  test("inproc-agent-writeback:checks-the-kind-it-writes", async () => {
    const id = fresh("wb-snap");
    await seeded(id);
    const result = await write({ verb: "patch", shape: "changing", record: { id, flairPrincipalWriteBack: true, displayName: "written-back" }, first: "surface", later: "agent" });
    expect(result.status, JSON.stringify(result)).toBe(400);
    expect(JSON.parse(result.body).error).toBe("invalid_agent_kind");
    const row = await rowIn(id);
    expect(row?.kind).toBeUndefined();
    expect(row?.displayName).toBe("stored");
  }, 60_000);

  test("inproc-agent-writeback:ignores-changes-after-the-call", async () => {
    const id = fresh("wb-pending");
    await seeded(id);
    const result = await write({ verb: "patch", shape: "plain", record: { id, flairPrincipalWriteBack: true, kind: "agent", displayName: "written-back" }, after: { kind: "human" } });
    const row = await rowIn(id);
    expect(row?.kind, JSON.stringify(result)).toBe("agent");
    expect(row?.displayName).toBe("written-back");
  }, 60_000);
});
