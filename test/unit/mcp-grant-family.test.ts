/**
 * Tests for `flair mcp grant/revoke/list` (flair#746) — src/cli.ts's
 * grantMcpClient/revokeMcpClient/readMcpClientManifest/buildMcpGrantConfig.
 *
 * House style matches test/unit/keys-prune.test.ts: mock globalThis.fetch
 * (or pass an injected fetchImpl), write/read real files under a mkdtemp
 * temp dir, never touch ~/.flair or a real Harper instance.
 *
 * K&S binding-condition coverage (see the #746 PR body for the mapping):
 *   - grant happy path
 *   - duplicate-name rejection ("already exists — use `flair mcp revoke...`")
 *   - revoke requires a server ack; a server error leaves the local key file
 *     (and manifest entry) untouched
 *   - list output (name + client_id + status + created)
 *   - 0600 mode on both the private key file and the manifest file
 *   - no key material ever reaches stdout/console output
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, existsSync, fstatSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { Command } from "commander";
import nacl from "tweetnacl";
import { register } from "../../src/commands/mcp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAgentKeyFileTestHooks } from "../../src/lib/agent-key-file.ts";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.ts";
import { applyAdminPassFile, resetOperatorAdminPasses } from "../../src/lib/auth-resolve.ts";
import { defaultKeysDir } from "../../src/lib/key-dir.ts";
import { deleteCalls, deleteTargetId } from "../helpers/mcp-rollback-deletes.ts";
import { foreignLoopbackIo, simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";

import {
  grantMcpClient,
  revokeMcpClient,
  readMcpClientManifest,
  buildMcpGrantConfig,
  defaultMcpClientManifestPath,
  McpClientNameExistsError,
  McpClientAgentIdCollisionError,
  McpClientNotFoundError,
  type McpClientManifestEntry,
} from "../../src/cli.ts";

let dir: string;
let keysDir: string;
let manifestPath: string;
/** The guard proves the grant's loopback HTTP/operations pair (2c-i). */
let restoreGuards: (() => void) | undefined;
/** The global fetch a case's mock replaced (the admin command reads it at send time). */
let savedGlobalFetch: typeof fetch | undefined;

const ISSUER = "https://flair.example.com";
const OPS_PORT = 19925;
/** A non-local instance for the library form: its served origin and its operations URL. */
const REMOTE_HTTP_URL = "https://remote.example/";
const REMOTE_OPS_URL = "https://remote.example:19925/";
/** A password given as `--admin-pass`: the credential guard sends only that or `--admin-pass-file` to a non-local instance. */
function operatorPass(): string {
  const opts = { adminPass: "s3cret" };
  applyAdminPassFile(opts);
  return opts.adminPass;
}
/** The target a grant ran with, echoed in its recovery advice. */
const ADVICE_TARGET = { port: "8123", opsPort: String(OPS_PORT) };
/** The complete local conditional the advice must carry: the key is derived
 *  from the `.pub` file the grant wrote, so a wrong expected key fails. The URL
 *  path prints the same id and key but names the URL and keeps the key files
 *  until the Agent row is confirmed absent. */
function completeRemovalAdvice(name: string, pubPath: string): string {
  const key = readFileSync(pubPath).toString("base64url");
  return `only if the row's id is '${name}' and its publicKey is '${key}'`;
}

beforeEach(() => {
  restoreGuards = simulateProvableInstances();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "flair-mcp-grant-")));
  keysDir = join(dir, "keys");
  manifestPath = join(dir, "mcp-clients.json");
});

afterEach(() => {
  if (savedGlobalFetch !== undefined) {
    globalThis.fetch = savedGlobalFetch;
    savedGlobalFetch = undefined;
  }
  restoreGuards?.();
  restoreGuards = undefined;
  setAgentKeyFileTestHooks(undefined);
  resetOperatorAdminPasses();
  rmSync(dir, { recursive: true, force: true });
});

/** Mock ops-API fetch: search_by_value → configurable existing-agent set;
 *  insert → 200 with Harper's `inserted_hashes`/`skipped_hashes` shape unless
 *  failInsert (500 without storing), failInsertAfterCommit (500 after storing),
 *  skipInsert (the id in both arrays), insertResultBody (a caller-supplied body)
 *  or insertResultText (a caller-supplied, possibly unreadable, body);
 *  delete → 200 with `deleted_hashes`/`skipped_hashes` unless failDelete (500),
 *  skipDelete (empty `deleted_hashes`), networkErrorOnDelete or a caller-supplied
 *  deleteResultBody (with deleteResultStatus, default 200). Captures every
 *  request body for assertions. `committed` is
 *  the set of Agent ids the mock's insert stored, including the
 *  failInsertAfterCommit case where the row is stored but the response is an
 *  error. */
function mockOpsFetch(opts: {
  existingAgentIds?: Set<string>;
  failInsert?: boolean;
  failInsertAfterCommit?: boolean;
  skipInsert?: boolean;
  insertResultBody?: unknown;
  insertResultText?: string;
  failDelete?: boolean;
  skipDelete?: boolean;
  deleteResultBody?: unknown;
  deleteResultStatus?: number;
  networkErrorOnDelete?: boolean;
  /** A typed prepare refusal `{status, code}` (2c-i revoke table). */
  prepareRefusal?: { status: number; code: string };
  /** A typed remove refusal `{status, code}` (2c-i revoke table). */
  removeRefusal?: { status: number; code: string };
  /** The issuer the instance's AS metadata document publishes. */
  metadataIssuer?: string | null;
  /** Serve no AS metadata at all. */
  metadataUnreachable?: boolean;
  /** A typed refusal of the `prepare` command. */
  failPrepare?: { status: number; error: string };
  /** An answer of the `prepare` command that no Flair route wrote. */
  untypedPrepareStatus?: number;
  /** A typed refusal of the `insertAgent` command. */
  refuseInsert?: { status: number; error: string };
  storedCreatedAt?: string;
  omitVersion?: boolean;
  nullVersion?: boolean;
} = {}): { fetchImpl: typeof fetch; calls: any[]; committed: Set<string> } {
  const calls: any[] = [];
  const committed = new Set<string>();
  const fetchImpl = (async (_url: any, init?: RequestInit) => {
    if (String(_url).includes(".well-known/oauth-authorization-server")) {
      if (opts.metadataUnreachable) throw new TypeError("fetch failed: connection refused");
      return new Response(JSON.stringify({ issuer: opts.metadataIssuer === null ? undefined : opts.metadataIssuer ?? ISSUER }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push(body);
    // 2c-i: the grant reaches the Agent table through the administrator command.
    if (body.op === "prepare") {
      if (opts.prepareRefusal !== undefined) {
        return new Response(JSON.stringify({ error: opts.prepareRefusal.code }), {
          status: opts.prepareRefusal.status, headers: { "Content-Type": "application/json" },
        });
      }
      if (opts.failPrepare !== undefined) {
        return new Response(JSON.stringify({ error: opts.failPrepare.error }), {
          status: opts.failPrepare.status, headers: { "Content-Type": "application/json" },
        });
      }
      if (opts.untypedPrepareStatus !== undefined) return new Response("Not found\n", { status: opts.untypedPrepareStatus });
      if (body.for === "remove") {
        return new Response(JSON.stringify({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "7" }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ op: "prepare", for: body.for, id: body.id, protocol: 1, mode: "mcpClient", version: null }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (body.op === "insertAgent") {
      if (opts.refuseInsert !== undefined) {
        return new Response(JSON.stringify({ error: opts.refuseInsert.error }), { status: opts.refuseInsert.status, headers: { "Content-Type": "application/json" } });
      }
      if (opts.existingAgentIds?.has(body.id) || committed.has(body.id)) {
        return new Response(JSON.stringify({ error: "agent_already_exists" }), { status: 409, headers: { "Content-Type": "application/json" } });
      }
      if (opts.failInsertAfterCommit) {
        committed.add(body.id);
        return new Response("insert failed", { status: 500 });
      }
      if (opts.failInsert) return new Response("insert failed", { status: 500 });
      if (opts.insertResultText !== undefined) return new Response(opts.insertResultText, { status: 200 });
      if (opts.insertResultBody !== undefined) {
        return new Response(JSON.stringify(opts.insertResultBody), { status: 200 });
      }
      committed.add(body.id);
      const createdAt = opts.storedCreatedAt ?? "2026-07-19T00:00:00.000Z";
      const stored: Record<string, unknown> = {
        id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent",
        status: "active", admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey,
        runtime: "headless", createdAt, updatedAt: createdAt, originatorInstanceId: null,
      };
      const answer: Record<string, unknown> = {
        op: "insertAgent", effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [], stored,
      };
      if (opts.skipInsert) answer.skipped_hashes = [body.id];
      answer.version = opts.nullVersion ? null : "1";
      if (opts.omitVersion) delete answer.version;
      return new Response(JSON.stringify(answer), { status: 200 });
    }
    if (body.op === "remove") {
      if (opts.removeRefusal !== undefined) {
        return new Response(JSON.stringify({ error: opts.removeRefusal.code }), {
          status: opts.removeRefusal.status, headers: { "Content-Type": "application/json" },
        });
      }
      if (opts.networkErrorOnDelete) throw new TypeError("fetch failed: connection refused");
      if (opts.failDelete) return new Response("delete failed", { status: 500 });
      if (opts.deleteResultBody !== undefined) {
        return new Response(JSON.stringify(opts.deleteResultBody), { status: opts.deleteResultStatus ?? 200 });
      }
      if (opts.skipDelete) {
        return new Response(JSON.stringify({ op: "remove", effect: "deleted", deleted_hashes: [], skipped_hashes: [body.id], stored: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ op: "remove", effect: "deleted", deleted_hashes: [body.id], skipped_hashes: [], stored: null }), { status: 200 });
    }
    if (body.operation === "search_by_value") {
      const found = opts.existingAgentIds?.has(body.search_value) || committed.has(body.search_value)
        ? [{ id: body.search_value }]
        : [];
      return new Response(JSON.stringify(found), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (body.operation === "insert") {
      if (opts.failInsertAfterCommit) {
        for (const record of body.records ?? []) committed.add(record.id);
        return new Response("insert failed", { status: 500 });
      }
      if (opts.failInsert) return new Response("insert failed", { status: 500 });
      const ids = (body.records ?? []).map((record: { id: string }) => record.id);
      if (opts.insertResultText !== undefined) return new Response(opts.insertResultText, { status: 200 });
      if (opts.insertResultBody !== undefined) {
        return new Response(JSON.stringify(opts.insertResultBody), { status: 200 });
      }
      if (opts.skipInsert) {
        // The id appears in BOTH arrays: only the shared skipped check keeps
        // this body from counting as this grant's insert.
        return new Response(JSON.stringify({ inserted_hashes: ids, skipped_hashes: ids }), { status: 200 });
      }
      for (const record of body.records ?? []) committed.add(record.id);
      return new Response(JSON.stringify({ inserted_hashes: ids, skipped_hashes: [] }), { status: 200 });
    }
    if (body.operation === "sql") {
      const sqlText = String(body.sql ?? "");
      if (/^\s*DELETE\s/i.test(sqlText)) {
        if (opts.networkErrorOnDelete) throw new TypeError("fetch failed: connection refused");
        if (opts.failDelete) return new Response("delete failed", { status: 500 });
        if (opts.deleteResultBody !== undefined) {
          return new Response(JSON.stringify(opts.deleteResultBody), { status: opts.deleteResultStatus ?? 200 });
        }
        const id = /id = '([^']*)' AND publicKey = '([^']*)'/i.exec(sqlText)?.[1] ?? "";
        if (opts.skipDelete) {
          // Harper reports a predicate miss as empty deleted AND skipped arrays.
          return new Response(JSON.stringify({ deleted_hashes: [], skipped_hashes: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ deleted_hashes: [id], skipped_hashes: [] }), { status: 200 });
      }
      // flair#2433 — the create path resolves the instance's own id from the
      // Instance table before it inserts the Agent row.
      return new Response(JSON.stringify([{ id: "inst-local-2433" }]), { status: 200 });
    }
    if (body.operation === "delete") {
      if (opts.networkErrorOnDelete) throw new TypeError("fetch failed: connection refused");
      if (opts.failDelete) return new Response("delete failed", { status: 500 });
      if (opts.deleteResultBody !== undefined) {
        return new Response(JSON.stringify(opts.deleteResultBody), { status: opts.deleteResultStatus ?? 200 });
      }
      if (opts.skipDelete) {
        return new Response(JSON.stringify({ deleted_hashes: [], skipped_hashes: body.ids ?? [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ deleted_hashes: body.ids ?? [], skipped_hashes: [] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  // The administrator command sends through the command guard, which reads
  // globalThis.fetch at send time; route it to the same mock.
  if (savedGlobalFetch === undefined) savedGlobalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  return { fetchImpl, calls, committed };
}


// ─── grant: happy path ───────────────────────────────────────────────────────

describe("grantMcpClient — happy path", () => {
  test("creates a 0600 keypair, inserts the Agent, writes a 0600 manifest entry, returns a config", async () => {
    const { fetchImpl, calls } = mockOpsFetch();

    const { entry, config } = await grantMcpClient(
      {
        name: "ci-runner",
        keysDir,
        manifestPath,
        issuer: ISSUER,
        opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123",
        adminUser: "admin",
        adminPass: "s3cret",
      },
      { fetchImpl, now: () => "2026-07-19T00:00:00.000Z" },
    );

    expect(entry.name).toBe("ci-runner");
    expect(entry.agentId).toBe("ci-runner");
    expect(entry.clientId).toBe(`${ISSUER}/MCPClientMetadata/ci-runner`);
    expect(entry.status).toBe("active");
    expect(entry.createdAt).toBe("2026-07-19T00:00:00.000Z");

    // Key file exists, is 0600, and contains exactly a 32-byte seed.
    expect(existsSync(entry.keyFile)).toBe(true);
    const keyStat = statSync(entry.keyFile);
    expect(keyStat.mode & 0o777).toBe(0o600);
    expect(readFileSync(entry.keyFile).length).toBe(32);

    // Manifest persisted and 0600.
    expect(existsSync(manifestPath)).toBe(true);
    const manifestStat = statSync(manifestPath);
    expect(manifestStat.mode & 0o777).toBe(0o600);
    const persisted = readMcpClientManifest(manifestPath);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].name).toBe("ci-runner");

    // Config references the key file path, never inline key material.
    expect(config).toMatchObject({
      mcpServers: {
        "ci-runner": { type: "http", url: `${ISSUER}/mcp` },
      },
    });
    expect(JSON.stringify(config)).toContain(entry.keyFile);

    // Requests: search_by_value (dup check), the preparation, then the create.
    expect(calls.map((c) => c.op ?? c.operation)).toEqual(["search_by_value", "prepare", "insertAgent"]);
    expect(calls[2]).toEqual({ op: "insertAgent", id: "ci-runner", mode: "mcpClient", publicKey: expect.any(String) });
  });

  test("rejects an invalid name before any I/O", async () => {
    const { fetchImpl, calls } = mockOpsFetch();
    await expect(
      grantMcpClient(
        { name: "bad name!", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      ),
    ).rejects.toThrow(/Invalid machine client name/);
    expect(calls).toHaveLength(0);
    expect(existsSync(manifestPath)).toBe(false);
  });

  test("rejects a name starting with '_' before any I/O (MCP client naming policy)", async () => {
    const { fetchImpl, calls } = mockOpsFetch();
    await expect(
      grantMcpClient(
        { name: "_underscore", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      ),
    ).rejects.toThrow(/must start with a letter or digit/);
    expect(calls).toHaveLength(0);
    expect(existsSync(keysDir)).toBe(false);
    expect(existsSync(manifestPath)).toBe(false);
  });

  test("rejects a name starting with '-' before any I/O (MCP client naming policy)", async () => {
    const { fetchImpl, calls } = mockOpsFetch();
    await expect(
      grantMcpClient(
        { name: "-dash", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      ),
    ).rejects.toThrow(/must start with a letter or digit/);
    expect(calls).toHaveLength(0);
    expect(existsSync(keysDir)).toBe(false);
    expect(existsSync(manifestPath)).toBe(false);
  });
});

// ─── grant: duplicate-name rejection ────────────────────────────────────────

describe("grantMcpClient — duplicate-name rejection", () => {
  test("rejects a name already present in the manifest with the exact guidance message", async () => {
    const { fetchImpl } = mockOpsFetch();
    await grantMcpClient(
      { name: "dup", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
      { fetchImpl },
    );

    let thrown: unknown;
    try {
      await grantMcpClient(
        { name: "dup", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl: mockOpsFetch().fetchImpl },
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(McpClientNameExistsError);
    expect((thrown as Error).message).toBe(
      "Machine client 'dup' already exists — use `flair mcp revoke dup` first or pick a different name.",
    );

    // Only one manifest entry — the second attempt never wrote a second one.
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("rejects (distinctly) when the name collides with an unrelated pre-existing Agent not in the manifest", async () => {
    const { fetchImpl } = mockOpsFetch({ existingAgentIds: new Set(["flint"]) });
    await expect(
      grantMcpClient(
        { name: "flint", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      ),
    ).rejects.toThrow(McpClientAgentIdCollisionError);
    expect(existsSync(join(keysDir, "flint.key"))).toBe(false);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("keeps both key files and sends no delete when the insert response is an error (unacknowledged)", async () => {
    const { fetchImpl, calls, committed } = mockOpsFetch({ failInsertAfterCommit: true, failDelete: true });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name: "insert-uncertain", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret", target: ADVICE_TARGET },
        { fetchImpl },
      );
    } catch (error) {
      thrown = error as Error;
    }
    const privPath = join(keysDir, "insert-uncertain.key");
    const pubPath = join(keysDir, "insert-uncertain.pub");
    expect(thrown?.message).toContain("was sent but not acknowledged");
    expect(thrown?.message).toContain("outcome is unknown");
    expect(thrown?.message).toContain(privPath);
    expect(thrown?.message).toContain(pubPath);
    expect(thrown?.message).toContain(`FLAIR_URL=http://127.0.0.1:8123/ flair agent show insert-uncertain --json`);
    expect(thrown?.message).toContain(`flair agent remove insert-uncertain --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
    expect(thrown?.message).toContain(completeRemovalAdvice("insert-uncertain", pubPath));
    expect(committed.has("insert-uncertain")).toBe(true);
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(statSync(privPath).mode & 0o777).toBe(0o600);
    expect(calls.some((c) => c.op === "insertAgent" && c.id === "insert-uncertain")).toBe(true);
    expect(deleteCalls(calls)).toEqual([]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });
});

// ─── grant: key files ───────────────────────────────────────────────────────

describe("grantMcpClient — key files", () => {
  test("refuses a pre-existing private key path before any request, leaving its bytes and mode untouched", async () => {
    mkdirSync(keysDir, { recursive: true });
    const keyPath = join(keysDir, "existing-key.key");
    const original = Buffer.from("0123456789abcdef0123456789abcdef");
    writeFileSync(keyPath, original, { mode: 0o644 });
    chmodSync(keyPath, 0o644);

    let generated = false;
    const { fetchImpl, calls } = mockOpsFetch();
    await expect(
      grantMcpClient(
        { name: "existing-key", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl, generateKeyPair: () => { generated = true; return nacl.sign.keyPair(); } },
      ),
    ).rejects.toThrow(keyPath);

    expect(generated).toBe(false);

    expect(calls).toHaveLength(0);
    expect(readFileSync(keyPath).equals(original)).toBe(true);
    expect(statSync(keyPath).mode & 0o777).toBe(0o644);
    expect(existsSync(join(keysDir, "existing-key.pub"))).toBe(false);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("refuses a pre-existing public key path too", async () => {
    mkdirSync(keysDir, { recursive: true });
    const keyPath = join(keysDir, "pub-taken.pub");
    writeFileSync(keyPath, Buffer.from("peer-key"));
    let generated = false;

    const { fetchImpl, calls } = mockOpsFetch();
    await expect(
      grantMcpClient(
        { name: "pub-taken", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl, generateKeyPair: () => { generated = true; return nacl.sign.keyPair(); } },
      ),
    ).rejects.toThrow(keyPath);

    expect(generated).toBe(false);

    expect(calls).toHaveLength(0);
    expect(existsSync(join(keysDir, "pub-taken.key"))).toBe(false);
  });

  test("creates keys through the exclusive helper, owner-only on POSIX before the first byte", async () => {
    const firstWriteModes: number[] = [];
    const published: string[] = [];
    setAgentKeyFileTestHooks({
      beforeFirstWrite: (fd) => {
        firstWriteModes.push(fstatSync(fd).mode & 0o777);
      },
      beforePublish: (_tempPath, finalPath) => {
        published.push(finalPath);
      },
    });

    const { fetchImpl } = mockOpsFetch();
    const { entry } = await grantMcpClient(
      { name: "new-helper", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
      { fetchImpl },
    );

    expect(firstWriteModes).toEqual([0o600, 0o600]);
    expect(published).toEqual([entry.keyFile, entry.pubKeyFile]);
    if (process.platform !== "win32") expect(statSync(keysDir).mode & 0o077).toBe(0);
    expect(readFileSync(entry.keyFile).length).toBe(32);
    expect(statSync(entry.keyFile).mode & 0o777).toBe(0o600);
  });

  test.each(["key", "pub"])("CLI refuses an occupied %s path before the metadata probe or generation", async (extension) => {
    mkdirSync(keysDir);
    const keyPath = join(keysDir, `cli-occupied.${extension}`);
    writeFileSync(keyPath, "existing");
    const fetch = globalThis.fetch;
    const exit = process.exit;
    const error = console.error;
    const output: string[] = [];
    let requests = 0;
    const generator = spyOn(nacl.sign, "keyPair");
    try {
      globalThis.fetch = (async () => { requests++; throw new Error("unexpected request"); }) as unknown as typeof fetch;
      process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
      console.error = (...args) => { output.push(args.join(" ")); };
      const program = new Command();
      register(program);
      await expect(program.parseAsync([
        "node", "flair", "mcp", "grant", "cli-occupied", "--issuer", ISSUER,
        "--keys-dir", keysDir, "--manifest", manifestPath, "--admin-pass", "fixture",
      ])).rejects.toThrow("exit 1");
      expect(output.join("\n")).toContain(keyPath);
      expect(requests).toBe(0);
      expect(generator).not.toHaveBeenCalled();
      expect(readFileSync(keyPath, "utf8")).toBe("existing");
    } finally {
      globalThis.fetch = fetch;
      process.exit = exit;
      console.error = error;
      generator.mockRestore();
    }
  });

  test.each(["file", "symlink"])("preserves a public %s path appearing after preflight", async (kind) => {
    const pubPath = join(keysDir, "raced.pub");
    const target = join(dir, "peer");
    writeFileSync(target, "peer bytes");
    setAgentKeyFileTestHooks({ beforePublish: (_temp, finalPath) => {
      if (finalPath !== join(keysDir, "raced.key")) return;
      if (kind === "symlink") symlinkSync(target, pubPath);
      else writeFileSync(pubPath, "peer bytes");
    } });
    const { fetchImpl, calls } = mockOpsFetch();
    await expect(grantMcpClient(
      { name: "raced", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
      { fetchImpl },
    )).rejects.toThrow();
    expect(readFileSync(pubPath, "utf8")).toBe("peer bytes");
    expect(readFileSync(target, "utf8")).toBe("peer bytes");
    expect(calls.some(call => call.op === "insertAgent")).toBe(false);
    expect(readdirSync(keysDir)).toEqual(["raced.pub"]);
  });

  test.each([1, 2])("cleans up a partial write in key file %s", async (failAt) => {
    let writes = 0;
    setAgentKeyFileTestHooks({ writeSeedFile: (fd, bytes) => {
      writes++;
      if (writes === failAt) {
        writeSync(fd, bytes.subarray(0, 1));
        throw new Error("injected partial write");
      }
      return writeSync(fd, bytes);
    } });
    const { fetchImpl, calls } = mockOpsFetch();
    const failure = await grantMcpClient(
      { name: "partial", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
      { fetchImpl },
    ).then(() => null, (error) => error as Error);
    expect(failure?.message).toBe(
      failAt === 1 ? "injected partial write" : `injected partial write; no key file is left at ${join(keysDir, "partial.key")}`,
    );
    expect(readdirSync(keysDir)).toEqual([]);
    expect(calls.some(call => call.op === "insertAgent")).toBe(false);
  });

  test.skipIf(process.platform === "win32")("a keys directory moved away while the first key is written: the message says that the key was not unlinked, and claims no removal", async () => {
    const privPath = join(keysDir, "moved.key");
    const elsewhere = join(dir, "keys-moved-away");
    setAgentKeyFileTestHooks({ afterPublish: () => {
      renameSync(keysDir, elsewhere);
      mkdirSync(keysDir, { mode: 0o700 });
    } });
    const { fetchImpl, calls } = mockOpsFetch();
    const failure = await grantMcpClient(
      { name: "moved", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
      { fetchImpl },
    ).then(() => null, (error) => error as Error);
    expect(failure?.message).toEndWith(`cleanup did not unlink ${privPath}. Retry once the directory is stable`);
    expect(existsSync(join(elsewhere, "moved.key"))).toBe(true);
    expect(calls.some(call => call.op === "insertAgent")).toBe(false);
  });

  test.skipIf(process.platform === "win32")("a keys directory moved away while the second key is written: the message says that the private key was not removed", async () => {
    const privPath = join(keysDir, "moved-later.key");
    const elsewhere = join(dir, "keys-moved-away");
    setAgentKeyFileTestHooks({ afterPublish: (finalPath) => {
      if (finalPath === privPath) return;
      renameSync(keysDir, elsewhere);
      mkdirSync(keysDir, { mode: 0o700 });
    } });
    const { fetchImpl, calls } = mockOpsFetch();
    const failure = await grantMcpClient(
      { name: "moved-later", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
      { fetchImpl },
    ).then(() => null, (error) => error as Error);
    expect(failure?.message).toEndWith(
      `cleanup did not unlink ${join(keysDir, "moved-later.pub")}. Retry once the directory is stable` +
        `; the private key written to ${privPath} is no longer there, and this grant did not remove it: ` +
        "if the keys directory was moved, look for the key there. No Agent was created with it",
    );
    expect(existsSync(join(elsewhere, "moved-later.key"))).toBe(true);
    expect(calls.some(call => call.op === "insertAgent")).toBe(false);
  });

  test("cleanup leaves a replaced private key file in place and names it", async () => {
    const privPath = join(keysDir, "replaced.key");
    const pubPath = join(keysDir, "replaced.pub");
    setAgentKeyFileTestHooks({ beforePublish: (_temp, finalPath) => {
      if (finalPath !== pubPath) return;
      // After the private key was published: put a different file at its path,
      // then occupy the public path so publication fails.
      const replacement = join(dir, "replacement-bytes");
      writeFileSync(replacement, "replacement private bytes");
      renameSync(replacement, privPath);
      writeFileSync(pubPath, "peer bytes");
    } });
    const { fetchImpl, calls } = mockOpsFetch();
    let message = "";
    try {
      await grantMcpClient(
        { name: "replaced", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
        { fetchImpl },
      );
    } catch (error) { message = (error as Error).message; }
    expect(calls.some(call => call.op === "insertAgent")).toBe(false);
    expect(readFileSync(privPath, "utf8")).toBe("replacement private bytes");
    expect(readFileSync(pubPath, "utf8")).toBe("peer bytes");
    expect(message).toContain(privPath);
    expect(message).toContain("no longer names the file this grant created");
  });

  test("cleanup leaves a private key replaced right after publication and names it", async () => {
    const privPath = join(keysDir, "swapped.key");
    const pubPath = join(keysDir, "swapped.pub");
    setAgentKeyFileTestHooks({ afterPublish: (finalPath) => {
      if (finalPath !== privPath) return;
      const replacement = join(dir, "swapped-bytes");
      writeFileSync(replacement, "replacement private bytes");
      renameSync(replacement, privPath);
    } });
    mkdirSync(manifestPath);
    const { fetchImpl, calls } = mockOpsFetch();
    let message = "";
    try {
      await grantMcpClient(
        { name: "swapped", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
        { fetchImpl },
      );
    } catch (error) { message = (error as Error).message; }
    expect(calls.some(call => call.op === "insertAgent")).toBe(true);
    expect(readFileSync(privPath, "utf8")).toBe("replacement private bytes");
    expect(message).toContain(privPath);
    expect(message).toContain("no longer names the file this grant created");
    expect(existsSync(pubPath)).toBe(false);
  });

  test.each([false, true])("manifest write failure after insert: a body-confirmed Agent delete removes the key files, but a failed unlink keeps them (failUnlink=%s)", async (failUnlink) => {
    mkdirSync(manifestPath);
    const { fetchImpl, calls } = mockOpsFetch();
    let message = "";
    try {
      await grantMcpClient(
        { name: "manifest-fail", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
        { fetchImpl, unlinkKeyFile: (path) => {
          if (failUnlink && existsSync(path)) throw new Error("injected unlink failure");
          unlinkSync(path);
        } },
      );
    } catch (error) { message = (error as Error).message; }
    expect(message).not.toBe("");
    expect(calls.some(call => call.op === "insertAgent")).toBe(true);
    expect(deleteCalls(calls).length).toBe(1);
    for (const extension of ["key", "pub"]) {
      const path = join(keysDir, `manifest-fail.${extension}`);
      expect(existsSync(path)).toBe(failUnlink);
      if (failUnlink) expect(message).toContain(path);
    }
    expect(message).toContain("was deleted");
    expect(message).toContain(failUnlink ? "key file(s) were kept" : "its key files were removed");
  });

  test("a cleanup check that fails with an error other than ENOENT names the path and leaves it", async () => {
    const privPath = join(keysDir, "check-fail.key");
    const pubPath = join(keysDir, "check-fail.pub");
    // Make the manifest write fail after the acknowledged insert so cleanup runs.
    mkdirSync(manifestPath);
    let message = "";
    try {
      await grantMcpClient(
        { name: "check-fail", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
        {
          fetchImpl: mockOpsFetch().fetchImpl,
          lstatKeyFile: (path) => {
            if (path === privPath) throw Object.assign(new Error("denied"), { code: "EACCES" });
            return lstatSync(path);
          },
        },
      );
    } catch (error) { message = (error as Error).message; }
    expect(message).toContain(`${privPath} (not removed: could not check it (EACCES))`);
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(false);
  });

  test("tightens a widened existing keys directory to owner-only on POSIX", async () => {
    if (process.platform === "win32") return;
    mkdirSync(keysDir);
    chmodSync(keysDir, 0o755);
    expect(statSync(keysDir).mode & 0o077).not.toBe(0);
    await grantMcpClient(
      { name: "wide-dir", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "fixture" },
      { fetchImpl: mockOpsFetch().fetchImpl },
    );
    expect(statSync(keysDir).mode & 0o077).toBe(0);
  });

});

// ─── grant: key custody after the Agent insert (flair#3077 slice C) ───────

describe("grantMcpClient — key custody after the Agent insert (flair#3077 slice C)", () => {
  test("a failure after a successful insert with an unacknowledged delete keeps the key files and says the Agent may exist", async () => {
    // Make the manifest write fail after the insert once the Agent row exists.
    const { fetchImpl, calls } = mockOpsFetch({ failDelete: true });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name: "client-kept", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, "client-kept.key");
    const pubPath = join(keysDir, "client-kept.pub");
    expect(thrown).toBeDefined();
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(statSync(privPath).mode & 0o777).toBe(0o600);
    expect(statSync(pubPath).mode & 0o777).toBe(0o600);
    expect(thrown!.message).toContain("client-kept");
    expect(thrown!.message).toContain("may exist");
    expect(thrown!.message).toContain(privPath);
    expect(thrown!.message).toContain(pubPath);
    expect(calls.some((c) => c.op === "insertAgent" && c.id === "client-kept")).toBe(true);
    expect(deleteCalls(calls).map(deleteTargetId)).toEqual(["client-kept"]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a failure before the insert request is sent removes the key files as before", async () => {
    const pubPath = join(keysDir, "client-pre-insert.pub");
    const { fetchImpl, calls } = mockOpsFetch();
    setAgentKeyFileTestHooks({
      beforePublish: (_temp, finalPath) => {
        if (finalPath === pubPath) throw new Error("pre-insert failure");
      },
    });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name: "client-pre-insert", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    expect(thrown?.message).toContain("pre-insert failure");
    expect(existsSync(join(keysDir, "client-pre-insert.key"))).toBe(false);
    expect(existsSync(pubPath)).toBe(false);
    expect(calls.some((c) => c.op === "insertAgent")).toBe(false);
    expect(deleteCalls(calls)).toEqual([]);
  });
});

// ─── grant: failure branches (flair#3077) ───────────────────────────────────

describe("grantMcpClient — lookup refusals (flair#3077)", () => {
  const grant = (fetchImpl: typeof fetch, name: string) =>
    grantMcpClient(
      { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
      { fetchImpl },
    );

  test("a lookup that throws refuses before any key or Agent write", async () => {
    const calls: any[] = [];
    const fetchImpl = (async (_url: any, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body ?? "{}")));
      throw new TypeError("fetch failed: connection refused");
    }) as typeof fetch;
    const name = "lookup-throws";
    let thrown: Error | undefined;
    try { await grant(fetchImpl, name); } catch (error) { thrown = error as Error; }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain(`Agent '${name}'`);
    expect(existsSync(keysDir)).toBe(false);
    expect(calls.map((c) => c.operation)).toEqual(["search_by_value"]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a 2xx lookup with an unreadable body refuses before any key or Agent write", async () => {
    const calls: any[] = [];
    const fetchImpl = (async (_url: any, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("not json", { status: 200 });
    }) as typeof fetch;
    const name = "lookup-unreadable";
    let thrown: Error | undefined;
    try { await grant(fetchImpl, name); } catch (error) { thrown = error as Error; }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain(`Agent '${name}'`);
    expect(thrown!.message).toContain("status 200");
    expect(thrown!.message).toMatch(/unreadable lookup response/);
    expect(existsSync(keysDir)).toBe(false);
    expect(calls.map((c) => c.operation)).toEqual(["search_by_value"]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a 2xx lookup whose JSON body is not a list refuses before any key or Agent write", async () => {
    const calls: any[] = [];
    const fetchImpl = (async (_url: any, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const name = "lookup-not-a-list";
    let thrown: Error | undefined;
    try { await grant(fetchImpl, name); } catch (error) { thrown = error as Error; }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain(`Agent '${name}'`);
    expect(thrown!.message).toContain("status 200");
    expect(thrown!.message).toMatch(/non-list lookup response/);
    expect(existsSync(keysDir)).toBe(false);
    expect(calls.map((c) => c.operation)).toEqual(["search_by_value"]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });
});

describe("grantMcpClient — insert and delete uncertainty (flair#3077)", () => {
  test("an insert request that throws keeps both key files, sends no delete and its error contains the remedy", async () => {
    const calls: any[] = [];
    const fetchImpl = (async (_url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push(body);
      if (body.operation === "search_by_value") return new Response("[]", { status: 200 });
      if (body.op === "prepare") return new Response(JSON.stringify({ op: "prepare", for: body.for, id: body.id, protocol: 1, mode: "mcpClient", version: null }), { status: 200 });
      if (body.op === "insertAgent") throw new TypeError("fetch failed: request timed out");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    if (savedGlobalFetch === undefined) savedGlobalFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    const name = "insert-throws";
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret", target: ADVICE_TARGET },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("was sent but not acknowledged");
    expect(thrown!.message).toContain(`FLAIR_URL=http://127.0.0.1:8123/ flair agent show ${name} --json`);
    expect(thrown!.message).toContain("may belong to another principal");
    expect(thrown!.message).toContain("publicKey");
    expect(thrown!.message).toContain(`flair agent remove ${name} --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
    expect(thrown!.message).toContain(completeRemovalAdvice(name, pubPath));
    expect(thrown!.message).not.toContain("if it exists run");
    expect(thrown!.message).toContain(privPath);
    expect(thrown!.message).toContain(pubPath);
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(calls.some((c) => c.op === "insertAgent")).toBe(true);
    expect(deleteCalls(calls)).toEqual([]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a delete that fails in transport after an acknowledged insert keeps the keys and says the Agent may exist", async () => {
    // Make the manifest write fail after the insert once the Agent row exists.
    const { fetchImpl, calls } = mockOpsFetch({ networkErrorOnDelete: true });
    const name = "delete-network-fails";
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret", target: ADVICE_TARGET },
        { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toMatch(/may exist/);
    expect(thrown!.message).toContain("deletion was not acknowledged");
    expect(thrown!.message).toContain(`FLAIR_URL=http://127.0.0.1:8123/ flair agent show ${name} --json`);
    expect(thrown!.message).toContain(`flair agent remove ${name} --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
    expect(thrown!.message).toContain(completeRemovalAdvice(name, pubPath));
    expect(thrown!.message).toContain(privPath);
    expect(thrown!.message).toContain(pubPath);
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(calls.some((c) => c.op === "insertAgent" && c.id === name)).toBe(true);
    expect(deleteCalls(calls).map(deleteTargetId)).toEqual([name]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a 2xx insert whose body names the id in both `inserted_hashes` and `skipped_hashes` keeps both key files, sends no delete and reports the outcome as unknown", async () => {
    const { fetchImpl, calls } = mockOpsFetch({ skipInsert: true });
    const name = "insert-skipped";
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret", target: ADVICE_TARGET },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("outcome is unknown");
    expect(thrown!.message).toContain(`FLAIR_URL=http://127.0.0.1:8123/ flair agent show ${name} --json`);
    expect(thrown!.message).toContain("may belong to another principal");
    expect(thrown!.message).toContain("publicKey");
    expect(thrown!.message).toContain(`flair agent remove ${name} --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
    expect(thrown!.message).toContain(completeRemovalAdvice(name, pubPath));
    expect(thrown!.message).not.toContain("if it exists run");
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(calls.some((c) => c.op === "insertAgent" && c.id === name)).toBe(true);
    expect(deleteCalls(calls)).toEqual([]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a simulated 2xx delete result that names the id as skipped keeps the keys and reports the deletion as unconfirmed", async () => {
    const { fetchImpl, calls } = mockOpsFetch({ skipDelete: true });
    const name = "delete-skipped";
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("deletion was not acknowledged");
    expect(thrown!.message).not.toContain("was deleted");
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(deleteCalls(calls).map(deleteTargetId)).toEqual([name]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a 2xx insert body that names the id and carries an error keeps both key files, sends no delete and reports the outcome as unknown", async () => {
    const name = "insert-error-with-id";
    const { fetchImpl, calls } = mockOpsFetch({
      insertResultBody: { inserted_hashes: [name], skipped_hashes: [], error: "write refused" },
    });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret", target: ADVICE_TARGET },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("outcome is unknown");
    expect(thrown!.message).toContain(`FLAIR_URL=http://127.0.0.1:8123/ flair agent show ${name} --json`);
    expect(thrown!.message).toContain("may belong to another principal");
    expect(thrown!.message).toContain("publicKey");
    expect(thrown!.message).toContain(`flair agent remove ${name} --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
    expect(thrown!.message).toContain(completeRemovalAdvice(name, pubPath));
    expect(thrown!.message).not.toContain("if it exists run");
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(calls.some((c) => c.op === "insertAgent")).toBe(true);
    expect(deleteCalls(calls)).toEqual([]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a 2xx insert with an unreadable body keeps both key files, sends no delete and reports the outcome as unknown", async () => {
    const name = "insert-unreadable-body";
    const { fetchImpl, calls } = mockOpsFetch({ insertResultText: "<html>not json</html>" });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("outcome is unknown");
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(calls.some((c) => c.op === "insertAgent")).toBe(true);
    expect(deleteCalls(calls)).toEqual([]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a 2xx insert body that does not name the id keeps both key files, sends no delete and reports the outcome as unknown", async () => {
    const name = "insert-other-id";
    const { fetchImpl, calls } = mockOpsFetch({
      insertResultBody: { inserted_hashes: ["agent-other"], skipped_hashes: [] },
    });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("outcome is unknown");
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(calls.some((c) => c.op === "insertAgent")).toBe(true);
    expect(deleteCalls(calls)).toEqual([]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a 2xx delete body that names the id and carries an error keeps the keys and reports the deletion as unconfirmed", async () => {
    const name = "delete-error-with-id";
    const { fetchImpl, calls } = mockOpsFetch({
      deleteResultBody: { deleted_hashes: [name], skipped_hashes: [], error: "delete conflict" },
    });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("deletion was not acknowledged");
    expect(thrown!.message).not.toContain("was deleted");
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(deleteCalls(calls).map(deleteTargetId)).toEqual([name]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a 500 delete response whose body names the id in deleted_hashes keeps both key files and reports the deletion as unconfirmed", async () => {
    const name = "delete-500-with-id";
    const { fetchImpl, calls } = mockOpsFetch({
      deleteResultBody: { deleted_hashes: [name], skipped_hashes: [] },
      deleteResultStatus: 500,
    });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } },
      );
    } catch (error) { thrown = error as Error; }

    const privPath = join(keysDir, `${name}.key`);
    const pubPath = join(keysDir, `${name}.pub`);
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("deletion was not acknowledged");
    expect(thrown!.message).not.toContain("was deleted");
    expect(existsSync(privPath)).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
    expect(deleteCalls(calls).map(deleteTargetId)).toEqual([name]);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });
  test("with no --port, the advice reads the Agent row through the grant's operations endpoint and removes with --ops-port only (target omitted)", async () => {
    const name = "advice-no-port-derived";
    const { fetchImpl } = mockOpsFetch({ failInsertAfterCommit: true, failDelete: true });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain(`through this grant's operations endpoint http://127.0.0.1:${OPS_PORT}/`);
    expect(thrown!.message).not.toContain("flair agent show");
    expect(thrown!.message).toContain(`flair agent remove ${name} --ops-port ${OPS_PORT} --keep-keys`);
    expect(thrown!.message).not.toContain("--port ");
  });

  test("with an opsPort target and no port, the advice reads through the operations endpoint and removes with --ops-port only", async () => {
    const name = "advice-no-port-target";
    const { fetchImpl } = mockOpsFetch({ failInsertAfterCommit: true, failDelete: true });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret", target: { opsPort: String(OPS_PORT) } },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain(`through this grant's operations endpoint http://127.0.0.1:${OPS_PORT}/`);
    expect(thrown!.message).not.toContain("flair agent show");
    expect(thrown!.message).toContain(`flair agent remove ${name} --ops-port ${OPS_PORT} --keep-keys`);
    expect(thrown!.message).not.toContain("--port ");
  });

  test("with a non-local operations URL, the advice checks the row through that URL and offers no local remove", async () => {
    const name = "advice-remote-url";
    const opsUrl = REMOTE_OPS_URL;
    const { fetchImpl } = mockOpsFetch({ failInsertAfterCommit: true, failDelete: true });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: opsUrl, httpUrl: REMOTE_HTTP_URL, adminUser: "admin", adminPass: operatorPass() },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    const pubPath = join(keysDir, `${name}.pub`);
    const expectedKey = readFileSync(pubPath).toString("base64url");
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain(
      `read the Agent row through this grant's operations endpoint ${opsUrl} (database 'flair', table 'Agent', id '${name}')`,
    );
    expect(thrown!.message).toContain(`id '${name}'`);
    expect(thrown!.message).toContain(`publicKey '${expectedKey}'`);
    expect(thrown!.message).toContain("keep this grant's key files");
    expect(thrown!.message).toContain("until the Agent row is confirmed absent");
    expect(thrown!.message).not.toContain("remove only this grant's key files");
    expect(thrown!.message).not.toContain("agent remove");
    expect(thrown!.message).not.toContain("127.0.0.1");
    expect(existsSync(pubPath)).toBe(true);
  });

  test("with a non-local operations URL, an unacknowledged delete keeps the key files and prints no remove step", async () => {
    const name = "advice-remote-url-delete";
    const opsUrl = REMOTE_OPS_URL;
    const { fetchImpl, calls } = mockOpsFetch({ failDelete: true });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: opsUrl, httpUrl: REMOTE_HTTP_URL, adminUser: "admin", adminPass: operatorPass() },
        { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } },
      );
    } catch (error) { thrown = error as Error; }

    const pubPath = join(keysDir, `${name}.pub`);
    const expectedKey = readFileSync(pubPath).toString("base64url");
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("deletion was not acknowledged");
    expect(thrown!.message).toContain(
      `read the Agent row through this grant's operations endpoint ${opsUrl} (database 'flair', table 'Agent', id '${name}')`,
    );
    expect(thrown!.message).toContain(`id '${name}'`);
    expect(thrown!.message).toContain(`publicKey '${expectedKey}'`);
    expect(thrown!.message).toContain("keep this grant's key files");
    expect(thrown!.message).toContain("until the Agent row is confirmed absent");
    expect(thrown!.message).not.toContain("remove only this grant's key files");
    expect(thrown!.message).not.toContain("agent remove");
    expect(thrown!.message).not.toContain("127.0.0.1");
    expect(deleteCalls(calls).map(deleteTargetId)).toEqual([name]);
    expect(existsSync(join(keysDir, `${name}.key`))).toBe(true);
    expect(existsSync(pubPath)).toBe(true);
  });

  test("with a non-local operations URL and a conflicting local target, the URL decides the advice", async () => {
    const name = "advice-remote-url-conflict";
    const opsUrl = REMOTE_OPS_URL;
    const { fetchImpl } = mockOpsFetch({ failInsertAfterCommit: true, failDelete: true });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(
        {
          name,
          keysDir,
          manifestPath,
          issuer: ISSUER,
          opsPortOrUrl: opsUrl, httpUrl: REMOTE_HTTP_URL,
          adminUser: "admin",
          adminPass: operatorPass(),
          target: ADVICE_TARGET,
        },
        { fetchImpl },
      );
    } catch (error) { thrown = error as Error; }

    const expectedKey = readFileSync(join(keysDir, `${name}.pub`)).toString("base64url");
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain(
      `read the Agent row through this grant's operations endpoint ${opsUrl} (database 'flair', table 'Agent', id '${name}')`,
    );
    expect(thrown!.message).toContain(`id '${name}'`);
    expect(thrown!.message).toContain(`publicKey '${expectedKey}'`);
    expect(thrown!.message).toContain("until the Agent row is confirmed absent");
    expect(thrown!.message).not.toContain("agent remove");
    expect(thrown!.message).not.toContain("127.0.0.1");
  });

  test("recovery advice from a custom grant directory names --keep-keys and this grant's key paths", async () => {
    const name = "custody-recovery";
    const home = realpathSync(mkdtempSync(join(tmpdir(), "flair-mcp-grant-home-")));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const defaultDir = defaultKeysDir();
      expect(defaultDir.startsWith(home)).toBe(true);
      mkdirSync(defaultDir, { recursive: true });
      const unrelated = join(defaultDir, `${name}.key`);
      writeFileSync(unrelated, "unrelated-default-key");

      const { fetchImpl } = mockOpsFetch({ failInsertAfterCommit: true, failDelete: true });
      let thrown: Error | undefined;
      try {
        await grantMcpClient(
          { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret", target: ADVICE_TARGET },
          { fetchImpl },
        );
      } catch (error) { thrown = error as Error; }

      const privPath = join(keysDir, `${name}.key`);
      const pubPath = join(keysDir, `${name}.pub`);
      expect(thrown).toBeDefined();
      expect(thrown!.message).toContain(`flair agent remove ${name} --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
      expect(thrown!.message).toContain("once the Agent row is gone, remove only this grant's key files");
      expect(thrown!.message).toContain(privPath);
      expect(thrown!.message).toContain(pubPath);
      expect(thrown!.message).not.toContain(join(defaultDir, `${name}`));
      expect(readFileSync(unrelated, "utf8")).toBe("unrelated-default-key");
      expect(existsSync(privPath)).toBe(true);
      expect(existsSync(pubPath)).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ─── mcp grant CLI wiring: recovery advice (flair#3077) ──────

describe("flair mcp grant CLI — recovery advice wiring (flair#3077)", () => {
  function opsAdviceFetch(calls: any[], answers: { recordedOpsPort?: number; prepareStatus?: number } = {}): typeof fetch {
    return (async (url: any, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/.well-known/oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            issuer: ISSUER,
            token_endpoint: `${ISSUER}/oauth/mcp/token`,
            client_id_metadata_document_supported: true,
            token_endpoint_auth_methods_supported: ["none"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push(body);
      if (body?.operation === "get_configuration") {
        return new Response(
          JSON.stringify({ http: { port: "8123" }, operationsApi: { network: { port: String(answers.recordedOpsPort ?? OPS_PORT) } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (body?.operation === "search_by_value") {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (body?.operation === "sql") {
        return new Response(JSON.stringify([{ id: "inst-local" }]), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (body?.op === "prepare" && answers.prepareStatus !== undefined) return new Response("Not found\n", { status: answers.prepareStatus });
      if (body?.op === "prepare") {
        return new Response(JSON.stringify({ op: "prepare", for: body.for, id: body.id, protocol: 1, mode: "mcpClient", version: null }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (body?.op === "insertAgent") return new Response("insert failed", { status: 500 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
  }

  async function runGrantCli(
    name: string,
    args: string[],
    fetchImpl: typeof fetch,
  ): Promise<string> {
    const previousFetch = globalThis.fetch;
    const previousExit = process.exit;
    const previousError = console.error;
    const errors: string[] = [];
    try {
      globalThis.fetch = fetchImpl;
      process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
      console.error = (...parts: unknown[]) => { errors.push(parts.join(" ")); };
      setInstancePairOsReadsForTests({
        listeners: (_port: number) => ({ kind: "listeners" as const, pids: [4242] }),
        birth: (_pid: number) => ({ kind: "birth" as const, id: "4242@100" }),
        commandLine: (_pid: number) => "node /tmp/x/node_modules/harper/dist/bin/harper.js",
      });
      const program = new Command();
      register(program);
      await expect(
        program.parseAsync(["node", "flair", "mcp", "grant", name, ...args]),
      ).rejects.toThrow("exit 1");
      return errors.join("\n");
    } finally {
      globalThis.fetch = previousFetch;
      process.exit = previousExit;
      console.error = previousError;
      setInstancePairOsReadsForTests(null);
    }
  }

  test("with --port and --ops-port, the failed insert names the bound row check and the remove command with both flags", async () => {
    const name = "cli-advice-bound";
    const calls: any[] = [];
    const stderr = await runGrantCli(name, [
      "--issuer", ISSUER, "--keys-dir", keysDir, "--manifest", manifestPath, "--admin-pass", "fixture",
      "--port", "8123", "--ops-port", String(OPS_PORT),
    ], opsAdviceFetch(calls));

    expect(stderr).toContain(`FLAIR_URL=http://127.0.0.1:8123/ flair agent show ${name} --json`);
    expect(stderr).toContain(`flair agent remove ${name} --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
    expect(calls.some((c) => c?.operation === "get_configuration")).toBe(true);
    expect(calls.some((c) => c?.op === "insertAgent")).toBe(true);
  });

  test("an accepted noncanonical --port echoes the proven canonical port in both advised commands", async () => {
    const name = "cli-advice-canonical-port";
    const calls: any[] = [];
    const stderr = await runGrantCli(name, [
      "--issuer", ISSUER, "--keys-dir", keysDir, "--manifest", manifestPath, "--admin-pass", "fixture",
      "--port", "8123.0", "--ops-port", String(OPS_PORT),
    ], opsAdviceFetch(calls));

    expect(stderr).toContain(`FLAIR_URL=http://127.0.0.1:8123/ flair agent show ${name} --json`);
    expect(stderr).toContain(`flair agent remove ${name} --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
    expect(stderr).not.toContain("8123.0");
    expect(calls.some((c) => c?.operation === "get_configuration")).toBe(true);
  });

  test("with --ops-port only, the proof still runs and the advice names the proven origin", async () => {
    const name = "cli-advice-ops";
    const calls: any[] = [];
    const stderr = await runGrantCli(name, [
      "--issuer", ISSUER, "--keys-dir", keysDir, "--manifest", manifestPath, "--admin-pass", "fixture",
      "--ops-port", String(OPS_PORT),
    ], opsAdviceFetch(calls));

    expect(stderr).toContain(`FLAIR_URL=http://127.0.0.1:8123/ flair agent show ${name} --json`);
    expect(stderr).toContain(`flair agent remove ${name} --port 8123 --ops-port ${OPS_PORT} --keep-keys`);
    expect(calls.some((c) => c?.operation === "get_configuration")).toBe(true);
  });

  test.each([
    ["without --port", []],
    ["with --port", ["--port", "8123"]],
  ] as const)("%s, a pair that is not proven refuses the grant after the proof's own read", async (_label, port) => {
    const calls: any[] = [];
    const stderr = await runGrantCli("cli-unproven", [
      "--issuer", ISSUER, "--keys-dir", keysDir, "--manifest", manifestPath, "--admin-pass", "fixture",
      ...port, "--ops-port", String(OPS_PORT),
    ], opsAdviceFetch(calls, { recordedOpsPort: OPS_PORT + 1 }));

    expect(stderr).toContain("refusing the grant before any key or Agent record write");
    expect(calls.map((c) => c?.op ?? c?.operation)).toEqual(["get_configuration"]);
    expect(existsSync(keysDir)).toBe(false);
  });

  test("a --port that is not the proven one refuses the grant and names the recorded port", async () => {
    const calls: any[] = [];
    const stderr = await runGrantCli("cli-other-port", [
      "--issuer", ISSUER, "--keys-dir", keysDir, "--manifest", manifestPath, "--admin-pass", "fixture",
      "--port", "8124", "--ops-port", String(OPS_PORT),
    ], opsAdviceFetch(calls));

    expect(stderr).toContain(`Error: --port 8124 and the operations endpoint on ${OPS_PORT} do not name one instance`);
    expect(stderr).toContain("records HTTP port 8123");
    expect(calls.map((c) => c?.op ?? c?.operation)).toEqual(["get_configuration"]);
    expect(existsSync(keysDir)).toBe(false);
  });

  test("an older server prints the upgrade sentence once, with one `Error: `", async () => {
    const stderr = await runGrantCli("cli-old-server", [
      "--issuer", ISSUER, "--keys-dir", keysDir, "--manifest", manifestPath, "--admin-pass", "fixture",
      "--ops-port", String(OPS_PORT),
    ], opsAdviceFetch([], { prepareStatus: 404 }));

    expect(stderr).toStartWith("Error: http://127.0.0.1:8123 did not accept the AgentAdminMutation prepare command");
    expect(existsSync(keysDir)).toBe(false);
  });
});

// ─── revoke: the 2c-i removal table ─────────────────────────────────────────

describe("revokeMcpClient — the 2c-i removal table", () => {
  async function granted(name: string, fetchImpl: typeof fetch): Promise<McpClientManifestEntry> {
    const { entry } = await grantMcpClient(
      { name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
      { fetchImpl },
    );
    return entry;
  }
  const params = (name: string, extra: Record<string, unknown> = {}) => ({
    name, manifestPath, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123",
    adminUser: "admin", adminPass: "s3cret", ...extra,
  });
  /** Leave the entry as one written before the key was recorded, with its public key file gone. */
  function forgetKey(entry: McpClientManifestEntry): void {
    const entries = readMcpClientManifest(manifestPath).map(({ publicKey: _omit, ...rest }) => rest);
    writeFileSync(manifestPath, JSON.stringify(entries), { mode: 0o600 });
    unlinkSync(entry.pubKeyFile);
  }

  test("deleted: prepare then one version-bound remove carrying the key file's key; keys and entry go", async () => {
    const entry = await granted("to-revoke", mockOpsFetch().fetchImpl);
    const key = readFileSync(entry.pubKeyFile).toString("base64url");

    const { fetchImpl: revokeFetch, calls } = mockOpsFetch();
    const revoked = await revokeMcpClient(params("to-revoke"), { fetchImpl: revokeFetch });

    expect(revoked.outcome).toBe("deleted");
    expect(revoked.keyCompared).toBe(true);
    expect(calls).toEqual([
      { op: "prepare", id: "to-revoke", for: "remove" },
      { op: "remove", id: "to-revoke", expectedVersion: "7", expectedPublicKey: key },
    ]);
    expect(existsSync(entry.keyFile)).toBe(false);
    expect(existsSync(entry.pubKeyFile)).toBe(false);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("404 at prepare on the entry's own issuer: local cleanup finishes (exit 0)", async () => {
    const entry = await granted("gone-at-prepare", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch, calls } = mockOpsFetch({ prepareRefusal: { status: 404, code: "agent_not_found" } });

    const result = await revokeMcpClient(params("gone-at-prepare"), { fetchImpl: revokeFetch });
    expect(result.outcome).toBe("absent");
    expect(calls).toHaveLength(1);
    expect(existsSync(entry.keyFile)).toBe(false);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("404 at remove on the entry's own issuer: local cleanup finishes (exit 0)", async () => {
    const entry = await granted("gone-at-remove", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch } = mockOpsFetch({ removeRefusal: { status: 404, code: "agent_not_found" } });

    const result = await revokeMcpClient(params("gone-at-remove"), { fetchImpl: revokeFetch });
    expect(result.outcome).toBe("absent");
    expect(existsSync(entry.keyFile)).toBe(false);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("404 on another issuer: exit 1, the text names both origins, keys and entry kept", async () => {
    const entry = await granted("other-issuer", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch } = mockOpsFetch({
      prepareRefusal: { status: 404, code: "agent_not_found" },
      metadataIssuer: "https://another.example.test",
    });

    const thrown = await revokeMcpClient(params("other-issuer"), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("http://127.0.0.1:8123");
    expect((thrown as Error).message).toContain(ISSUER);
    expect((thrown as Error).message).toContain("https://another.example.test");
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("404 with no AS metadata answer: exit 1, keys and entry kept, both origins named", async () => {
    const entry = await granted("no-metadata", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch } = mockOpsFetch({
      prepareRefusal: { status: 404, code: "agent_not_found" }, metadataUnreachable: true,
    });

    const thrown = await revokeMcpClient(params("no-metadata"), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toContain("did not answer with OAuth metadata that names an issuer");
    expect((thrown as Error).message).toContain("http://127.0.0.1:8123");
    expect((thrown as Error).message).toContain(ISSUER);
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test.each([
    { answer: "an issuer that differs only by a path", respond: () => Response.json({ issuer: `${ISSUER}/other` }), says: `publishes ${ISSUER}/other as its issuer` },
    { answer: "an error that carries the entry's issuer", respond: () => Response.json({ issuer: ISSUER }, { status: 503 }), says: "did not answer with OAuth metadata that names an issuer" },
    { answer: "an issuer that is not a string", respond: () => Response.json({ issuer: [ISSUER] }), says: "did not answer with OAuth metadata that names an issuer" },
    { answer: "an empty issuer", respond: () => Response.json({ issuer: "" }), says: "did not answer with OAuth metadata that names an issuer" },
  ])("404 where the metadata answer is $answer: keys and entry kept", async ({ respond, says }) => {
    const entry = await granted("odd-metadata", mockOpsFetch().fetchImpl);
    mockOpsFetch({ prepareRefusal: { status: 404, code: "agent_not_found" } });

    const thrown = await revokeMcpClient(params("odd-metadata"), { fetchImpl: (async () => respond()) as unknown as typeof fetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toContain(says);
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("404 where the metadata request is redirected to the issuer's own document: keys and entry kept", async () => {
    const entry = await granted("redirected", mockOpsFetch().fetchImpl);
    mockOpsFetch({ prepareRefusal: { status: 404, code: "agent_not_found" } });
    const issuer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ issuer: ISSUER }) });
    const redirecting = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.redirect(`http://127.0.0.1:${issuer.port}/`, 302) });
    const realFetch = savedGlobalFetch!;
    try {
      const thrown = await revokeMcpClient(params("redirected"), {
        fetchImpl: ((_url: unknown, init?: RequestInit) => realFetch(`http://127.0.0.1:${redirecting.port}/`, init)) as typeof fetch,
      }).catch((e: Error) => e);
      expect((thrown as Error).message).toContain("did not answer with OAuth metadata that names an issuer");
      expect(existsSync(entry.keyFile)).toBe(true);
      expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
    } finally {
      redirecting.stop(true);
      issuer.stop(true);
    }
  });

  test("404 with --keep-keys: the manifest entry goes and the key files stay (R9)", async () => {
    const entry = await granted("keep-on-404", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch } = mockOpsFetch({ removeRefusal: { status: 404, code: "agent_not_found" } });

    const result = await revokeMcpClient(params("keep-on-404", { keepKeys: true }), { fetchImpl: revokeFetch });
    expect(result.outcome).toBe("absent");
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(existsSync(entry.pubKeyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("409 stored_row_changed: exit 1, keys and entry kept, run the command again", async () => {
    const entry = await granted("row-moved", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch, calls } = mockOpsFetch({ removeRefusal: { status: 409, code: "stored_row_changed" } });

    const thrown = await revokeMcpClient(params("row-moved"), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    const key = readFileSync(entry.pubKeyFile).toString("base64url");
    expect((thrown as Error).message).toBe(
      `The row changed while this command ran, or it holds another public key than this client's (${key}); nothing was deleted. ` +
        "Run `flair mcp revoke row-moved` again with the same options. If it is refused again, compare the stored key with " +
        "`FLAIR_URL=http://127.0.0.1:8123/ flair agent show row-moved --json`: a row with another key is not the one this client was granted, or its key was replaced since.",
    );
    expect(calls).toHaveLength(2);
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("409 with no key to compare names only the row's change", async () => {
    const entry = await granted("row-moved-no-key", mockOpsFetch().fetchImpl);
    forgetKey(entry);
    const { fetchImpl: revokeFetch } = mockOpsFetch({ removeRefusal: { status: 409, code: "stored_row_changed" } });

    const thrown = await revokeMcpClient(params("row-moved-no-key"), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toBe(
      "The row changed while this command ran; nothing was deleted. Run `flair mcp revoke row-moved-no-key` again with the same options.",
    );
    expect(existsSync(entry.keyFile)).toBe(true);
  });

  test.each([
    { step: "prepare", status: 403, code: "surface_principal_dormant", caller: true },
    { step: "prepare", status: 401, code: "authentication required", caller: false },
    { step: "remove", status: 403, code: "forbidden", caller: true },
    { step: "remove", status: 401, code: "authentication required", caller: false },
  ])("a $status $code at $step keeps everything; only a 403 names the caller", async ({ step, status, code, caller }) => {
    const entry = await granted("caller-refused", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch, calls } = mockOpsFetch({ [step === "prepare" ? "prepareRefusal" : "removeRefusal"]: { status, code } });

    const thrown = await revokeMcpClient(params("caller-refused"), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toBe(
      `Server-side revoke refused (HTTP ${status} ${code}). Nothing was deleted on the server or locally. ` +
        (caller ? "This code refers to the calling administrator, not to this Agent. " : "") +
        "This request did not delete the row. Run `flair mcp revoke caller-refused` again with the same options.",
    );
    expect(calls).toHaveLength(step === "prepare" ? 1 : 2);
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test.each(["prepare", "remove"])("a 404 with another code at %s is not an absent row: keys and entry kept", async (step) => {
    const entry = await granted("other-404", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch } = mockOpsFetch({
      [step === "prepare" ? "prepareRefusal" : "removeRefusal"]: { status: 404, code: "no_such_route" },
    });

    const thrown = await revokeMcpClient(params("other-404"), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toContain("HTTP 404, unrecognized code");
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test.each(["prepare", "remove"])("a %s that is not sent deletes nothing", async (step) => {
    const entry = await granted("not-sent", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch, calls } = mockOpsFetch();
    const foreign = () => resetCommandInstanceGuards({ io: foreignLoopbackIo(), env: {} });
    if (step === "prepare") foreign();
    else {
      const inner = globalThis.fetch;
      // The served port is a foreign process's once the preparation was answered.
      globalThis.fetch = (async (url: any, init?: RequestInit) => { const res = await inner(url, init); foreign(); return res; }) as typeof fetch;
    }

    const thrown = await revokeMcpClient(params("not-sent"), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toStartWith(step === "prepare" ? "The revoke of Agent 'not-sent' was not sent (" : "The revoke request was not sent (");
    expect((thrown as Error).message).toContain("Run this command where it can see Harper's own listener");
    expect((thrown as Error).message).toEndWith("nothing was deleted on the server or locally.");
    expect(calls.map((c) => c.op)).toEqual(step === "prepare" ? [] : ["prepare"]);
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("unconfirmed remove (write_outcome_unknown): exit 1, keys and entry kept, recheck after an unknown outcome", async () => {
    const entry = await granted("maybe-gone", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch } = mockOpsFetch({ removeRefusal: { status: 503, code: "write_outcome_unknown" } });

    const thrown = await revokeMcpClient(params("maybe-gone", { adminUser: "ops admin", opsPortOrUrl: 29925 }), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toContain("The revoke of Agent 'maybe-gone' could not be confirmed (HTTP 503 write_outcome_unknown)");
    expect((thrown as Error).message).toContain("Key files and manifest entry were kept.");
    expect((thrown as Error).message).toEndWith(
      "\nInspect the principal's state, then recheck on the same worker: " +
        "flair principal recheck --ops-port 29925 --admin-user 'ops admin' --admin-pass-file '<path>' -- maybe-gone\n" +
        "If the row is absent and fenced, inspect the outcome before restarting the worker.",
    );
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("a lost answer (the connection closes) keeps the keys, the entry and says the row may or may not exist", async () => {
    const entry = await granted("lost-answer", mockOpsFetch().fetchImpl);
    const closed = (async (_url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.op === "prepare") {
        return Response.json({ op: "prepare", for: "remove", id: body.id, protocol: 1, mode: null, version: "7" });
      }
      throw new TypeError("fetch failed: the connection closed");
    }) as typeof fetch;

    globalThis.fetch = closed;
    const thrown = await revokeMcpClient(params("lost-answer"), { fetchImpl: closed }).catch((e: Error) => e);
    expect((thrown as Error).message).toContain("could not be confirmed (transport error");
    expect((thrown as Error).message).toContain("the row may or may not exist");
    expect((thrown as Error).message).toContain("Key files and manifest entry were kept.");
    expect((thrown as Error).message).not.toContain("recheck");
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("an unconfirmed preparation changed nothing and set no fence: no recheck", async () => {
    const entry = await granted("prep-unknown", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch } = mockOpsFetch({ failPrepare: { status: 500, error: "write_outcome_unknown" } });

    const thrown = await revokeMcpClient(params("prep-unknown"), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toContain("Could not confirm the revoke's preparation of Agent 'prep-unknown'");
    expect((thrown as Error).message).toContain("nothing was deleted");
    expect((thrown as Error).message).not.toContain("recheck");
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("an older server's prepare answer sends nothing further and says the client stays active", async () => {
    const entry = await granted("old-server", mockOpsFetch().fetchImpl);
    const { fetchImpl: revokeFetch, calls } = mockOpsFetch({ prepareRefusal: { status: 400, code: "invalid_agent_command" } });

    const thrown = await revokeMcpClient(params("old-server", { adminUser: "ops admin", opsPortOrUrl: 29925 }), { fetchImpl: revokeFetch }).catch((e: Error) => e);
    expect((thrown as Error).message).toContain("did not accept the AgentAdminMutation prepare command");
    expect((thrown as Error).message).toContain("The client stays active there until the instance is upgraded and this revoke has run again");
    expect((thrown as Error).message).toContain("`flair principal disable --ops-port 29925 --admin-user 'ops admin' --admin-pass-file '<path>' -- old-server` deactivates its Agent");
    expect((thrown as Error).message).toContain("a token whose subject is linked to that Agent");
    expect(calls).toHaveLength(1);
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("an entry whose key file is gone compares the key it recorded", async () => {
    const entry = await granted("recorded-key", mockOpsFetch().fetchImpl);
    const recorded = readFileSync(entry.pubKeyFile).toString("base64url");
    unlinkSync(entry.pubKeyFile);

    const { fetchImpl: revokeFetch, calls } = mockOpsFetch();
    const result = await revokeMcpClient(params("recorded-key"), { fetchImpl: revokeFetch });

    expect(result.keyCompared).toBe(true);
    expect(calls[1]).toEqual({ op: "remove", id: "recorded-key", expectedVersion: "7", expectedPublicKey: recorded });
  });

  test.each([31, 33])("a damaged key file of %d bytes is not compared; the recorded key is", async (length) => {
    const entry = await granted("damaged-key", mockOpsFetch().fetchImpl);
    const recorded = readFileSync(entry.pubKeyFile).toString("base64url");
    writeFileSync(entry.pubKeyFile, Buffer.alloc(length, 7));

    const { fetchImpl: revokeFetch, calls } = mockOpsFetch();
    await revokeMcpClient(params("damaged-key"), { fetchImpl: revokeFetch });
    expect(calls[1].expectedPublicKey).toBe(recorded);
  });

  test("the key file's key is the one compared when the entry records another", async () => {
    const entry = await granted("rotated", mockOpsFetch().fetchImpl);
    writeFileSync(entry.pubKeyFile, Buffer.alloc(32, 7));

    const { fetchImpl: revokeFetch, calls } = mockOpsFetch();
    await revokeMcpClient(params("rotated"), { fetchImpl: revokeFetch });
    expect(calls[1].expectedPublicKey).toBe(Buffer.alloc(32, 7).toString("base64url"));
  });

  test("an entry without a recorded key whose file is gone still revokes and says the key could not be compared", async () => {
    const entry = await granted("no-key-source", mockOpsFetch().fetchImpl);
    forgetKey(entry);

    const { fetchImpl: revokeFetch, calls } = mockOpsFetch();
    const result = await revokeMcpClient(params("no-key-source"), { fetchImpl: revokeFetch });

    expect(result.keyCompared).toBe(false);
    expect(calls[1]).toEqual({ op: "remove", id: "no-key-source", expectedVersion: "7" });
    expect(result.outcome).toBe("deleted");
  });

  test("unknown name → McpClientNotFoundError, no network call at all", async () => {
    let called = false;
    const fetchImpl = (async () => { called = true; return new Response("{}", { status: 200 }); }) as typeof fetch;
    await expect(
      revokeMcpClient(
        { name: "never-granted", manifestPath, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      ),
    ).rejects.toThrow(McpClientNotFoundError);
    expect(called).toBe(false);
  });

  test("--keep-keys on a confirmed delete: the entry goes and the key files stay", async () => {
    const entry = await granted("keep-me", mockOpsFetch().fetchImpl);

    const { fetchImpl: revokeFetch } = mockOpsFetch();
    await revokeMcpClient(params("keep-me", { keepKeys: true }), { fetchImpl: revokeFetch });

    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test.each([
    { outcome: "deleted", keepKeys: false, undeletable: true, says: "Agent 'half-done' was deleted on http://127.0.0.1:8123." },
    { outcome: "absent", keepKeys: false, undeletable: false, says: "Agent 'half-done' does not exist on http://127.0.0.1:8123." },
    { outcome: "absent", keepKeys: true, undeletable: false, says: "Agent 'half-done' does not exist on http://127.0.0.1:8123." },
  ])("a manifest write that fails after $outcome (keepKeys: $keepKeys, undeletable: $undeletable) says what is left, and a second run finishes", async ({ outcome, keepKeys, undeletable, says }) => {
    const entry = await granted("half-done", mockOpsFetch().fetchImpl);
    const absent = { prepareRefusal: { status: 404, code: "agent_not_found" } };
    if (undeletable) { unlinkSync(entry.keyFile); mkdirSync(entry.keyFile); }
    const { fetchImpl } = mockOpsFetch(outcome === "absent" ? absent : {});

    const thrown = await revokeMcpClient(params("half-done", { keepKeys }), {
      fetchImpl, writeManifestData: () => { throw new Error("manifest disk is full"); },
    }).catch((e: Error) => e);
    const keys = keepKeys
      ? "Local key files were kept (--keep-keys)."
      : undeletable
        ? `Removed local key files: ${entry.pubKeyFile}. Could not remove: ${entry.keyFile}.`
        : `Removed local key files: ${entry.keyFile}, ${entry.pubKeyFile}.`;
    expect((thrown as Error).message).toBe(
      `${says} Updating manifest ${manifestPath} failed (manifest disk is full). ${keys} ` +
        "The manifest still needs updating: correct that, then run `flair mcp revoke half-done` again with the same options." +
        (outcome === "deleted" ? ` If that run cannot confirm ${ISSUER} as this instance's issuer, remove the entry 'half-done' from the manifest yourself.` : ""),
    );
    expect(existsSync(entry.pubKeyFile)).toBe(keepKeys);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);

    const { fetchImpl: second } = mockOpsFetch(absent);
    expect(await revokeMcpClient(params("half-done", { keepKeys }), { fetchImpl: second })).toMatchObject({
      outcome: "absent", keyFilesLeft: undeletable ? [entry.keyFile] : [],
    });
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("a manifest write that fails with no key file left to remove says that none was removed", async () => {
    const entry = await granted("no-files", mockOpsFetch().fetchImpl);
    unlinkSync(entry.keyFile);
    unlinkSync(entry.pubKeyFile);
    const { fetchImpl } = mockOpsFetch();
    const thrown = await revokeMcpClient(params("no-files"), {
      fetchImpl, writeManifestData: () => { throw new Error("manifest disk is full"); },
    }).catch((e: Error) => e);
    expect((thrown as Error).message).toContain("(manifest disk is full). No local key files were removed. The manifest");
  });

  /** Drive the real `flair mcp revoke` action over a mocked guard + server. */
  async function runRevokeCli(
    name: string,
    args: string[],
    server: typeof fetch,
    servedPort = "8123",
  ): Promise<{ code: number; out: string; err: string }> {
    const previousFetch = globalThis.fetch;
    const previousExit = process.exit;
    const previousError = console.error;
    const previousLog = console.log;
    const out: string[] = [];
    const err: string[] = [];
    let code = 0;
    try {
      globalThis.fetch = (async (url: any, init?: RequestInit) => {
        const href = String(url);
        if (href.includes("/.well-known/oauth-authorization-server")) {
          return new Response(JSON.stringify({
            issuer: ISSUER, token_endpoint: `${ISSUER}/oauth/mcp/token`,
            client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ["none"],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (body?.operation === "get_configuration") {
          return new Response(JSON.stringify({ http: { port: servedPort }, operationsApi: { network: { port: String(OPS_PORT) } } }), {
            status: 200, headers: { "Content-Type": "application/json" },
          });
        }
        return server(url, init);
      }) as typeof fetch;
      process.exit = ((c: number) => { code = c; throw new Error(`exit ${c}`); }) as typeof process.exit;
      console.error = (...parts: unknown[]) => { err.push(parts.join(" ")); };
      console.log = (...parts: unknown[]) => { out.push(parts.join(" ")); };
      setInstancePairOsReadsForTests({
        listeners: (_port: number) => ({ kind: "listeners" as const, pids: [4242] }),
        birth: (_pid: number) => ({ kind: "birth" as const, id: "4242@100" }),
        commandLine: (_pid: number) => "node /tmp/x/node_modules/harper/dist/bin/harper.js",
      });
      const program = new Command();
      register(program);
      try {
        await program.parseAsync(["node", "flair", "mcp", "revoke", name, ...args]);
      } catch (e) {
        if (!(e instanceof Error) || !e.message.startsWith("exit ")) throw e;
      }
      return { code, out: out.join("\n"), err: err.join("\n") };
    } finally {
      globalThis.fetch = previousFetch;
      process.exit = previousExit;
      console.error = previousError;
      console.log = previousLog;
      setInstancePairOsReadsForTests(null);
    }
  }

  test("the command exits 0 after a confirmed delete and says the Memory and Soul rows were not removed", async () => {
    const entry = await granted("cli-deleted", mockOpsFetch().fetchImpl);
    const { fetchImpl: server } = mockOpsFetch();
    const run = await runRevokeCli("cli-deleted", [
      "--issuer", ISSUER, "--manifest", manifestPath, "--admin-pass", "fixture", "--ops-port", String(OPS_PORT),
    ], server);
    expect(run.code).toBe(0);
    expect(run.out).toEndWith(
      "Machine client 'cli-deleted' revoked (server-side Agent record deleted and local keys removed).\n" +
        "Memory and Soul rows stored under 'cli-deleted' were not removed.",
    );
    expect(existsSync(entry.keyFile)).toBe(false);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  const cliArgs = () => ["--issuer", ISSUER, "--manifest", manifestPath, "--admin-pass", "fixture", "--ops-port", String(OPS_PORT)];
  const absentServer = () => mockOpsFetch({ prepareRefusal: { status: 404, code: "agent_not_found" } }).fetchImpl;

  test("the command exits 0 for an absent row and prints only that nothing was deleted there", async () => {
    const entry = await granted("cli-absent", mockOpsFetch().fetchImpl);
    forgetKey(entry);
    const run = await runRevokeCli("cli-absent", cliArgs(), absentServer());
    expect(run.code, run.err).toBe(0);
    expect(run.out).toBe("Agent 'cli-absent' does not exist on http://127.0.0.1:8123; nothing was deleted there. Local cleanup finished.");
    expect(readMcpClientManifest(manifestPath)).toHaveLength(0);
  });

  test("the command names a key file it could not delete, after a deletion and for an absent row", async () => {
    for (const outcome of ["deleted", "absent"]) {
      const entry = await granted(`cli-left-${outcome}`, mockOpsFetch().fetchImpl);
      unlinkSync(entry.keyFile);
      mkdirSync(entry.keyFile);
      const run = await runRevokeCli(entry.name, cliArgs(), outcome === "deleted" ? mockOpsFetch().fetchImpl : absentServer());
      expect(run.code, run.err).toBe(0);
      expect(run.out).toContain(outcome === "deleted"
        ? `(server-side Agent record deleted; could not remove ${entry.keyFile}: delete them yourself).`
        : `nothing was deleted there. The manifest entry was removed; could not remove ${entry.keyFile}: delete them yourself.`);
    }
  });

  test("the command with --keep-keys, and no key to compare, says both", async () => {
    const entry = await granted("cli-keep", mockOpsFetch().fetchImpl);
    forgetKey(entry);
    const run = await runRevokeCli("cli-keep", [...cliArgs(), "--keep-keys"], mockOpsFetch().fetchImpl);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("(server-side Agent record deleted; local keys kept).");
    expect(run.out).toEndWith("The stored key could not be compared: neither the client's public key file nor its manifest entry held one.");
    expect(existsSync(entry.keyFile)).toBe(true);
  });

  test("a --port that the operations port's instance does not serve refuses before any command, with keys and entry kept", async () => {
    const entry = await granted("cli-wrong-port", mockOpsFetch().fetchImpl);
    const { fetchImpl: server, calls } = mockOpsFetch();
    const run = await runRevokeCli("cli-wrong-port", [...cliArgs(), "--port", "8123"], server, "9999");
    expect(run.code).toBe(1);
    expect(run.err).toContain("--port 8123 does not match --ops-port 19925's HTTP endpoint 9999; refusing deletion.");
    expect(run.err.split("\n")).toHaveLength(1);
    expect(calls).toEqual([]);
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });

  test("the command exits 1 with the row-changed text when the server refuses 409", async () => {
    const entry = await granted("cli-moved", mockOpsFetch().fetchImpl);
    const { fetchImpl: server } = mockOpsFetch({ removeRefusal: { status: 409, code: "stored_row_changed" } });
    const run = await runRevokeCli("cli-moved", [
      "--issuer", ISSUER, "--manifest", manifestPath, "--admin-pass", "fixture", "--ops-port", String(OPS_PORT),
    ], server);
    expect(run.code).toBe(1);
    expect(run.err).toContain("The row changed while this command ran, or it holds another public key than this client's (");
    expect(run.err).toContain("Run `flair mcp revoke cli-moved` again");
    expect(existsSync(entry.keyFile)).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toHaveLength(1);
  });
});

// ─── list ────────────────────────────────────────────────────────────────────

describe("readMcpClientManifest — list output", () => {
  test("empty/missing manifest → empty array, no throw", () => {
    expect(readMcpClientManifest(join(dir, "does-not-exist.json"))).toEqual([]);
  });

  test("malformed manifest JSON → treated as empty, never throws", () => {
    writeFileSync(manifestPath, "{ not valid json", { mode: 0o600 });
    expect(readMcpClientManifest(manifestPath)).toEqual([]);
  });

  test("returns every granted entry with name + client_id + status + the stored createdAt", async () => {
    const { fetchImpl: f1 } = mockOpsFetch({ storedCreatedAt: "2026-07-01T00:00:00.000Z" });
    await grantMcpClient(
      { name: "alpha", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
      { fetchImpl: f1, now: () => "2020-01-01T00:00:00.000Z" },
    );
    const { fetchImpl: f2 } = mockOpsFetch({ storedCreatedAt: "2026-07-02T00:00:00.000Z" });
    await grantMcpClient(
      { name: "beta", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
      { fetchImpl: f2, now: () => "2020-01-01T00:00:00.000Z" },
    );

    const entries = readMcpClientManifest(manifestPath);
    expect(entries.map((e) => e.name)).toEqual(["alpha", "beta"]);
    for (const e of entries) {
      expect(e.clientId).toBe(`${ISSUER}/MCPClientMetadata/${e.name}`);
      expect(e.status).toBe("active");
      expect(e.publicKey).toBe(readFileSync(e.pubKeyFile).toString("base64url"));
    }
    expect(entries.map((e) => e.createdAt)).toEqual(["2026-07-01T00:00:00.000Z", "2026-07-02T00:00:00.000Z"]);
  });

  test("defaultMcpClientManifestPath is under ~/.flair", () => {
    expect(defaultMcpClientManifestPath()).toContain(join(".flair", "mcp-clients.json"));
  });
});

// ─── buildMcpGrantConfig — no key material, ever ────────────────────────────

describe("buildMcpGrantConfig — printed config never carries key material", () => {
  test("references the key file path, never a raw key or a working static bearer token", () => {
    const config = buildMcpGrantConfig({ name: "svc", resource: `${ISSUER}/mcp`, keyFile: "/home/x/.flair/keys/svc.key" });
    const serialized = JSON.stringify(config);
    expect(serialized).toContain("/home/x/.flair/keys/svc.key");
    expect(serialized).not.toMatch(/"privateKey"|"secretKey"|"seed"/i);
    // The Authorization value is a documented placeholder, not a real token —
    // it must not look like an opaque credential (no base64url-ish long token).
    expect((config as any).mcpServers.svc.headers.Authorization).toContain("flair mcp token");
  });
});

// ─── no key material on stdout ──────────────────────────────────────────────

describe("grant — no key material ever reaches console output", () => {
  test("capturing every console.log/console.error during a grant call finds no raw key bytes", async () => {
    const { fetchImpl } = mockOpsFetch();
    const logs: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: any[]) => { logs.push(args.map(String).join(" ")); };
    console.error = (...args: any[]) => { logs.push(args.map(String).join(" ")); };

    let entry: McpClientManifestEntry;
    try {
      const result = await grantMcpClient(
        { name: "quiet", keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT, httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret" },
        { fetchImpl },
      );
      entry = result.entry;
      // grantMcpClient itself performs NO console output at all — the CLI
      // action layer does the printing. Assert that invariant directly.
      expect(logs).toHaveLength(0);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }

    // Belt-and-suspenders: the raw private key bytes (base64) never appear
    // in anything that was logged (there was nothing logged, but if that
    // ever regresses, this catches leakage specifically).
    const rawKeyBase64 = readFileSync(entry!.keyFile).toString("base64");
    for (const line of logs) {
      expect(line).not.toContain(rawKeyBase64);
    }
  });
});

// ─── 2c-i: the grant and rollback outcome table ─────────────────────────────

describe("flair mcp grant — 2c-i outcomes", () => {
  const params = (name: string, extra: Record<string, unknown> = {}) => ({
    name, keysDir, manifestPath, issuer: ISSUER, opsPortOrUrl: OPS_PORT,
    httpUrl: "http://127.0.0.1:8123", adminUser: "admin", adminPass: "s3cret", ...extra,
  });

  test("an older server refuses the preparation, with no key file and no manifest entry", async () => {
    // A server with the route and not the purpose, then two without the route.
    for (const answer of [
      { failPrepare: { status: 400, error: "invalid_agent_command" } },
      { untypedPrepareStatus: 404 },
      { untypedPrepareStatus: 405 },
    ]) {
      const { fetchImpl, calls } = mockOpsFetch(answer);
      const failure = await grantMcpClient(params("old-server"), { fetchImpl }).then(() => undefined, (error: Error) => error);
      // The whole start of the sentence: the CLI action puts its own `Error: ` before it.
      expect(failure?.message).toStartWith(
        `http://127.0.0.1:8123 did not accept the AgentAdminMutation prepare command, so this CLI cannot create the machine client for ${ISSUER} there. Upgrade the instance`,
      );
      expect(existsSync(keysDir)).toBe(false);
      expect(existsSync(manifestPath)).toBe(false);
      expect(calls.map((c) => c.op ?? c.operation)).toEqual(["search_by_value", "prepare"]);
    }
  });

  test.each([
    ["a listed refusal", { status: 403, error: "forbidden" }],
    ["an unlisted answer", { status: 503, error: "agent_busy" }],
  ] as const)("a preparation that gets %s writes nothing and says so", async (_label, failPrepare) => {
    const { fetchImpl, calls } = mockOpsFetch({ failPrepare });
    await expect(grantMcpClient(params("prepare-refused"), { fetchImpl })).rejects.toThrow(
      `The grant of 'prepare-refused' was not started (HTTP ${failPrepare.status} ${failPrepare.error}). Nothing was written.`,
    );
    expect(existsSync(keysDir)).toBe(false);
    expect(existsSync(manifestPath)).toBe(false);
    expect(calls.map((c) => c.op ?? c.operation)).toEqual(["search_by_value", "prepare"]);
  });

  test("a grant without the served HTTP origin is refused before any request or file", async () => {
    for (const httpUrl of [undefined, ""]) {
      const { fetchImpl, calls } = mockOpsFetch();
      await expect(grantMcpClient(params("no-origin", { httpUrl }), { fetchImpl })).rejects.toThrow(
        "Refusing the grant of 'no-origin': the served HTTP origin is required to create its Agent row; nothing was written.",
      );
      expect(calls).toEqual([]);
      expect(existsSync(keysDir)).toBe(false);
    }
  });

  test("a create that is not sent removes the key files", async () => {
    const { fetchImpl, calls } = mockOpsFetch();
    // The guard accepts the preparation; the served port is a foreign process's before the create.
    setAgentKeyFileTestHooks({ beforePublish: () => { resetCommandInstanceGuards({ io: foreignLoopbackIo(), env: {} }); } });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(params("not-sent"), { fetchImpl });
    } catch (error) { thrown = error as Error; }
    expect(thrown?.message).toContain("The insert of Agent 'not-sent' was not sent (");
    expect(thrown?.message).toEndWith("; its key files were removed.");
    expect(readdirSync(keysDir)).toEqual([]);
    expect(calls.map((c) => c.op ?? c.operation)).toEqual(["search_by_value", "prepare"]);
  });

  test.each(["agent_busy", "write_outcome_unknown"])("a create answered 503 %s sends no delete and keeps both key files", async (error) => {
    const name = `unconfirmed-${error.replace(/_/g, "-")}`;
    const { fetchImpl, calls } = mockOpsFetch({ refuseInsert: { status: 503, error } });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(params(name, { adminUser: "ops admin" }), { fetchImpl });
    } catch (caught) { thrown = caught as Error; }
    expect(thrown?.message).toContain(
      `HTTP 503 ${error}; the insert of Agent '${name}' on http://127.0.0.1:8123 was sent but not acknowledged`,
    );
    expect(thrown?.message).toContain(completeRemovalAdvice(name, join(keysDir, `${name}.pub`)));
    expect(existsSync(join(keysDir, `${name}.key`))).toBe(true);
    expect(deleteCalls(calls)).toEqual([]);
    expect(existsSync(manifestPath)).toBe(false);
    // Only an id the server may have fenced gets the recheck step.
    const recheck = `flair principal recheck --ops-port ${OPS_PORT} --admin-user 'ops admin' --admin-pass-file '<path>' -- ${name}\n` +
      "If the row is absent and fenced, inspect the outcome before restarting the worker.";
    if (error === "write_outcome_unknown") expect(thrown?.message).toContain(recheck);
    else expect(thrown?.message).not.toContain("recheck");
  });

  test("the recheck step of a non-local grant names its served origin", async () => {
    const { fetchImpl } = mockOpsFetch({ refuseInsert: { status: 503, error: "write_outcome_unknown" } });
    await expect(
      grantMcpClient(params("remote-unknown", { opsPortOrUrl: REMOTE_OPS_URL, httpUrl: REMOTE_HTTP_URL, adminPass: operatorPass() }), { fetchImpl }),
    ).rejects.toThrow("flair principal recheck --instance https://remote.example --admin-user admin --admin-pass-file '<path>' -- remote-unknown");
  });

  test("a 409 agent_already_exists refuses the create, removes the key files and sends no delete", async () => {
    const { fetchImpl, calls } = mockOpsFetch({ refuseInsert: { status: 409, error: "agent_already_exists" } });
    await expect(grantMcpClient(params("taken"), { fetchImpl })).rejects.toThrow(
      "The server at http://127.0.0.1:8123 refused to create Agent 'taken' (HTTP 409 agent_already_exists); this grant created no row and its key files were removed.",
    );
    expect(existsSync(join(keysDir, "taken.key"))).toBe(false);
    expect(existsSync(join(keysDir, "taken.pub"))).toBe(false);
    expect(readMcpClientManifest(manifestPath)).toEqual([]);
    expect(deleteCalls(calls)).toEqual([]);
  });

  test("the rollback sends the insert's version and never prepares again", async () => {
    const { fetchImpl, calls } = mockOpsFetch();
    await expect(
      grantMcpClient(params("rollback-version"), { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } }),
    ).rejects.toThrow("was deleted and its key files were removed");
    const prepares = calls.filter((c) => c.op === "prepare");
    expect(prepares).toHaveLength(1);
    expect(deleteCalls(calls)).toHaveLength(1);
    expect(deleteCalls(calls)[0]).toEqual({ op: "remove", id: "rollback-version", expectedVersion: "1" });
  });

  test.each([
    ["a null version", { nullVersion: true }],
    ["no version", { omitVersion: true }],
  ] as const)("a create that answers %s is not rolled back: no delete is sent and the key files stay", async (_label, answer) => {
    const name = "no-version";
    const { fetchImpl, calls } = mockOpsFetch(answer);
    let thrown: Error | undefined;
    try {
      await grantMcpClient(params(name), { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } });
    } catch (error) { thrown = error as Error; }
    expect(thrown?.message).toContain(
      `Agent '${name}' was created but no stored version could be read, so it was not deleted and its key files were kept`,
    );
    expect(thrown?.message).toContain(completeRemovalAdvice(name, join(keysDir, `${name}.pub`)));
    expect(deleteCalls(calls)).toEqual([]);
    expect(existsSync(join(keysDir, `${name}.key`))).toBe(true);
  });

  test("a rollback answered 404 agent_not_found says the row is gone and removes the key files; an untyped 404 keeps them", async () => {
    for (const [name, deleteResultBody, gone] of [
      ["rollback-gone", { error: "agent_not_found" }, true],
      ["rollback-untyped", {}, false],
    ] as const) {
      const { fetchImpl, calls } = mockOpsFetch({ deleteResultBody, deleteResultStatus: 404 });
      let thrown: Error | undefined;
      try {
        await grantMcpClient(params(name), { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } });
      } catch (error) { thrown = error as Error; }
      if (gone) expect(thrown?.message).toEndWith(`; Agent '${name}' no longer exists; its key files were removed.`);
      else expect(thrown?.message).toContain("deletion was not acknowledged (HTTP 404)");
      expect(thrown?.message).not.toContain("the row changed");
      expect(existsSync(join(keysDir, `${name}.key`))).toBe(!gone);
      expect(existsSync(join(keysDir, `${name}.pub`))).toBe(!gone);
      expect(deleteCalls(calls)).toHaveLength(1);
    }
  });

  test("a rollback refused 409 stored_row_changed keeps the key files and says the row changed", async () => {
    const { fetchImpl } = mockOpsFetch({
      deleteResultBody: { error: "stored_row_changed" }, deleteResultStatus: 409,
    });
    let thrown: Error | undefined;
    try {
      await grantMcpClient(params("rollback-changed"), { fetchImpl, writeManifestData: () => { throw new Error("injected manifest write failure"); } });
    } catch (error) { thrown = error as Error; }
    expect(thrown).toBeDefined();
    expect(thrown!.message).toContain("HTTP 409 stored_row_changed");
    expect(thrown!.message).toContain("the row changed after this grant created it, so it was not deleted");
    expect(existsSync(join(keysDir, "rollback-changed.key"))).toBe(true);
    expect(existsSync(join(keysDir, "rollback-changed.pub"))).toBe(true);
    expect(readMcpClientManifest(manifestPath)).toEqual([]);
  });
});
