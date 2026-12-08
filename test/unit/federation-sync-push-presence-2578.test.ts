/**
 * federation-sync-push-presence-2578.test.ts — flair#2578 slice 2, the Presence
 * SENDER driven through the real push path (runFederationSyncOnce) with the
 * network mocked.
 *
 * The real end-to-end case (a real sender against a real Harper receiver) is in
 * test/integration/federation-presence-send-2578.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, beforeEach } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import { verifyBodySignature } from "../../resources/federation-crypto";
import { reconstructRecordVerifyBody } from "../../resources/federation-classify";
import { validatePresenceReceipt } from "../../resources/presence-receipt";
import { keystore } from "../../src/keystore";
import { resolveHome } from "../../src/lib/home";
import { PRESENCE_SEND_FLAG_ENV } from "../../src/federation/presence-send";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";

// A Basic or Bearer header leaves only through the credential guard (flair#3232):
// these in-process tests prove each loopback instance on a simulated listener table.
let restoreGuards = (): void => {};
beforeEach(() => { restoreGuards = simulateProvableInstances(); });
afterEach(() => restoreGuards());

const origFetch = globalThis.fetch;
const testKp = nacl.sign.keyPair();
const publicKeyB64url = Buffer.from(testKp.publicKey).toString("base64url");
const SINCE = "2025-01-01T00:00:00.000Z";
const INSTANCE_ID = `test-fed-pres-s2-${randomUUID().slice(0, 8)}`;
const HUB = "hub-1";

function res(ok: boolean, status: number, body: any) {
  return {
    ok,
    status,
    headers: { get: (name: string) => (name === "content-length" ? String(JSON.stringify(body).length) : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe("federation sync push — Presence sender (flair#2578 slice 2)", () => {
  let captured: Array<{ url: string; body?: any; method?: string }> = [];
  let presenceRows: any[] = [];
  let syncStatus = 200;
  let syncRefused: Array<{ table: string; id: string; reason: string }> = [];
  let syncIndeterminate: Array<{ table: string; id: string }> = [];
  let syncResponse: Record<string, unknown> | undefined;
  let genericRows: any[] = [];

  beforeAll(() => keystore.setPrivateKeySeed(INSTANCE_ID, testKp.secretKey.slice(0, 32)));
  afterAll(() => {
    const keyFile = join(homedir(), ".flair", "keys", `${INSTANCE_ID}.key`);
    if (existsSync(keyFile)) rmSync(keyFile, { force: true });
  });
  afterEach(() => {
    globalThis.fetch = origFetch;
    delete process.env[PRESENCE_SEND_FLAG_ENV];
  });

  function installMock(opts: { presenceLastSyncAt?: string } = {}) {
    captured = [];
    presenceRows = [];
    syncStatus = 200;
    syncRefused = [];
    syncIndeterminate = [];
    syncResponse = undefined;
    genericRows = [];
    const retryRows = new Map<string, any>();
    globalThis.fetch = mock(async (urlInput: string | URL | Request, init?: RequestInit) => {
      const url = typeof urlInput === "string" ? urlInput : urlInput.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      captured.push({ url, body, method });

      if (method === "GET" && url.includes("/FederationPeers")) {
        return res(true, 200, {
          peers: [{ id: HUB, role: "hub", status: "connected", endpoint: "http://hub:9926", lastSyncAt: SINCE, presenceLastSyncAt: opts.presenceLastSyncAt }],
        });
      }
      if (method === "GET" && url.includes("/FederationInstance")) {
        return res(true, 200, { id: INSTANCE_ID, publicKey: publicKeyB64url, role: "spoke" });
      }
      if (body?.operation === "search_by_conditions") {
        if (body.table === "FederationRetry") {
          return res(true, 200, [...retryRows.values()].filter((row) => row.state === "pending" && row.peerId === HUB && row.table === "Memory"));
        }
        return res(true, 200, body.conditions[0].search_type === "greater_than" ? genericRows : []);
      }
      if (body?.operation === "search_by_hash" && body.table === "FederationRetry") {
        const hashes: string[] = body.hash_values ?? [];
        return res(true, 200, hashes.map((id) => retryRows.get(id)).filter(Boolean));
      }
      if (body?.operation === "sql") return res(true, 200, presenceRows);
      if (body?.operation === "search_by_value") return res(true, 200, []);
      if (body?.operation === "update" || body?.operation === "upsert") {
        if (body.table === "FederationRetry") {
          for (const row of body.records ?? []) retryRows.set(row.id, { ...retryRows.get(row.id), ...row });
          return res(true, 200, { update_hashes: (body.records ?? []).map((r: any) => r.id) });
        }
        return res(true, 200, { update_hashes: [body.records?.[0]?.id].filter(Boolean) });
      }
      if (method === "POST" && url.includes("/FederationSync")) {
        if (syncStatus !== 200) return res(false, syncStatus, { error: "refused" });
        const records = body?.records ?? [];
        return res(true, 200, syncResponse ?? {
          merged: records.length - syncRefused.length - syncIndeterminate.length,
          skipped: syncRefused.length,
          refused: syncRefused,
          indeterminate: syncIndeterminate,
          total: records.length,
        });
      }
      throw new Error(`Unexpected fetch call: ${method} ${url} body=${JSON.stringify(body)}`);
    }) as any;
  }

  async function run() {
    const { runFederationSyncOnce } = await import("../../src/cli");
    return runFederationSyncOnce({ adminPass: "test-admin-pass", opsPort: "9100" });
  }

  const pushed = () => {
    const out: any[] = [];
    for (const c of captured) if (c.url.includes("/FederationSync") && c.method === "POST") out.push(...(c.body?.records ?? []));
    return out;
  };
  const presenceRecords = () => pushed().filter((r) => r.table === "Presence");
  const presenceUpdates = () =>
    captured.filter((c) => c.body?.operation === "update" && c.body?.records?.[0]?.presenceLastSyncAt !== undefined);

  const homeRow = (over: Record<string, unknown> = {}) => ({
    agentId: "agent-a",
    lastHeartbeatAt: Date.now(),
    activity: "coding",
    originatorInstanceId: INSTANCE_ID,
    ...over,
  });

  for (const table of ["Memory", "Soul", "Agent", "Relationship", "Presence"]) {
    it(`flair#2667: ${table} sender rejects merged + skipped above the batch size and preserves its cursor`, async () => {
      installMock({ presenceLastSyncAt: SINCE });
      syncResponse = { merged: 3, skipped: 3 };
      if (table === "Presence") {
        process.env[PRESENCE_SEND_FLAG_ENV] = "1";
        presenceRows = ["agent-a", "agent-b", "agent-c"].map((agentId) => homeRow({ agentId }));
      } else {
        genericRows = ["a", "b", "c"].map((id) => ({ id, updatedAt: new Date().toISOString() }));
        const fetchMock = globalThis.fetch;
        globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
          const body = init?.body ? JSON.parse(String(init.body)) : undefined;
          if (body?.operation === "search_by_conditions" && body.table !== table) return res(true, 200, []);
          return fetchMock(url, init);
        }) as any;
      }
      const result = await run();
      expect(pushed().map((record) => record.table)).toEqual([table, table, table]);
      expect(result.error?.message).toBe(
        `Sync batch failed: invalid response (HTTP 200, ${table}: merged 3 + skipped 3 exceeds 3 records offered)`,
      );
      expect(result.pushed).toBe(0);
      expect(result.skipped).toBe(0);
      const cursor = table === "Presence" ? "presenceLastSyncAt" : "lastSyncAt";
      expect(captured.filter((call) =>
        ["update", "upsert"].includes(call.body?.operation) &&
        call.body?.table === "Peer" &&
        call.body?.records?.some((record: any) => record[cursor] !== undefined),
      )).toEqual([]);
    });
  }

  it("flag OFF: sends nothing and never scans the Presence table", async () => {
    installMock();
    presenceRows = [homeRow()];
    const result = await run();
    expect(result.error).toBeUndefined();
    expect(presenceRecords()).toEqual([]);
    expect(captured.some((c) => c.body?.operation === "sql")).toBe(false);
    expect(presenceUpdates()).toEqual([]);
  });

  for (const table of ["Soul", "Agent", "Relationship"]) {
    it(`flag OFF: accepts legacy merged/skipped counts without refusal lists for ${table}`, async () => {
      installMock();
      genericRows = [{ id: "legacy-a", updatedAt: new Date().toISOString() }];
      syncResponse = { merged: 0, skipped: 1 };
      // Offer a row only for this table.
      const fetchMock = globalThis.fetch;
      globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (body?.operation === "search_by_conditions" && body.table !== table) return res(true, 200, []);
        return fetchMock(url, init);
      }) as any;
      const result = await run();
      expect(result.error).toBeUndefined();
      expect(result.pushed).toBe(0);
      expect(result.skipped).toBe(1);
      expect(pushed().map((record) => record.table)).toEqual([table]);
      expect(presenceUpdates()).toEqual([]);
      expect(captured.some((call) => call.body?.operation === "sql")).toBe(false);
    });
  }

  it("flag OFF: a Memory counts-only response is rejected and does not advance its cursor", async () => {
    installMock();
    genericRows = [{ id: "legacy-a", updatedAt: new Date().toISOString() }];
    syncResponse = { merged: 0, skipped: 1 };
    const fetchMock = globalThis.fetch;
    globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body?.operation === "search_by_conditions" && body.table !== "Memory") return res(true, 200, []);
      return fetchMock(url, init);
    }) as any;
    const result = await run();
    expect(result.error?.message).toContain("outcomes do not account");
    expect(result.pushed).toBe(0);
    expect(result.skipped).toBe(0);
    expect(pushed().map((record) => record.table)).toEqual(["Memory"]);
    expect(captured.filter((call) =>
      ["update", "upsert"].includes(call.body?.operation) &&
      call.body?.table === "Peer" &&
      call.body?.records?.some((record: any) => record.lastSyncAt !== undefined),
    )).toEqual([]);
  });

  it("flag ON: a home row is pushed as a signed v:2 Presence record keyed on agentId", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock();
    presenceRows = [homeRow()];
    const result = await run();
    expect(result.error).toBeUndefined();

    const records = presenceRecords();
    expect(records.length).toBe(1);
    const record = records[0];
    expect(record.id).toBe("agent-a");
    expect(record.data.id).toBe("agent-a");
    expect(record.data.agentId).toBe("agent-a");
    expect(record.originatorInstanceId).toBe(INSTANCE_ID);
    expect(record.v).toBe(2);
    expect(typeof record.signature).toBe("string");
    expect(verifyBodySignature(reconstructRecordVerifyBody(record, INSTANCE_ID), publicKeyB64url)).toBe(true);
  });

  it("flag ON: string and bigint timestamps reach the receiver validator as numbers", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock();
    const heartbeat = Date.now() - 1000;
    presenceRows = [String(heartbeat), BigInt(heartbeat)].map((stamp, index) => homeRow({
      agentId: `agent-${index}`, lastHeartbeatAt: stamp, activityUpdatedAt: stamp, receivedAt: stamp,
    }));
    const result = await run();
    expect(result.error).toBeUndefined();
    const records = presenceRecords();
    expect(records).toHaveLength(2);
    for (const record of records) {
      expect(record.data.lastHeartbeatAt).toBe(heartbeat);
      expect(record.data.activityUpdatedAt).toBe(heartbeat);
      expect(record.data.receivedAt).toBe(heartbeat);
      expect(validatePresenceReceipt(record.id, record.data, Date.now(), INSTANCE_ID).ok).toBe(true);
    }
    expect(presenceUpdates()[0].body.records[0].presenceLastSyncAt).toBe(new Date(heartbeat).toISOString());
  });

  it("flag ON: unusable timestamps are excluded from the batch and watermark", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock();
    const heartbeat = Date.now() - 1000;
    presenceRows = [homeRow({ lastHeartbeatAt: heartbeat })];
    for (const field of ["lastHeartbeatAt", "activityUpdatedAt", "receivedAt"]) {
      presenceRows.push(homeRow({ agentId: field, lastHeartbeatAt: heartbeat + 500, activityUpdatedAt: heartbeat + 500, [field]: "invalid" }));
    }
    const result = await run();
    expect(result.error).toBeUndefined();
    expect(presenceRecords().map((record) => record.id)).toEqual(["agent-a"]);
    expect(presenceUpdates()[0].body.records[0].presenceLastSyncAt).toBe(new Date(heartbeat).toISOString());
  });

  for (const stamp of [10n ** 16n, Number.MAX_VALUE]) {
    it(`flag ON: an out-of-range ${typeof stamp} cursor is skipped without advancing the watermark`, async () => {
      process.env[PRESENCE_SEND_FLAG_ENV] = "1";
      installMock({ presenceLastSyncAt: SINCE });
      const heartbeat = Date.now() - 1000;
      const invalidRows = [
        homeRow({ agentId: "bad-heartbeat", lastHeartbeatAt: stamp }),
        homeRow({ agentId: "bad-activity", activityUpdatedAt: stamp }),
      ];
      presenceRows = [invalidRows[0], homeRow({ lastHeartbeatAt: heartbeat }), invalidRows[1]];
      const result = await run();
      expect(result.error).toBeUndefined();
      expect(presenceRecords().map((record) => record.id)).toEqual(["agent-a"]);
      const saved = presenceUpdates()[0].body.records[0].presenceLastSyncAt;
      expect(saved).toBe(new Date(heartbeat).toISOString());

      installMock({ presenceLastSyncAt: saved });
      presenceRows = invalidRows;
      const next = await run();
      expect(next.error).toBeUndefined();
      expect(presenceRecords()).toEqual([]);
      expect(presenceUpdates()).toEqual([]);
    });
  }

  it("flag ON: a non-home row is never pushed", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock();
    presenceRows = [homeRow({ agentId: "agent-x", originatorInstanceId: "flair_other" }), homeRow({ originatorInstanceId: null })];
    const result = await run();
    expect(result.error).toBeUndefined();
    expect(presenceRecords()).toEqual([]);
  });

  it("flag ON: an unchanged row far below the re-scan overlap is not re-sent", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    const watermark = Date.now();
    // 60 s behind the watermark: outside the 30 s re-scan overlap.
    installMock({ presenceLastSyncAt: new Date(watermark).toISOString() });
    presenceRows = [homeRow({ lastHeartbeatAt: watermark - 60_000 })];
    const result = await run();
    expect(result.error).toBeUndefined();
    expect(presenceRecords()).toEqual([]);
    expect(presenceUpdates()).toEqual([]);
  });

  it("flag ON: a row below the watermark but inside the overlap is re-offered (F2)", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    const h1 = Date.now() - 5_000;
    installMock({ presenceLastSyncAt: SINCE });
    presenceRows = [homeRow({ agentId: "agent-a", lastHeartbeatAt: h1 })];
    const r1 = await run();
    expect(r1.error).toBeUndefined();
    const updates1 = presenceUpdates();
    expect(updates1.length).toBe(1);

    const h2 = h1 - 1_000;
    installMock({ presenceLastSyncAt: updates1[0].body.records[0].presenceLastSyncAt });
    presenceRows = [homeRow({ agentId: "agent-a", lastHeartbeatAt: h1 }), homeRow({ agentId: "agent-b", lastHeartbeatAt: h2 })];
    const r2 = await run();
    expect(r2.error).toBeUndefined();
    expect(presenceRecords().map((r) => r.id)).toContain("agent-b");
  });

  it("flag ON: a retryable refusal caps the watermark update and re-offers the row (F1)", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    const hb = Date.now();
    installMock({ presenceLastSyncAt: SINCE });
    syncRefused = [{ table: "Presence", id: "agent-a", reason: "presence_agent_not_replicated" }];
    presenceRows = [homeRow({ agentId: "agent-a", lastHeartbeatAt: hb })];
    const r1 = await run();
    expect(r1.error).toBeUndefined();
    expect(presenceRecords().map((r) => r.id)).toEqual(["agent-a"]);
    const updates1 = presenceUpdates();
    expect(updates1.length).toBe(1);
    const saved = Date.parse(updates1[0].body.records[0].presenceLastSyncAt);
    expect(Number.isFinite(saved)).toBe(true);
    expect(saved).toBeLessThan(hb);

    installMock({ presenceLastSyncAt: updates1[0].body.records[0].presenceLastSyncAt });
    presenceRows = [homeRow({ agentId: "agent-a", lastHeartbeatAt: hb })];
    const r2 = await run();
    expect(r2.error).toBeUndefined();
    expect(presenceRecords().map((r) => r.id)).toEqual(["agent-a"]);
  });

  it("flag ON: confirmed cursors set the watermark update", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    const oldest = Date.now() - 5_000;
    const newest = Date.now();
    installMock({ presenceLastSyncAt: SINCE });
    presenceRows = [homeRow({ agentId: "agent-a", lastHeartbeatAt: oldest }), homeRow({ agentId: "agent-b", lastHeartbeatAt: newest })];
    const result = await run();
    expect(result.error).toBeUndefined();

    const updates = presenceUpdates();
    expect(updates.length).toBe(1);
    expect(updates[0].body.records[0].id).toBe(HUB);
    expect(updates[0].body.records[0].presenceLastSyncAt).toBe(new Date(newest).toISOString());
  });

  it("flag ON: a far-future row is not sent, and the watermark never passes the scan time", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock({ presenceLastSyncAt: SINCE });
    const now = Date.now();
    const farFuture = now + 1e9; // far beyond the receiver's 5-minute future allowance
    const normal = now - 1_000;
    presenceRows = [
      homeRow({ agentId: "agent-future", lastHeartbeatAt: farFuture }),
      homeRow({ agentId: "agent-normal", lastHeartbeatAt: normal }),
    ];
    const result = await run();
    const scanAfter = Date.now();
    expect(result.error).toBeUndefined();

    // The far-future row is left out of the batch entirely.
    expect(presenceRecords().map((r) => r.id)).toEqual(["agent-normal"]);
    const updates = presenceUpdates();
    expect(updates.length).toBe(1);
    const saved = Date.parse(updates[0].body.records[0].presenceLastSyncAt);
    expect(Number.isFinite(saved)).toBe(true);
    expect(saved).toBeLessThanOrEqual(scanAfter);
    expect(saved).toBe(normal);

    installMock({ presenceLastSyncAt: updates[0].body.records[0].presenceLastSyncAt });
    const movedForward = now + 60_000;
    presenceRows = [
      homeRow({ agentId: "agent-future", lastHeartbeatAt: farFuture }),
      homeRow({ agentId: "agent-normal", lastHeartbeatAt: movedForward }),
    ];
    const result2 = await run();
    const scanAfter2 = Date.now();
    expect(result2.error).toBeUndefined();
    expect(presenceRecords().map((r) => r.id)).toEqual(["agent-normal"]);

    const updates2 = presenceUpdates();
    expect(updates2.length).toBe(1);
    const saved2 = Date.parse(updates2[0].body.records[0].presenceLastSyncAt);
    expect(Number.isFinite(saved2)).toBe(true);
    expect(saved2).toBeLessThanOrEqual(scanAfter2);
    expect(saved2).toBeLessThan(movedForward);
  });

  it("flag ON: a below-size sum with an indeterminate outcome passes Presence accounting and caps the watermark (B1)", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    const hb = Date.now();
    installMock({ presenceLastSyncAt: SINCE });
    syncIndeterminate = [{ table: "Presence", id: "agent-a" }];
    presenceRows = [homeRow({ agentId: "agent-a", lastHeartbeatAt: hb })];
    const r1 = await run();
    expect(r1.error).toBeUndefined();
    expect(presenceRecords().map((r) => r.id)).toEqual(["agent-a"]);
    const updates1 = presenceUpdates();
    expect(updates1.length).toBe(1);
    const saved = Date.parse(updates1[0].body.records[0].presenceLastSyncAt);
    expect(Number.isFinite(saved)).toBe(true);
    expect(saved).toBeLessThan(hb);

    // Next pass: the overlap selects the row again and it is re-offered.
    installMock({ presenceLastSyncAt: updates1[0].body.records[0].presenceLastSyncAt });
    presenceRows = [homeRow({ agentId: "agent-a", lastHeartbeatAt: hb })];
    const r2 = await run();
    expect(r2.error).toBeUndefined();
    expect(presenceRecords().map((r) => r.id)).toEqual(["agent-a"]);
  });

  it("flag ON: an indeterminate key outside the offered batch leaves the watermark unchanged", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock({ presenceLastSyncAt: SINCE });
    presenceRows = [homeRow()];
    syncResponse = { merged: 0, skipped: 0, indeterminate: [{ table: "Presence", id: "other" }] };
    const result = await run();
    expect(presenceRecords().map((record) => record.id)).toEqual(["agent-a"]);
    expect(presenceUpdates()).toEqual([]);
    expect(result.error).toBeDefined();
  });

  for (const [name, response] of [
    ["wrong refusal id", { merged: 1, skipped: 1, refused: [{ table: "Presence", id: "other", reason: "merge_error" }] }],
    ["wrong table", { merged: 1, skipped: 0, indeterminate: [{ table: "Agent", id: "agent-a" }] }],
    ["duplicate refusals", { merged: 0, skipped: 2, refused: [{ table: "Presence", id: "agent-a", reason: "merge_error" }, { table: "Presence", id: "agent-a", reason: "merge_error" }] }],
    ["duplicate indeterminate keys", { merged: 0, skipped: 0, indeterminate: [{ table: "Presence", id: "agent-a" }, { table: "Presence", id: "agent-a" }] }],
    ["key in both outcome lists", { merged: 0, skipped: 1, refused: [{ table: "Presence", id: "agent-a", reason: "merge_error" }], indeterminate: [{ table: "Presence", id: "agent-a" }] }],
    ["skipped/refused mismatch", { merged: 1, skipped: 0, refused: [{ table: "Presence", id: "agent-a", reason: "merge_error" }] }],
    ["malformed entry", { merged: 2, skipped: 0, indeterminate: [{ table: "Presence" }] }],
  ] as const) {
    it(`flag ON: ${name}: sender credits nothing and saves no watermark for the batch`, async () => {
      process.env[PRESENCE_SEND_FLAG_ENV] = "1";
      installMock({ presenceLastSyncAt: SINCE });
      presenceRows = [homeRow(), homeRow({ agentId: "agent-b" })];
      syncResponse = response;
      const result = await run();
      expect(result.error).toBeDefined();
      expect(result.pushed).toBe(0);
      expect(result.skipped).toBe(0);
      expect(presenceUpdates()).toEqual([]);
    });
  }

  it("flag ON: a below-size sum without outcome lists fails Presence accounting and saves no watermark (B1)", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock({ presenceLastSyncAt: SINCE });
    syncResponse = { merged: 0, skipped: 0 };
    presenceRows = [homeRow({ lastHeartbeatAt: Date.now() })];
    const result = await run();
    expect(result.error).toBeDefined();
    expect(result.error?.message).toBe("Sync batch failed: invalid response (HTTP 200, outcomes do not account for 1 offered records)");
    expect(presenceUpdates()).toEqual([]);
  });

  it("flag ON: confirmed contact uses the scan-time clamp (B5)", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    const now = Date.now();
    // A watermark an hour ahead would suppress the current row if the scan
    // floor used it unchanged.
    const futureWatermark = now + 3_600_000;
    const rowCursor = now - 1_000;
    installMock({ presenceLastSyncAt: new Date(futureWatermark).toISOString() });
    presenceRows = [homeRow({ lastHeartbeatAt: rowCursor })];
    const result = await run();
    const scanAfter = Date.now();
    expect(result.error).toBeUndefined();
    // The clamp is applied before selection: the current row is still offered.
    expect(presenceRecords().map((r) => r.id)).toEqual(["agent-a"]);

    const updates = presenceUpdates();
    expect(updates.length).toBe(1);
    const saved = Date.parse(updates[0].body.records[0].presenceLastSyncAt);
    expect(Number.isFinite(saved)).toBe(true);
    expect(saved).toBeLessThanOrEqual(scanAfter);
    expect(saved).toBeLessThan(futureWatermark);
  });

  it("flag ON: a no-row ping uses the scan-time clamp (B5)", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    const now = Date.now();
    const futureWatermark = now + 3_600_000;
    installMock({ presenceLastSyncAt: new Date(futureWatermark).toISOString() });
    // Older than the 30 s overlap, so this pass sends no Presence row.
    presenceRows = [homeRow({ lastHeartbeatAt: now - 120_000 })];
    const result = await run();
    const scanAfter = Date.now();
    expect(result.error).toBeUndefined();
    expect(presenceRecords()).toEqual([]);

    const updates = presenceUpdates();
    expect(updates.length).toBe(1);
    const saved = Date.parse(updates[0].body.records[0].presenceLastSyncAt);
    expect(Number.isFinite(saved)).toBe(true);
    expect(saved).toBeLessThanOrEqual(scanAfter);
    expect(saved).toBeLessThan(futureWatermark);
  });

  it("flag ON: a failed batch does not advance the watermark", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock({ presenceLastSyncAt: SINCE });
    syncStatus = 500;
    presenceRows = [homeRow()];
    const result = await run();
    expect(result.error).toBeDefined();
    expect(presenceUpdates()).toEqual([]);
  });

  for (const failure of ["scan network", "scan HTTP", "scan parse", "scan shape", "selection", "signing", "send", "response"]) {
    for (const confirmedGeneric of [false, true]) {
      it(`flag ON: ${failure} failure preserves Presence progress and stamps contact only with confirmed generic batches (${confirmedGeneric})`, async () => {
        process.env[PRESENCE_SEND_FLAG_ENV] = "1";
        installMock({ presenceLastSyncAt: SINCE });
        if (confirmedGeneric) genericRows = [{ id: "generic-a", updatedAt: new Date().toISOString() }];
        presenceRows = [homeRow()];
        if (failure === "selection") {
          Object.defineProperty(presenceRows[0], "originatorInstanceId", { get() { throw new Error("selection failed"); } });
        }
        if (failure === "signing") presenceRows[0].extra = 1n;
        const fetchMock = globalThis.fetch;
        globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
          const body = init?.body ? JSON.parse(String(init.body)) : undefined;
          if (body?.operation === "sql") {
            if (failure === "scan network") throw new Error("scan network failed");
            if (failure === "scan HTTP") return res(false, 500, {});
            if (failure === "scan parse") return { ...res(true, 200, []), json: async () => { throw new Error("scan parse failed"); } };
            if (failure === "scan shape") return res(true, 200, {});
            return { ...res(true, 200, []), json: async () => presenceRows };
          }
          if (body?.records?.some((r: any) => r.table === "Presence")) {
            if (failure === "send") return res(false, 500, {});
            if (failure === "response") return res(true, 200, { merged: 0, skipped: 0 });
          }
          return fetchMock(url, init);
        }) as any;
        const result = await run();
        expect(result.error).toBeInstanceOf(Error);
        expect(result.pushed).toBe(confirmedGeneric ? 4 : 0);
        expect(presenceUpdates()).toEqual([]);
        const contacts = captured.filter((c) => c.body?.operation === "update" && c.body.records?.[0]?.lastSyncAt !== undefined);
        expect(contacts.length).toBe(confirmedGeneric ? 1 : 0);
        if (confirmedGeneric) expect(Date.parse(contacts[0].body.records[0].lastSyncAt)).toBeGreaterThan(Date.parse(SINCE));
      });
    }
  }

  it("flag ON: a secret-key load failure with no generic batches leaves both cursors unchanged", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock({ presenceLastSyncAt: SINCE });
    presenceRows = [homeRow()];
    const keyFile = join(resolveHome(), ".flair", "keys", `${INSTANCE_ID}.key`);
    rmSync(keyFile);
    try {
      const result = await run();
      expect(result.error?.message).toContain("No usable private key");
      expect(presenceUpdates()).toEqual([]);
      expect(captured.some((c) => c.body?.operation === "update")).toBe(false);
      expect(pushed()).toEqual([]);
    } finally {
      keystore.setPrivateKeySeed(INSTANCE_ID, testKp.secretKey.slice(0, 32));
    }
  });

  it("flag ON: a later Presence batch failure with no generic batches leaves both cursors unchanged", async () => {
    process.env[PRESENCE_SEND_FLAG_ENV] = "1";
    installMock({ presenceLastSyncAt: SINCE });
    presenceRows = Array.from({ length: 51 }, (_, i) => homeRow({ agentId: `agent-${i}` }));
    const fetchMock = globalThis.fetch;
    let batches = 0;
    globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body?.records?.some((r: any) => r.table === "Presence") && ++batches === 2) return res(false, 500, {});
      return fetchMock(url, init);
    }) as any;
    const result = await run();
    expect(result.error?.message).toContain("Sync batch failed: HTTP 500");
    expect(result.pushed).toBe(50);
    expect(batches).toBe(2);
    expect(presenceUpdates()).toEqual([]);
    expect(captured.some((c) => c.body?.operation === "update")).toBe(false);
  });
});
