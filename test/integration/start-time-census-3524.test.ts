/**
 * start-time-census-3524.test.ts — flair#3524, real Harper, measurement only.
 *
 * For each place, an OWNED transaction reads a row, is held longer than
 * Harper's timestamp-floor interval (11 s), and another writer commits a newer
 * write to the same row while it is held. After the release this file asserts
 * what is stored: whether the newer write is still there. Every place runs
 * twice, once held 11 s and once with no hold as the control. A place is LOST
 * only when the control keeps the newer write and the held run loses it.
 *
 * No fix is made here. A LOST row's assertion is the behaviour the fix changes
 * and names #3524.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { HarperInstance, startHarper, stopHarper, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { getModelId } from "../../resources/embeddings-provider.ts";

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array; }
function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}
function ed25519Header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}
/** Refuse any target that is not the ephemeral instance this file started. */
function assertOwnInstance(harper: HarperInstance): void {
  const http = new URL(harper.httpURL);
  const ops = new URL(harper.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${harper.httpURL} / ${harper.opsURL} is not an instance this test started`);
  }
}

let harper: HarperInstance;
let pauseDir: string;
const HOLD_MS = 11_000;
const owner = mkAgent("census-owner");
const competing = mkAgent("census-competing");
const admin = mkAgent("census-admin");

async function authSend(agent: TestAgent, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { Authorization: ed25519Header(agent, method, path), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function adminOp(op: Record<string, any>): Promise<Response> {
  return fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: JSON.stringify(op),
  });
}
async function adminFetch(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${harper.httpURL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function seedAgent(agent: TestAgent, role = "agent"): Promise<void> {
  const res = await adminOp({
    operation: "insert", database: "flair", table: "Agent",
    records: [{ id: agent.id, name: agent.id, role, publicKey: agent.publicKey, createdAt: new Date().toISOString() }],
  });
  expect(res.status, `seed agent ${agent.id} returned ${res.status}`).toBe(200);
}
async function insertRow(table: string, row: Record<string, unknown>): Promise<void> {
  const res = await adminOp({ operation: "insert", database: "flair", table, records: [row] });
  expect(res.status, `raw insert into ${table} returned ${res.status}: ${(await res.text()).slice(0, 200)}`).toBe(200);
}
async function readRow(table: string, id: string): Promise<any> {
  const res = await adminOp({
    operation: "search_by_id", database: "flair", table, ids: [id], get_attributes: ["*"],
  });
  const text = await res.text();
  expect(res.status, `read of ${table}/${id} returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  const rows = JSON.parse(text) as any[];
  return Array.isArray(rows) ? rows[0] ?? null : null;
}
async function waitFor(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/**
 * Arm `point`, start `trigger`, run `compete` once the trigger is paused, hold
 * `holdMs` after the competing write, release, and await the trigger.
 */
async function withPaused<T>(point: string, trigger: () => Promise<Response>, compete: () => Promise<T>, holdMs: number) {
  for (const marker of ["claimed", "paused", "go", "released"]) rmSync(join(pauseDir, `${marker}.${point}`), { force: true });
  writeFileSync(join(pauseDir, `arm.${point}`), "");
  const pending = trigger();
  const paused = await waitFor(join(pauseDir, `paused.${point}`), 20_000);
  let competed: T | undefined;
  try {
    if (paused) {
      competed = await compete();
      if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs));
    }
  } finally {
    writeFileSync(join(pauseDir, `go.${point}`), "");
  }
  const response = await pending;
  const released = paused ? readFileSync(join(pauseDir, `released.${point}`), "utf8") : "never paused";
  if (!paused) console.error(`pause ${point} not reached: ${response.status} ${await response.clone().text()}`);
  return { response, competed, released, paused };
}

beforeAll(async () => {
  pauseDir = mkdtempSync(join(tmpdir(), "flair-census-3524-pause-"));
  harper = await startHarper({ serverEnv: { FLAIR_ENABLE_TEST_FAULT_INJECTION: "1", FLAIR_TEST_PAUSE_DIR: pauseDir } });
  assertOwnInstance(harper);
  await seedAgent(owner);
  await seedAgent(competing);
  await seedAgent(admin, "admin");
  const instances = await adminOp({ operation: "sql", sql: "SELECT id FROM flair.Instance" });
  const instanceRows = await instances.json() as any[];
  if (!Array.isArray(instanceRows) || instanceRows.length === 0) {
    await insertRow("Instance", { id: "census-instance", role: "hub", publicKey: "census-instance-pub", createdAt: new Date().toISOString() });
  }
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

/** Log one measurement for the census table. */
function measured(label: string, row: any, field: string, newer: unknown): void {
  console.log(`CENSUS ${JSON.stringify({ label, stored: row === null ? null : row[field], newer, kept: row !== null && row[field] === newer, keys: row ? Object.keys(row) : [] })}`);
}

describe("owner-delete-recheck (MemoryGrant, WorkspaceState)", () => {
  const cases = [
    { name: "MemoryGrant", table: "MemoryGrant", ownerField: "ownerId", point: "grant-delete", seed: (id: string) => ({ id, ownerId: owner.id, granteeId: competing.id, scope: "read", createdAt: "2026-01-01T00:00:00.000Z" }), newer: "write" },
    { name: "WorkspaceState", table: "WorkspaceState", ownerField: "agentId", point: "workspace-delete", seed: (id: string) => ({ id, agentId: owner.id, ref: "main", provider: "github", timestamp: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" }), newer: "newer" },
  ];
  for (const c of cases) {
    for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
      it(`${c.name} ${mode}: is the competing same-owner write still stored?`, async () => {
        const id = `census-${c.table}-${mode}`;
        await insertRow(c.table, c.seed(id));
        const field = c.name === "MemoryGrant" ? "scope" : "ref";
        const { paused, released, competed } = await withPaused(
          c.point,
          () => authSend(owner, "DELETE", `/${c.table}/${id}`),
          () => adminOp({ operation: "update", database: "flair", table: c.table, records: [{ id, [field]: c.newer }] }).then((r) => r.status),
          holdMs,
        );
        expect(competed, "the competing update").toBe(200);
        expect(paused, "the delete pause was reached").toBe(true);
        expect(released).toBe("go");
        const row = await readRow(c.table, id);
        measured(`${c.table}:${c.point}:${mode}`, row, field, c.newer);
        // flair#3524 LOST when held: the delete removes the newer same-owner write.
        if (mode === "control") expect(row?.[field], "control keeps the newer write").toBe(c.newer);
        else expect(row === null || row[field] !== c.newer, "held run loses the newer write").toBe(true);
      }, 90_000);
    }
  }
});

describe("Agent PUT (agent-put-commit)", () => {
  const put = (id: string, displayName: string) => authSend(admin, "PUT", `/Agent/${id}`, { id, name: id, displayName });
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`Agent PUT ${mode}: is the competing same-row write still stored?`, async () => {
      const target = mkAgent(`census-agent-put-${mode}-${randomUUID()}`);
      await insertRow("Agent", {
        id: target.id, name: target.id, role: "agent", admin: false, status: "active",
        displayName: "stored-name", publicKey: target.publicKey, createdAt: "2026-01-02T03:04:05.000Z",
      });
      const newer = `newer-${mode}`;
      const { paused, released, competed } = await withPaused(
        "agent-put-commit",
        () => put(target.id, `put-${mode}`),
        () => adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id: target.id, displayName: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the PUT pause was reached").toBe(true);
      expect(released).toBe("go");
      const row = await readRow("Agent", target.id);
      measured(`Agent:agent-put-commit:${mode}`, row, "displayName", newer);
      // flair#3524 LOST when held: the full PUT reverts the newer write.
      if (mode === "control") expect(row?.displayName).toBe(newer);
      else expect(row?.displayName).not.toBe(newer);
    }, 90_000);
  }
});

describe("usage-contribution-claim (ledger row)", () => {
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`usage-contribution-claim ${mode}: is the competing ledger write still stored?`, async () => {
      const memoryId = `census-usage-${mode}`;
      const ledgerId = `${owner.id}:${memoryId}`;
      await insertRow("Memory", {
        id: memoryId, agentId: owner.id, content: "usage census body, long enough for the gate.", contentHash: memoryId,
        visibility: "shared", archived: false, instanceToken: randomUUID(), usageCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z", embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId(),
      });
      const newer = `newer-${mode}`;
      const { paused, released, competed } = await withPaused(
        "usage-contribution-claim",
        () => authSend(owner, "POST", "/RecordUsage", { memoryIds: [memoryId] }),
        () => adminOp({ operation: "insert", database: "flair", table: "MemoryUsage", records: [{ id: ledgerId, agentId: owner.id, memoryId, createdAt: new Date().toISOString(), attribution: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the contribution pause was reached").toBe(true);
      expect(released).toBe("go");
      const row = await readRow("MemoryUsage", ledgerId);
      console.log(`CENSUS-ROW usage ${JSON.stringify(row)}`);
      measured(`usage-recording:usage-contribution-claim:${mode}`, row, "attribution", newer);
      // flair#3524 LOST when held: the ledger put replaces the newer write.
      if (mode === "control") expect(row?.attribution).toBe(newer);
      else expect(row?.attribution).not.toBe(newer);
    }, 90_000);
  }
});

describe("OrgEvent _store (org-event-write-commit)", () => {
  for (const verb of ["PUT", "PATCH"] as const) {
    for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
      it(`OrgEvent ${verb} ${mode}: is the competing event write still stored?`, async () => {
        const id = `census-event-${verb}-${mode}`;
        await insertRow("OrgEvent", {
          id, authorId: admin.id, kind: "status", summary: "stored", createdAt: "2026-01-01T00:00:00.000Z",
        });
        const newer = `newer-${verb}-${mode}`;
        const { paused, released, competed } = await withPaused(
          "org-event-write-commit",
          () => authSend(admin, verb, `/OrgEvent/${id}`, verb === "PATCH" ? { summary: `put-${mode}` } : { id, authorId: admin.id, kind: "status", summary: `put-${mode}` }),
          () => adminOp({ operation: "update", database: "flair", table: "OrgEvent", records: [{ id, summary: newer }] }).then((r) => r.status),
          holdMs,
        );
        expect(competed).toBe(200);
        expect(paused, "the OrgEvent write pause was reached").toBe(true);
        expect(released).toBe("go");
        const row = await readRow("OrgEvent", id);
        measured(`OrgEvent:org-event-write-commit:${verb}:${mode}`, row, "summary", newer);
        // KEPT: the in-transaction committed-row comparison refuses an overwrite.
        expect(row?.summary).toBe(newer);
      }, 90_000);
    }
  }
});

describe("OrgEvent delete (org-event-delete-read)", () => {
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`OrgEvent DELETE ${mode}: is the competing event write still stored?`, async () => {
      const id = `census-event-del-${mode}`;
      await insertRow("OrgEvent", {
        id, authorId: admin.id, kind: "status", summary: "stored", createdAt: "2026-01-01T00:00:00.000Z",
      });
      const newer = `newer-del-${mode}`;
      const { paused, released, competed } = await withPaused(
        "org-event-delete-read",
        () => authSend(admin, "DELETE", `/OrgEvent/${id}`),
        () => adminOp({ operation: "update", database: "flair", table: "OrgEvent", records: [{ id, summary: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the OrgEvent delete pause was reached").toBe(true);
      expect(released).toBe("go");
      const row = await readRow("OrgEvent", id);
      measured(`OrgEvent:org-event-delete-read:${mode}`, row, "summary", newer);
      // KEPT: the delete compares the committed row and aborts.
      expect(row?.summary).toBe(newer);
    }, 90_000);
  }
});

describe("MemoryMaintenance expiry and archive (maintenance-expiry, maintenance-archive)", () => {
  const PAST = "2020-01-01T00:00:00.000Z";
  for (const [name, point, shape] of [
    ["expiry", "maintenance-expiry", (id: string) => ({ id, agentId: id, content: "stored", contentHash: id, visibility: "shared", durability: "ephemeral", expiresAt: PAST, createdAt: PAST, archived: false, instanceToken: randomUUID(), embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId() })],
    ["archive", "maintenance-archive", (id: string) => ({ id, agentId: id, content: "stored", contentHash: id, visibility: "shared", durability: "standard", validTo: PAST, createdAt: PAST, archived: false, instanceToken: randomUUID(), embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId() })],
  ] as const) {
    for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
      it(`${name} ${mode}: is the competing Memory write still stored?`, async () => {
        const id = `census-${name}-${mode}`;
        await insertRow("Memory", shape(id));
        const newer = `newer-${name}-${mode}`;
        const { paused, released, competed } = await withPaused(
          point,
          () => adminFetch("POST", "/MemoryMaintenance", { agentId: id }),
          () => adminOp({ operation: "update", database: "flair", table: "Memory", records: [{ id, content: newer }] }).then((r) => r.status),
          holdMs,
        );
        expect(competed).toBe(200);
        expect(paused, "the maintenance pause was reached").toBe(true);
        expect(released).toBe("go");
        const row = await readRow("Memory", id);
        measured(`MemoryMaintenance:${point}:${mode}`, row, "content", newer);
        // KEPT: the confirmation read sees the newer write and skips.
        expect(row?.content).toBe(newer);
      }, 90_000);
    }
  }
});

describe("AgentKeyRegister commit gap (agent-key-register-commit)", () => {
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`AgentKeyRegister ${mode}: is the competing newer key write still stored?`, async () => {
      const id = `census-akr-${mode}`;
      const registrationKey = Buffer.from(nacl.sign.keyPair().publicKey).toString("base64url");
      await insertRow("Agent", { id, name: id, role: "agent", status: "active", publicKey: "pending", createdAt: "2026-01-01T00:00:00.000Z" });
      const newer = `census-key-${mode}`;
      const { paused, released, competed } = await withPaused(
        "agent-key-register-commit",
        () => adminFetch("POST", "/AgentKeyRegister", { agentId: id, publicKey: registrationKey }),
        async () => {
          const committed = await readRow("Agent", id);
          const res = await adminOp({ operation: "put", database: "flair", table: "Agent", records: [{ ...committed, publicKey: newer }] });
          return res.status;
        },
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the registration commit pause was reached").toBe(true);
      expect(released).toBe("go");
      const row = await readRow("Agent", id);
      measured(`AgentKeyRegister:agent-key-register-commit:${mode}`, row, "publicKey", newer);
      // KEPT: the newer key write survives; the registration reports unconfirmed.
      expect(row?.publicKey).toBe(newer);
    }, 90_000);
  }
});

describe("MemoryPurge (memory-purge-staged)", () => {
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`MemoryPurge ${mode}: is the competing Memory write still stored?`, async () => {
      const id = `census-purge-${mode}`;
      await insertRow("Memory", {
        id, agentId: owner.id, content: "stored", contentHash: id, visibility: "shared", archived: false,
        instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z", embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId(),
      });
      const newer = `newer-purge-${mode}`;
      const { paused, released, competed } = await withPaused(
        "memory-purge-staged",
        () => adminFetch("POST", "/MemoryPurge", { ids: [id] }),
        () => adminOp({ operation: "update", database: "flair", table: "Memory", records: [{ id, content: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the purge pause was reached").toBe(true);
      expect(released).toBe("go");
      const row = await readRow("Memory", id);
      measured(`MemoryPurge:memory-purge-staged:${mode}`, row, "content", newer);
      // KEPT: the purge's post-commit read finds the row and reports it still stored.
      expect(row?.content).toBe(newer);
    }, 90_000);
  }
});

describe("Agent home stamp and principal write-back", () => {
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`agent-home-stamp ${mode}: is the competing updatedAt still stored?`, async () => {
      const id = `census-home-${mode}`;
      await insertRow("Agent", { id, name: id, role: "agent", status: "active", publicKey: `pk-home-${mode}`, createdAt: "2026-01-01T00:00:00.000Z" });
      const newer = `newer-updated-${mode}`;
      const { paused, released, competed } = await withPaused(
        "agent-home-stamp",
        () => authSend(admin, "PATCH", `/Agent/${id}`, { id, flairStampHome: true }),
        () => adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id, updatedAt: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the home-stamp pause was reached").toBe(true);
      expect(released).toBe("go");
      const row = await readRow("Agent", id);
      measured(`Agent:agent-home-stamp:${mode}`, row, "updatedAt", newer);
      // flair#3524 LOST when held: the stamp overwrites the newer updatedAt.
      if (mode === "control") expect(row?.updatedAt).toBe(newer);
      else expect(row?.updatedAt).not.toBe(newer);
    }, 90_000);

    it(`agent-principal-write-back ${mode}: is the competing displayName still stored?`, async () => {
      const id = `census-wb-${mode}`;
      await insertRow("Agent", { id, name: id, role: "agent", status: "active", publicKey: `pk-wb-${mode}`, displayName: "stored", createdAt: "2026-01-01T00:00:00.000Z" });
      const newer = `newer-wb-${mode}`;
      const { paused, released, competed } = await withPaused(
        "agent-principal-write-back",
        () => authSend(admin, "PATCH", `/Agent/${id}`, { flairPrincipalWriteBack: true, displayName: `writeback-${mode}` }),
        () => adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id, displayName: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the principal write-back pause was reached").toBe(true);
      expect(released).toBe("go");
      const row = await readRow("Agent", id);
      measured(`Agent:agent-principal-write-back:${mode}`, row, "displayName", newer);
      // flair#3524 LOST when held: the write-back overwrites the newer displayName.
      if (mode === "control") expect(row?.displayName).toBe(newer);
      else expect(row?.displayName).not.toBe(newer);
    }, 90_000);
  }
});

describe("memory-write-transaction (memory-locked-staged, via MemoryArchive)", () => {
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`MemoryArchive basement ${mode}: is the competing Memory write still stored?`, async () => {
      const id = `census-locked-${mode}`;
      await insertRow("Memory", {
        id, agentId: owner.id, content: "stored", contentHash: id, visibility: "shared", archived: false,
        instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z", embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId(),
      });
      const newer = `newer-locked-${mode}`;
      const { paused, released, competed } = await withPaused(
        "memory-locked-staged",
        () => authSend(owner, "POST", "/MemoryArchive", { id, action: "basement" }),
        () => adminOp({ operation: "update", database: "flair", table: "Memory", records: [{ id, content: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the locked write pause was reached").toBe(true);
      expect(released).toBe("go");
      const row = await readRow("Memory", id);
      measured(`memory-write-transaction:memory-locked-staged:${mode}`, row, "content", newer);
      // KEPT: the checked put's post-commit confirmation keeps the newer write.
      expect(row?.content).toBe(newer);
    }, 90_000);
  }
});

async function readPointer(memoryId: string): Promise<any> {
  const res = await adminOp({
    operation: "search_by_value", database: "flair", table: "MemoryHostSource",
    search_attribute: "memoryId", search_type: "equals", search_value: memoryId, get_attributes: ["*"],
  });
  const text = await res.text();
  expect(res.status, `pointer read returned ${res.status}: ${text.slice(0, 200)}`).toBe(200);
  return (JSON.parse(text) as any[])[0] ?? null;
}

describe("MemoryPurge pointer delete (memory-purge-pointer-staged)", () => {
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`pointer delete ${mode}: is the competing pointer write still stored?`, async () => {
      const id = `census-ptr-${mode}`;
      await insertRow("Memory", {
        id, agentId: id, content: "stored", contentHash: id, visibility: "shared", archived: false,
        instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z", embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId(),
      });
      await insertRow("MemoryHostSource", {
        memoryId: id, hostSource: JSON.stringify({ id: "source-a" }), scopeAtWrite: null,
        authorId: id, memoryInstanceToken: randomUUID(), receivedAt: new Date().toISOString(),
      });
      const newer = JSON.stringify({ id: `newer-${mode}` });
      const { paused, released, competed } = await withPaused(
        "memory-purge-pointer-staged",
        () => adminFetch("POST", "/MemoryPurge", { ids: [id] }),
        () => adminOp({ operation: "update", database: "flair", table: "MemoryHostSource", records: [{ memoryId: id, hostSource: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the pointer delete pause was reached").toBe(true);
      expect(released).toBe("go");
      const pointer = await readPointer(id);
      measured(`MemoryPurge:memory-purge-pointer-staged:${mode}`, pointer, "hostSource", newer);
      // flair#3524 LOST when held: the pointer delete removes the newer pointer write.
      if (mode === "control") expect(pointer?.hostSource).toBe(newer);
      else expect(pointer?.hostSource).not.toBe(newer);
    }, 90_000);
  }
});

describe("MemoryMaintenance orphan sweep (maintenance-orphan)", () => {
  for (const [mode, holdMs] of [["control", 0], ["held", HOLD_MS]] as const) {
    it(`orphan ${mode}: is the competing pointer write still stored?`, async () => {
      const id = `census-orphan-${mode}`;
      await insertRow("Memory", {
        id, agentId: id, content: "stored", contentHash: id, visibility: "shared", archived: true,
        instanceToken: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z", embedding: [0.1, 0.1, 0.1], embeddingModel: getModelId(),
      });
      await insertRow("MemoryHostSource", {
        memoryId: id, hostSource: JSON.stringify({ id: "source-a" }), scopeAtWrite: null,
        authorId: id, memoryInstanceToken: randomUUID(), receivedAt: new Date().toISOString(),
      });
      const newer = JSON.stringify({ id: `newer-orphan-${mode}` });
      const { paused, released, competed } = await withPaused(
        "maintenance-orphan",
        () => adminFetch("POST", "/MemoryMaintenance", { agentId: id }),
        () => adminOp({ operation: "update", database: "flair", table: "MemoryHostSource", records: [{ memoryId: id, hostSource: newer }] }).then((r) => r.status),
        holdMs,
      );
      expect(competed).toBe(200);
      expect(paused, "the orphan pause was reached").toBe(true);
      expect(released).toBe("go");
      const pointer = await readPointer(id);
      measured(`MemoryMaintenance:maintenance-orphan:${mode}`, pointer, "hostSource", newer);
      // KEPT: the confirmation read sees the newer pointer and skips the delete.
      expect(pointer?.hostSource).toBe(newer);
    }, 90_000);
  }
});
