/**
 * flair#2126 — `flair agent add` on an id that already exists must not print
 * `registered` while the stored public key stays unchanged.
 *
 * Isolated because it drives the process-global commander program.
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { chmodSync, fstatSync, realpathSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nacl from "tweetnacl";
import { randomBytes } from "node:crypto";
import { program } from "../../src/cli.js";
import { setAgentKeyFileTestHooks } from "../../src/lib/agent-key-file.js";

interface AgentRow {
  id: string;
  name: string;
  publicKey: string;
}

let tmpHome: string;
let keysDir: string;
const originalFetch = globalThis.fetch;
let restoreGuard: () => void;
const baseUrl = "http://127.0.0.1:21260";
const target = "http://127.0.0.1:21261";
let table: Map<string, AgentRow>;
let ops: string[];
/** When set, an insert returns OK but stores this public key instead of the one sent. */
let storePublicKey: string | null;
/** When set, an insert returns OK and stores nothing. */
let skipInsert: boolean;
/**
 * How Agent searches answer.
 * `table`: the stored row, or `[]` when that id is absent.
 * `empty-body`, `unreadable`, `malformed`, and `unexpected-id`: that response on every search.
 * `row-without-key`, `row-missing-name`, and `row-non-string-name`: the named row in the create response.
 */
let searchMode:
  | "table"
  | "empty-body"
  | "unreadable"
  | "malformed"
  | "unexpected-id"
  | "row-without-key"
  | "row-missing-name"
  | "row-non-string-name";

beforeEach(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), "flair-2126-"));
  keysDir = join(tmpHome, "keys");
  table = new Map();
  ops = [];
  storePublicKey = null;
  skipInsert = false;
  searchMode = "table";

  restoreGuard = simulateProvableInstances();
  globalThis.fetch = (async (url, init) => {
    if (String(url) !== baseUrl + "/" && String(url) !== target + "/AgentAdminMutation") throw new Error("wrong destination");
    const body = JSON.parse(String(init?.body));
    const { id, op, operation } = body;
    ops.push(operation ?? op);
    if (operation === "search_by_value" && body.table === "Agent") {
      if (searchMode === "empty-body") return new Response("");
      if (searchMode === "unreadable") return Response.error();
      if (searchMode === "malformed") return Response.json([{ name: "no-id" }]);
      if (searchMode === "unexpected-id") return Response.json([{ id: "someone-else", name: "someone-else", publicKey: "other-key" }]);
      const row = table.get(body.search_value);
      return Response.json(row ? [row] : []);
    }
    if (op === "prepare") {
      return Response.json({ ...body, protocol: 1, version: null, mode: "bootstrap" });
    }
    if (op !== "insertAgent") throw new Error("unexpected command");
    const now = new Date().toISOString();
    const stored = { id, name: id, displayName: id, kind: "agent", type: "agent", status: "active",
      admin: false, defaultTrustTier: "unverified", originatorInstanceId: null, createdAt: now, updatedAt: now,
      publicKey: storePublicKey ?? body.publicKey };
    if (skipInsert) return Response.json({ op, effect: "inserted", inserted_hashes: [], skipped_hashes: [id], stored });
    if (searchMode === "row-without-key") stored.publicKey = undefined;
    if (searchMode === "row-missing-name") stored.name = undefined;
    if (searchMode === "row-non-string-name") stored.name = 12;
    table.set(id, stored);
    return Response.json({ op, effect: "inserted", inserted_hashes: [id], skipped_hashes: [], stored });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  restoreGuard();
  rmSync(tmpHome, { recursive: true, force: true });
});

async function agentAdd(id: string, flags = ["--target", target, "--ops-target", baseUrl]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map((a) => String(a)).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.map((a) => String(a)).join(" "));
  });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`);
  }) as typeof process.exit;
  const previousCode = process.exitCode;
  process.exitCode = 0;
  let code = 0;
  try {
    await program.parseAsync([
      "node",
      "flair",
      "agent",
      "add",
      id,
      ...flags,
      "--admin-pass",
      "throwaway-admin-pass-not-a-secret",
      "--keys-dir",
      keysDir,
    ]);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const match = message.match(/^process\.exit\((\d+)\)$/);
    if (!match) throw err;
    code = Number(match[1]);
  } finally {
    code ||= Number(process.exitCode);
    process.exitCode = previousCode;
    process.exit = origExit;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

function outputHasRegistered(stdout: string, stderr: string): boolean {
  return stdout.includes("registered") || stderr.includes("registered");
}

describe("flair#2126 — agent add does not claim a registration it did not store", () => {
  test("an existing id is refused, nothing is written, and the message names the remedy", async () => {
    const id = "taken-2126";
    table.set(id, { id, name: id, publicKey: "existing-public-key" });
    mkdirSync(keysDir, { recursive: true });
    const keyPath = join(keysDir, `${id}.key`);
    const prior = randomBytes(32);
    writeFileSync(keyPath, prior);

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Agent '${id}'`);
    expect(result.stderr).toContain(`flair agent rotate-key ${id}`);
    expect(result.stderr).toContain(`flair agent remove ${id}`);
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
    expect(ops).toEqual(["search_by_value"]);
    expect(table.get(id)?.publicKey).toBe("existing-public-key");
    expect(readFileSync(keyPath).equals(prior)).toBe(true);
    expect(existsSync(join(keysDir, `${id}.pub`))).toBe(false);
  });

  test("a new id registers only the public key the read-back returned", async () => {
    const id = "fresh-2126";
    const result = await agentAdd(id);

    expect(result.code).toBe(0);
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
    const stored = table.get(id);
    expect(stored).toBeDefined();
    expect(result.stdout).toContain("registered");
    expect(result.stdout).toContain(`Public key:  ${stored!.publicKey}`);
    expect(existsSync(join(keysDir, `${id}.key`))).toBe(true);
    expect(readFileSync(join(keysDir, `${id}.key`)).length).toBe(32);
  });

  test("an owner-only key is reused and the banner names the stored agent", async () => {
    const id = "reuse-2126";
    mkdirSync(keysDir);
    const path = join(keysDir, id + ".key");
    const seed = randomBytes(32);
    writeFileSync(path, seed, { mode: 0o400 });
    const expected = Buffer.from(nacl.sign.keyPair.fromSeed(seed).publicKey).toString("base64url");
    const result = await agentAdd(id, ["--target", target, "--ops-target", baseUrl, "--name", "Requested"]);
    expect(result.code, result.stderr).toBe(0);
    expect(readFileSync(path).equals(seed)).toBe(true);
    expect(table.get(id)?.publicKey).toBe(expected);
    expect(result.stdout).toContain(`Agent '${id}' (${id}) registered`);
    expect(result.stdout).not.toContain("Requested");
  });

  test("an insert that is skipped cannot produce a success message", async () => {
    const id = "skipped-2126";
    skipInsert = true;

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
    expect(table.has(id)).toBe(false);
    expect(result.stderr).toContain("malformed success answer");
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
  });

  test("an insert that stores a different public key cannot produce a success message", async () => {
    const id = "mismatch-2126";
    storePublicKey = "stored-public-key-not-the-one-written";

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
    expect(table.get(id)?.publicKey).toBe("stored-public-key-not-the-one-written");
    expect(result.stderr).toContain("malformed success answer");
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
    expect(result.stdout).not.toContain("stored-public-key-not-the-one-written");
    expect(result.stderr).toContain(join(keysDir, `${id}.key`));
  });

  test("a read-back row without a usable public key is not reported as a missing row", async () => {
    const id = "nokey-2126";
    searchMode = "row-without-key";

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
    expect(result.stderr).not.toContain(`no Agent row for '${id}'`);
    expect(result.stderr).toContain("malformed success answer");
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
  });

  test("a read-back row with a matching public key and no name cannot print registered", async () => {
    const id = "noname-2126";
    searchMode = "row-missing-name";

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
    expect(result.stderr).toContain("malformed success answer");
    expect(result.stderr).not.toContain("no Agent row");
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
  });

  test("a read-back row with a matching public key and a non-string name cannot print registered", async () => {
    const id = "badname-2126";
    searchMode = "row-non-string-name";

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value", "prepare", "insertAgent"]);
    expect(result.stderr).toContain("malformed success answer");
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
  });
});

describe("flair#3077 — agent add checks the existing key file before reuse", () => {
  test("a 0644 key is refused before any registration and stays byte-for-byte unchanged", async () => {
    const id = "wide-key-3077";
    mkdirSync(keysDir, { recursive: true });
    const keyPath = join(keysDir, `${id}.key`);
    const prior = Buffer.alloc(32, 9);
    writeFileSync(keyPath, prior);
    chmodSync(keyPath, 0o644);

    const result = await agentAdd(id);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`chmod 600 ${realpathSync(keyPath)}`);
    expect(readFileSync(keyPath).equals(prior)).toBe(true);
    expect(ops).not.toContain("insertAgent");
    expect(table.has(id)).toBe(false);
    expect(existsSync(join(keysDir, `${id}.pub`))).toBe(false);
    expect(statSync(keyPath).mode & 0o777).toBe(0o644);
  });

  test("a fresh key is 0600 at its first write under a zero umask", async () => {
    const id = "first-write-3077";
    const keyPath = join(keysDir, `${id}.key`);
    const observed: number[] = [];
    setAgentKeyFileTestHooks({
      beforeFirstWrite: (fd) => {
        observed.push(fstatSync(fd).mode & 0o777);
      },
    });
    const previous = process.umask(0);
    let result: { code: number; stdout: string; stderr: string };
    try {
      result = await agentAdd(id);
    } finally {
      process.umask(previous);
      setAgentKeyFileTestHooks(undefined);
    }
    expect(result.code).toBe(0);
    expect(observed).toEqual([0o600]);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });
});

describe("flair#2126 — a failed lookup is not absence", () => {
  async function refusedBeforeWrite(id: string) {
    const result = await agentAdd(id);
    expect(result.code).toBe(1);
    expect(ops).toEqual(["search_by_value"]);
    expect(ops).not.toContain("insertAgent");
    expect(existsSync(join(keysDir, `${id}.key`))).toBe(false);
    expect(existsSync(join(keysDir, `${id}.pub`))).toBe(false);
    expect(outputHasRegistered(result.stdout, result.stderr)).toBe(false);
    expect(result.stdout).not.toContain("Keypair written");
    expect(result.stdout).not.toContain("Reusing existing key");
    return result;
  }

  test("an empty search body is not absence", async () => {
    searchMode = "empty-body";
    const result = await refusedBeforeWrite("empty-body-2126");
    expect(result.stderr).toContain("empty body");
  });

  test("an unreadable search body is not absence", async () => {
    searchMode = "unreadable";
    const result = await refusedBeforeWrite("unreadable-2126");
    expect(result.stderr).toContain("could not read Agent 'unreadable-2126'");
  });

  test("malformed search rows are not absence", async () => {
    searchMode = "malformed";
    const result = await refusedBeforeWrite("malformed-2126");
    expect(result.stderr).toContain("malformed");
  });

  test("a search that returns a different id is not absence", async () => {
    searchMode = "unexpected-id";
    const result = await refusedBeforeWrite("unexpected-2126");
    expect(result.stderr).toContain("someone-else");
    expect(result.stderr).not.toContain("no Agent row");
  });
});
