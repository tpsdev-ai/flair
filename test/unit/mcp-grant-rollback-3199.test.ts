// flair#3199 item 3: the rollback after an acknowledged insert is bound to the
// row this grant wrote (id AND public key), not to the id alone.
import { test, expect } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grantMcpClient } from "../../src/cli.ts";
import { grantRollbackDeleteSql } from "../../src/commands/mcp.ts";
import { tempDir } from "../helpers/temp-dir.ts";

type Row = { id: string; publicKey: string };

/** Ops mock: tracks the Agent row and honours the conditional SQL delete. With
 *  `replaceAfterInsert`, a different principal replaces the row before the
 *  rollback delete reaches the server (same id, its own key). */
function opsMock(opts: { replaceAfterInsert?: boolean } = {}) {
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

/** Run a grant that fails after the insert's ack: the manifest's parent path is
 *  a regular file, so writing the manifest throws. */
async function failingGrant(
  dir: string,
  opts: { replaceAfterInsert?: boolean; b64url?: (bytes: Uint8Array) => string } = {},
) {
  const keysDir = join(dir, "keys");
  const occupied = join(dir, "manifest-parent");
  writeFileSync(occupied, "occupied");
  const mock = opsMock(opts);
  let message = "";
  try {
    await grantMcpClient(
      {
        name: "client-race",
        keysDir,
        manifestPath: join(occupied, "mcp-clients.json"),
        issuer: "https://x.example.test",
        opsPortOrUrl: 19925,
        adminUser: "admin",
        adminPass: "fixture",
      },
      { fetchImpl: mock.fetchImpl, ...(opts.b64url ? { b64url: opts.b64url } : {}) },
    );
  } catch (error) {
    message = (error as Error).message;
  }
  return { ...mock, keysDir, message };
}

/** The rollback delete in either form the ops API accepts: an `operation:
 *  "delete"` request or a SQL `DELETE` statement. */
const deletes = (calls: Array<Record<string, any>>) =>
  calls.filter((c) => c.operation === "delete" || (c.operation === "sql" && /^\s*DELETE\s/i.test(String(c.sql ?? ""))));

const insertedKey = (calls: Array<Record<string, any>>) =>
  calls.find((c) => c.operation === "insert")?.records?.[0]?.publicKey;

test("a row replaced after the insert is not deleted; the keys stay and the error asks for reconciliation", async () => {
  const dir = tempDir("mcp-rollback-3199-");
  const { rows, calls, keysDir, message } = await failingGrant(dir, { replaceAfterInsert: true });
  expect(rows.get("client-race")?.publicKey).toBe("OTHER-PRINCIPAL-KEY");
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(true);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(true);
  expect(deletes(calls)).toHaveLength(1);
  expect(String(deletes(calls)[0].sql)).toContain("id = 'client-race'");
  expect(String(deletes(calls)[0].sql)).toContain(`publicKey = '${insertedKey(calls)}'`);
  expect(message).toContain("reconciliation is needed");
  expect(message).toContain("may exist");
});

test("control: an unchanged row is deleted by the rollback", async () => {
  const dir = tempDir("mcp-rollback-control-3199-");
  const { rows, calls, keysDir, message } = await failingGrant(dir);
  expect(rows.has("client-race")).toBe(false);
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(false);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(false);
  expect(deletes(calls)).toHaveLength(1);
  expect(String(deletes(calls)[0].sql)).toContain("id = 'client-race'");
  expect(String(deletes(calls)[0].sql)).toContain(`publicKey = '${insertedKey(calls)}'`);
  expect(message).toContain("was deleted");
});

test("a public key that is not base64url refuses before any delete is sent and keeps both key files", async () => {
  const dir = tempDir("mcp-rollback-key-3199-");
  const { calls, keysDir, message } = await failingGrant(dir, {
    b64url: () => "x' OR '1'='1",
  });
  expect(message).toContain("not base64url");
  expect(message).toContain("no delete was sent");
  expect(message).toContain(join(keysDir, "client-race.key"));
  expect(message).toContain(join(keysDir, "client-race.pub"));
  expect(message).toContain("read the Agent row through this grant's operations endpoint");
  expect(deletes(calls)).toHaveLength(0);
  expect(existsSync(join(keysDir, "client-race.key"))).toBe(true);
  expect(existsSync(join(keysDir, "client-race.pub"))).toBe(true);
});

test("the delete SQL builder refuses an id that fails the agent-id rule", () => {
  expect(() => grantRollbackDeleteSql("bad'id", "AAAA")).toThrow("invalid agent id");
  expect(grantRollbackDeleteSql("agent-a", "AAAA")).toContain("id = 'agent-a' AND publicKey = 'AAAA'");
});
