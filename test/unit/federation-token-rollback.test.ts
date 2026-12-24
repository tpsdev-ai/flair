/**
 * The PairingToken rollback's REPORTING (flair#1895).
 *
 * `flair federation token` persists a PairingToken, then creates the bootstrap
 * user that redeems it. When the user cannot be created the token is rolled
 * back — and a rollback is only real when Harper CONFIRMS the delete. A `delete`
 * answers 200 even when it removes nothing, naming what it removed in
 * `deleted_hashes` and a record it did NOT remove in `skipped_hashes`
 * (flair#1899). These tests drive the reporting rule directly (the delete leg is
 * proven against a live Harper in test/integration/federation-token-rollback.test.ts).
 */

import { describe, expect, test } from "bun:test";
import { pairingTokenRollbackLine, rollbackPairingToken } from "../../src/commands/federation.js";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { redactTokenMessage } from "../../src/lib/redact-token-id.js";
import { program } from "../../src/cli.js";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.js";
import { FakeHost, HTTP_PORT, LOCAL, replaceInstance } from "../helpers/fake-listener-host.ts";
import { tempDir } from "../helpers/temp-dir.ts";

/** The answers of a hub that is ready to pair (flair#839), or undefined for the requests after them. */
function readyHubAnswer(url: unknown, init: any): Response | undefined {
  if (String(url).endsWith("/FederationInstance")) return Response.json({ id: "flair_hub", publicKey: "hub-key", role: "hub" });
  const { operation } = JSON.parse(String(init?.body));
  if (operation === "sql") return Response.json([{ id: "flair_hub", publicKey: "hub-key", role: "hub" }]);
  if (operation !== "list_roles") return undefined;
  return Response.json([{ id: "role-1", role: "flair_pair_initiator", permission: { super_user: false, structure_user: false } }]);
}

// Long enough that its 8-character prefix is a strict prefix — a shorter id
// would make "the whole id never appears" vacuous.
const TOKEN = "pair-token-live-abcdefghijklmnop";
const PREFIX = TOKEN.slice(0, 8);

describe("pairing token rollback reporting (flair#1895)", () => {
  test("a confirmed delete reports a rollback, naming the token by its prefix only", () => {
    const line = pairingTokenRollbackLine({ deleted_hashes: [TOKEN] }, TOKEN);
    expect(line).toContain("Rolled back pairing token");
    expect(line).toContain(PREFIX);
    expect(line).not.toContain("FAILED");
    // Never the whole id.
    expect(line).not.toContain(TOKEN);
  });

  test("a delete that names the token in skipped_hashes reports FAILED, not confirmed", () => {
    const line = pairingTokenRollbackLine({ deleted_hashes: [], skipped_hashes: [TOKEN] }, TOKEN);
    expect(line).toContain("rollback FAILED");
    expect(line).toContain(PREFIX);
    expect(line).not.toContain("Rolled back pairing token");
    expect(line).not.toContain(TOKEN);
  });

  test("a result carrying an error reports FAILED and redacts the id the error echoed", () => {
    const line = pairingTokenRollbackLine({ error: `delete refused for ${TOKEN}` }, TOKEN);
    expect(line).toContain("rollback FAILED");
    expect(line).toContain(PREFIX);
    // The error text echoed the full id; it must not survive into the line.
    expect(line).not.toContain(TOKEN);
  });

  test("a result that names no ids at all is not a confirmation", () => {
    const line = pairingTokenRollbackLine({}, TOKEN);
    expect(line).toContain("rollback FAILED");
    expect(line).not.toContain("Rolled back pairing token");
  });

  test("both changed and skipped is not a confirmation", () => {
    const line = pairingTokenRollbackLine(
      { deleted_hashes: [TOKEN], skipped_hashes: [TOKEN] },
      TOKEN,
    );
    expect(line).toContain("rollback FAILED");
  });

  test("the shared redactor cuts every occurrence of the id to its prefix", () => {
    expect(redactTokenMessage(`a ${TOKEN} b ${TOKEN}`, [TOKEN])).toBe(`a ${PREFIX}… b ${PREFIX}…`);
  });

  test("the rollback sends hash_values (the field Harper requires) and reports the confirmation", async () => {
    const original = globalThis.fetch;
    const bodies: any[] = [];
    globalThis.fetch = ((_url: string, init: any) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Promise.resolve(
        new Response(JSON.stringify({ deleted_hashes: [TOKEN] }), { status: 200 }),
      );
    }) as unknown as typeof fetch;
    try {
      const line = await rollbackPairingToken("http://127.0.0.1:9925", (input, init) => globalThis.fetch(input, init), TOKEN);
      expect(bodies).toHaveLength(1);
      expect(bodies[0].operation).toBe("delete");
      expect(bodies[0].table).toBe("PairingToken");
      // The field Harper's delete schema requires; the singular one is refused.
      expect(bodies[0].hash_values).toEqual([TOKEN]);
      expect(bodies[0].hash_value).toBeUndefined();
      expect(line).toContain("Rolled back pairing token");
      expect(line).not.toContain(TOKEN);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a rollback whose request throws reports FAILED and does not throw", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (() => {
      return Promise.reject(new Error("ECONNREFUSED"));
    }) as unknown as typeof fetch;
    try {
      const line = await rollbackPairingToken("http://127.0.0.1:9925", (input, init) => globalThis.fetch(input, init), TOKEN);
      expect(line).toContain("rollback FAILED");
      expect(line).not.toContain("Rolled back pairing token");
      expect(line).not.toContain(TOKEN);
    } finally {
      globalThis.fetch = original;
    }
  });
});

// ── flair#1902: the persist-failure path redacts the token id ─────────────────
//
// The PairingToken upsert's record `id` IS the pairing token. A Harper refusal
// echoes that record, so the error the command throws — and prints — must carry
// the id cut to its prefix. Driven through the REAL `federation token` action.

describe("federation token — the persist failure redacts the id the error body echoed (flair#1902)", () => {
  test("a rejected PairingToken upsert that echoes the token id prints only its prefix", async () => {
    const originalFetch = globalThis.fetch;
    const originalExit = process.exit;
    const originalError = console.error;
    const originalLog = console.log;
    const errors: string[] = [];
    let echoed: string | null = null;
    // The loopback ops endpoint is proven against a simulated Harper listener (flair#3232).
    const restoreGuards = simulateProvableInstances();
    // The token id is generated inside the action; learn it from the upsert body
    // and have the refusal echo it back — exactly what Harper's error body does.
    globalThis.fetch = (async (url: any, init: any) => {
      const ready = readyHubAnswer(url, init);
      if (ready) return ready;
      const body = JSON.parse(String(init?.body));
      echoed = body.records?.[0]?.id ?? null;
      return new Response(JSON.stringify({ error: `upsert refused for ${echoed}` }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    console.error = (...a: any[]) => {
      errors.push(a.map((x) => String(x)).join(" "));
    };
    console.log = () => {};
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as typeof process.exit;
    try {
      await program.parseAsync([
        "node",
        "flair",
        "federation",
        "token",
        "--ops-target",
        "http://127.0.0.1:19999",
        "--admin-pass",
        "x",
      ]);
    } catch (e: any) {
      if (!String(e?.message ?? "").includes("process.exit")) throw e;
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
      console.log = originalLog;
      process.exit = originalExit;
      restoreGuards();
    }
    expect(echoed).not.toBeNull();
    const token = echoed as unknown as string;
    const text = errors.join("\n");
    expect(text).toContain("Failed to persist pairing token (400)");
    expect(text).toContain(token.slice(0, 8));
    expect(text).not.toContain(token);
  });
});

// ── flair#3232: a refusal before add_user sends no rollback ───────────────────
//
// The instance is replaced between the PairingToken upsert and add_user, so the
// credential check refuses add_user. Driven through the REAL `federation token`
// action on a simulated listener table.

describe("federation token — the credential check refuses add_user after the token was written (flair#3232)", () => {
  test("no add_user and no rollback request is sent; stderr says the token was not rolled back, by its prefix only; exit 1 with the refusal", async () => {
    const ENV = ["FLAIR_URL", "FLAIR_TARGET", "FLAIR_OPS_PORT", "FLAIR_OPS_TARGET", "FLAIR_ADMIN_PASS", "HDB_ADMIN_PASSWORD", "HOME"] as const;
    const saved = new Map<string, string | undefined>(ENV.map((name) => [name, process.env[name]]));
    for (const name of ENV) delete process.env[name];
    process.env.HOME = tempDir("flair-3232-token-refusal-home-");
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    const originalFetch = globalThis.fetch;
    const originalExit = process.exit;
    const originalError = console.error;
    const originalLog = console.log;
    const errors: string[] = [];
    const operations: string[] = [];
    let token: string | null = null;
    let exitCode: number | undefined;
    globalThis.fetch = (async (url: any, init: any) => {
      const ready = readyHubAnswer(url, init);
      if (ready) return ready;
      const body = JSON.parse(String(init?.body));
      operations.push(body.operation);
      if (body.operation === "upsert") {
        token = body.records?.[0]?.id ?? null;
        // The process serving the instance changes before add_user.
        replaceInstance(host, 4343);
      }
      return Response.json({ message: "ok" });
    }) as unknown as typeof fetch;
    console.error = (...a: any[]) => {
      errors.push(a.map((x) => String(x)).join(" "));
    };
    console.log = () => {};
    process.exit = ((code?: number) => {
      exitCode = code ?? 0;
      throw new Error(`process.exit(${code ?? 0})`);
    }) as typeof process.exit;
    try {
      await program.parseAsync(["node", "flair", "federation", "token", "--port", String(HTTP_PORT), "--ops-target", LOCAL.opsUrl, "--admin-pass", "x"]);
    } catch (e: any) {
      if (!String(e?.message ?? "").includes("process.exit")) throw e;
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
      console.log = originalLog;
      process.exit = originalExit;
      resetCommandInstanceGuards();
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const text = errors.join("\n");
    expect(operations, text).toEqual(["upsert"]);
    expect(token).not.toBeNull();
    const id = token as unknown as string;
    expect(text).toContain(`Pairing token ${id.slice(0, 8)}… was written but not rolled back`);
    expect(text).not.toContain(id);
    expect(text).toContain("refusing to send the admin credential");
    expect(exitCode).toBe(1);
  });
});
