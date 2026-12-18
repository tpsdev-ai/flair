// flair#3199 item 3: the rollback delete's predicate selects a row carrying this
// grant's id and public key when Harper evaluates it, not the id alone.
import { test, expect } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grantMcpClient } from "../../src/cli.ts";
import { grantRollbackDeleteSql } from "../../src/commands/mcp.ts";
import { tempDir } from "../helpers/temp-dir.ts";
import { deleteCalls, deleteTargetId, deleteTargetPublicKey, sqlDeleteCalls } from "../helpers/mcp-rollback-deletes.ts";

type Row = { id: string; publicKey: string };

/** Ops mock: tracks the Agent row and honours the conditional SQL delete. With
 *  `replaceAfterInsert`, a different principal replaces the row before the
 *  rollback delete reaches the server (same id, its own key). */
function opsMock(opts: { replaceAfterInsert?: boolean; deleteFails?: "transport" | "not-ok" } = {}) {
  const rows = new Map<string, Row>();
  const calls: Array<Record<string, any>> = [];
  let replaced = false;
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const fetchImpl = (async (_url: any, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push(body);
    if (body.operation === "search_by_value") {
      return json(rows.has(body.search_value) ? [{ id: body.search_value }] : []);
    }
    if (body.operation === "insert") {
      const record = body.records[0];
      rows.set(record.id, { id: record.id, publicKey: record.publicKey });
      return json({ inserted_hashes: [record.id], skipped_hashes: [] });
    }
    if (body.operation === "sql" && /^\s*DELETE\s/i.test(String(body.sql ?? ""))) {
      if (opts.deleteFails === "transport") throw new TypeError("fetch failed");
      if (opts.deleteFails === "not-ok") return new Response("delete failed", { status: 500 });
      if (opts.replaceAfterInsert && !replaced) {
        replaced = true;
        rows.set("client-race", { id: "client-race", publicKey: "OTHER-PRINCIPAL-KEY" });
      }
      const idMatch = /id = '([^']*)'/i.exec(String(body.sql));
      const keyMatch = /publicKey = '([^']*)'/i.exec(String(body.sql));
      const row = idMatch ? rows.get(idMatch[1]) : undefined;
      const hit = !!row && (!keyMatch || row.publicKey === keyMatch[1]);
      if (hit) rows.delete(idMatch![1]);
      // Harper reports a predicate miss as empty deleted AND skipped arrays.
      return json({ deleted_hashes: hit ? [idMatch![1]] : [], skipped_hashes: [] });
    }
    return json([{ id: "inst-rollback" }]);
  }) as typeof fetch;
  return { fetchImpl, rows, calls };
}

/** Run a grant that fails after the insert's ack: renaming the staged
 *  manifest file throws, so writing the manifest fails post-insert. */
async function failingGrant(
  dir: string,
  opts: { replaceAfterInsert?: boolean; deleteFails?: "transport" | "not-ok"; b64url?: (bytes: Uint8Array) => string } = {},
) {
  const keysDir = join(dir, "keys");
  const mock = opsMock(opts);
  let message = "";
  try {
    await grantMcpClient(
      {
        name: "client-race",
        keysDir,
        manifestPath: join(dir, "mcp-clients.json"),
        issuer: "https://x.example.test",
        opsPortOrUrl: 19925,
        adminUser: "admin",
        adminPass: "fixture",
      },
      {
        fetchImpl: mock.fetchImpl,
        manifestFileOps: {
          renameSync: () => {
            throw new Error("simulated manifest rename failure");
          },
        },
        ...(opts.b64url ? { b64url: opts.b64url } : {}),
      },
    );
  } catch (error) {
    message = (error as Error).message;
  }
  return { ...mock, keysDir, message };
}

const insertedKey = (calls: Array<Record<string, any>>) =>
  calls.find((c) => c.operation === "insert")?.records?.[0]?.publicKey;

test("a row whose stored key differs when Harper selects the row is not selected; the keys stay and the error asks for reconciliation", async () => {
  const dir = tempDir("mcp-rollback-3199-");
  const { rows, calls, keysDir, message } = await failingGrant(dir, { replaceAfterInsert: true });
  expect(rows.get("client-race")?.publicKey).toBe("OTHER-PRINCIPAL-KEY");
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(true);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(true);
  expect(deleteCalls(calls)).toHaveLength(1);
  expect(sqlDeleteCalls(calls)).toHaveLength(1);
  expect(deleteTargetId(sqlDeleteCalls(calls)[0])).toBe("client-race");
  expect(deleteTargetPublicKey(sqlDeleteCalls(calls)[0])).toBe(insertedKey(calls));
  expect(message).toContain("reconciliation is needed");
  expect(message).toContain("may exist");
});

test("control: an unchanged row is deleted by the rollback", async () => {
  const dir = tempDir("mcp-rollback-control-3199-");
  const { rows, calls, keysDir, message } = await failingGrant(dir);
  expect(rows.has("client-race")).toBe(false);
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(false);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(false);
  expect(deleteCalls(calls)).toHaveLength(1);
  expect(sqlDeleteCalls(calls)).toHaveLength(1);
  expect(deleteTargetId(sqlDeleteCalls(calls)[0])).toBe("client-race");
  expect(deleteTargetPublicKey(sqlDeleteCalls(calls)[0])).toBe(insertedKey(calls));
  expect(message).toContain("was deleted");
});

test("a public key with an outside-alphabet character refuses before any delete is sent and keeps both key files", async () => {
  const dir = tempDir("mcp-rollback-key-3199-");
  const { calls, keysDir, message } = await failingGrant(dir, {
    b64url: () => "x' OR '1'='1",
  });
  // The original manifest failure, the refusal, the retained paths and the
  // conditional removal instructions are all in one message.
  expect(message).toContain("simulated manifest rename failure");
  expect(message).toContain("outside the unpadded base64url alphabet");
  expect(message).toContain("no delete was sent");
  expect(message).toContain(join(keysDir, "client-race.key"));
  expect(message).toContain(join(keysDir, "client-race.pub"));
  expect(message).toContain("id 'client-race'");
  expect(message).toContain(`its publicKey is 'x' OR '1'='1'`);
  expect(message).toContain("only if the row's id is 'client-race'");
  expect(message).toContain(`and its publicKey is 'x' OR '1'='1'`);
  expect(message).toContain("`flair agent remove client-race --ops-port 19925 --keep-keys`");
  expect(message).toContain("http://127.0.0.1:19925/");
  expect(message).toContain(`once the Agent row is gone, remove only this grant's key files at ${join(keysDir, "client-race.key")} and ${join(keysDir, "client-race.pub")}`);
  expect(message).toContain("--keep-keys");
  expect(message).toContain("read the Agent row through this grant's operations endpoint");
  expect(deleteCalls(calls)).toEqual([]);
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(true);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(true);
});

test("a public key with an outside-alphabet character and no quote is refused the same way", async () => {
  const dir = tempDir("mcp-rollback-key-plus-3199-");
  const { calls, keysDir, message } = await failingGrant(dir, {
    b64url: () => "AAAA+BBB",
  });
  expect(message).toContain("simulated manifest rename failure");
  expect(message).toContain("outside the unpadded base64url alphabet");
  expect(message).toContain("no delete was sent");
  expect(message).toContain(join(keysDir, "client-race.key"));
  expect(message).toContain(join(keysDir, "client-race.pub"));
  expect(message).toContain("id 'client-race'");
  expect(message).toContain("its publicKey is 'AAAA+BBB'");
  expect(message).toContain("only if the row's id is 'client-race'");
  expect(message).toContain("and its publicKey is 'AAAA+BBB'");
  expect(message).toContain("`flair agent remove client-race --ops-port 19925 --keep-keys`");
  expect(message).toContain("http://127.0.0.1:19925/");
  expect(message).toContain(`once the Agent row is gone, remove only this grant's key files at ${join(keysDir, "client-race.key")} and ${join(keysDir, "client-race.pub")}`);
  expect(message).toContain("--keep-keys");
  expect(deleteCalls(calls)).toEqual([]);
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(true);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(true);
});

test("the delete SQL builder refuses an id that fails the agent-id rule", () => {
  expect(() => grantRollbackDeleteSql("bad'id", "AAAA")).toThrow("invalid agent id");
  expect(grantRollbackDeleteSql("agent-a", "AAAA")).toContain("id = 'agent-a' AND publicKey = 'AAAA'");
});

test("a delete that fails in transport sends exactly one conditional delete and keeps the keys", async () => {
  const dir = tempDir("mcp-rollback-transport-3199-");
  const { calls, keysDir, message } = await failingGrant(dir, { deleteFails: "transport" });
  const sqls = sqlDeleteCalls(calls);
  expect(sqls).toHaveLength(1);
  expect(deleteTargetId(sqls[0])).toBe("client-race");
  expect(deleteTargetPublicKey(sqls[0])).toBe(insertedKey(calls));
  expect(deleteCalls(calls)).toHaveLength(1);
  expect(message).toContain("deletion was not acknowledged");
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(true);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(true);
});

test("an unsuccessful delete response sends exactly one conditional delete and keeps the keys", async () => {
  const dir = tempDir("mcp-rollback-not-ok-3199-");
  const { calls, keysDir, message } = await failingGrant(dir, { deleteFails: "not-ok" });
  const sqls = sqlDeleteCalls(calls);
  expect(sqls).toHaveLength(1);
  expect(deleteTargetId(sqls[0])).toBe("client-race");
  expect(deleteTargetPublicKey(sqls[0])).toBe(insertedKey(calls));
  expect(deleteCalls(calls)).toHaveLength(1);
  expect(message).toContain("deletion was not acknowledged");
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(true);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(true);
});

test("the delete SQL builder refuses an id outside the agent-id rule that carries no quote", () => {
  expect(() => grantRollbackDeleteSql("client..race", "AAAA")).toThrow("invalid agent id");
});

test("the delete SQL builder reports an empty public key as empty", () => {
  expect(() => grantRollbackDeleteSql("agent-a", "")).toThrow("the public key is empty");
});
