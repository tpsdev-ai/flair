/**
 * key-paths-and-rotation.test.ts
 *
 * Tests for:
 *   1. Plugin key resolution order (FLAIR_KEY_DIR > ~/.flair/keys > legacy paths)
 *   2. `flair agent rotate-key` through the real command (flair#3077 slice B)
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, chmodSync,
  fstatSync, readdirSync, realpathSync, statSync, symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import nacl from "tweetnacl";
import { program } from "../src/cli.js";
import { setAgentKeyFileTestHooks } from "../src/lib/agent-key-file.js";
import { acquireAgentRotationLock } from "../src/lib/agent-rotation-lock.js";
import { simulateProvableInstances } from "./helpers/simulated-instance-guard.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  const dir = join(tmpdir(), `flair-keyrot-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Canonical so a written path and a resolved path agree when the OS temp dir
  // itself sits behind a symlink (for example /var -> /private/var).
  return realpathSync(dir);
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function newPair(): { seed: Buffer; publicKey: string } {
  const kp = nacl.sign.keyPair();
  return { seed: Buffer.from(kp.secretKey.slice(0, 32)), publicKey: b64url(kp.publicKey) };
}

function publicKeyOfSeed(seed: Buffer): string {
  return b64url(nacl.sign.keyPair.fromSeed(seed).publicKey);
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

function backupsOf(keysDir: string, id: string): string[] {
  return readdirSync(keysDir)
    .filter((name) => name.startsWith(`${id}.key.bak.`))
    .map((name) => join(keysDir, name))
    .sort();
}

function stagedOf(keysDir: string): string[] {
  return readdirSync(keysDir)
    .filter((name) => name.includes(".tmp-"))
    .map((name) => join(keysDir, name));
}

/** A loopback port this fixture bound and has stopped listening on. */
async function closedLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

/**
 * Run the real `flair agent rotate-key` command and capture its result. A call
 * to process.exit while this run holds the rotation lock fails the case.
 */
async function runRotate(opts: {
  id: string;
  keysDir: string;
  /** Leave `--keys-dir` out: `keysDir` is then where the default is expected. */
  defaultKeysDir?: boolean;
  opsPort: number;
  httpPort: number;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map((a) => String(a)).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.map((a) => String(a)).join(" "));
  });
  const origExit = process.exit;
  const savedExitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  let exitedUnderLock = false;
  process.exit = ((code?: number) => {
    // Recorded here: the command's own catch can swallow the thrown error.
    try {
      exitedUnderLock ||= readFileSync(join(opts.keysDir, `${opts.id}.rotate-key.lock`), "utf8").startsWith(`${process.pid} `);
    } catch { /* no lock file */ }
    throw new Error(`process.exit(${code ?? 0})`);
  }) as typeof process.exit;
  let code = 0;
  let exitCode = 0;
  try {
    await program.parseAsync([
      "node",
      "flair",
      "agent",
      "rotate-key",
      opts.id,
      "--ops-port",
      String(opts.opsPort),
      "--port",
      String(opts.httpPort),
      "--admin-pass",
      "throwaway-admin-pass-not-a-secret",
      "--admin-user",
      "admin",
      ...(opts.defaultKeysDir ? [] : ["--keys-dir", opts.keysDir]),
    ]);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const match = message.match(/^process\.exit\((\d+)\)$/);
    if (!match) throw err;
    code = Number(match[1]);
  } finally {
    process.exit = origExit;
    // The command sets process.exitCode on the paths that report and return;
    // read it before restoring, so those paths report 1 here.
    exitCode = typeof process.exitCode === "number" ? process.exitCode : 0;
    process.exitCode = savedExitCode;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  expect(exitedUnderLock, "a failure under the rotation lock returns instead of calling process.exit").toBe(false);
  return { code: code === 0 ? exitCode : code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

// ─── Inline key resolution (mirrors plugin logic) ─────────────────────────────

function resolveKey(
  agentId: string,
  opts: {
    configKeyPath?: string;
    flairKeyDir?: string;   // FLAIR_KEY_DIR override
    newStandardDir: string; // ~/.flair/keys equivalent
    legacyDir: string;      // ~/.tps/secrets/flair equivalent
  }
): { path: string | null; source: "config" | "env" | "standard" | "legacy" | null } {
  // 1. Explicit config keyPath
  if (opts.configKeyPath && existsSync(opts.configKeyPath)) {
    return { path: opts.configKeyPath, source: "config" };
  }

  // 2. FLAIR_KEY_DIR env
  if (opts.flairKeyDir) {
    const p = join(opts.flairKeyDir, `${agentId}.key`);
    if (existsSync(p)) return { path: p, source: "env" };
  }

  // 3. New standard path
  const standard = join(opts.newStandardDir, `${agentId}.key`);
  if (existsSync(standard)) return { path: standard, source: "standard" };

  // 4. Legacy path
  const legacy = join(opts.legacyDir, `${agentId}-priv.key`);
  if (existsSync(legacy)) return { path: legacy, source: "legacy" };

  return { path: null, source: null };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("plugin key resolution", () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }); });

  it("prefers explicit config keyPath when it exists", () => {
    const configPath = join(tmpDir, "explicit.key");
    writeFileSync(configPath, Buffer.alloc(32, 0x01));

    const result = resolveKey("agent1", {
      configKeyPath: configPath,
      newStandardDir: tmpDir,
      legacyDir: tmpDir,
    });
    expect(result.source).toBe("config");
    expect(result.path).toBe(configPath);
  });

  it("uses FLAIR_KEY_DIR when set and key exists", () => {
    const envDir = join(tmpDir, "env-keys");
    mkdirSync(envDir, { recursive: true });
    writeFileSync(join(envDir, "agent1.key"), Buffer.alloc(32, 0x02));

    const result = resolveKey("agent1", {
      flairKeyDir: envDir,
      newStandardDir: join(tmpDir, "standard"),
      legacyDir: tmpDir,
    });
    expect(result.source).toBe("env");
    expect(result.path).toBe(join(envDir, "agent1.key"));
  });

  it("falls back to new standard path ~/.flair/keys/<agent>.key", () => {
    const standardDir = join(tmpDir, "standard");
    mkdirSync(standardDir, { recursive: true });
    writeFileSync(join(standardDir, "agent1.key"), Buffer.alloc(32, 0x03));

    const result = resolveKey("agent1", {
      newStandardDir: standardDir,
      legacyDir: join(tmpDir, "legacy"),
    });
    expect(result.source).toBe("standard");
    expect(result.path).toBe(join(standardDir, "agent1.key"));
  });

  it("falls back to legacy path when standard not present", () => {
    const legacyDir = join(tmpDir, "legacy");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "agent1-priv.key"), Buffer.alloc(32, 0x04));

    const result = resolveKey("agent1", {
      newStandardDir: join(tmpDir, "empty-standard"),
      legacyDir,
    });
    expect(result.source).toBe("legacy");
    expect(result.path).toContain("agent1-priv.key");
  });

  it("returns null when no key found anywhere", () => {
    const result = resolveKey("agent1", {
      newStandardDir: join(tmpDir, "noexist1"),
      legacyDir: join(tmpDir, "noexist2"),
    });
    expect(result.path).toBeNull();
    expect(result.source).toBeNull();
  });

  it("FLAIR_KEY_DIR takes priority over standard path", () => {
    const envDir = join(tmpDir, "env-keys");
    const standardDir = join(tmpDir, "standard");
    mkdirSync(envDir, { recursive: true });
    mkdirSync(standardDir, { recursive: true });
    writeFileSync(join(envDir, "agent1.key"), Buffer.alloc(32, 0xAA));
    writeFileSync(join(standardDir, "agent1.key"), Buffer.alloc(32, 0xBB));

    const result = resolveKey("agent1", {
      flairKeyDir: envDir,
      newStandardDir: standardDir,
      legacyDir: tmpDir,
    });
    expect(result.source).toBe("env");
  });

  it("standard path takes priority over legacy path", () => {
    const standardDir = join(tmpDir, "standard");
    const legacyDir = join(tmpDir, "legacy");
    mkdirSync(standardDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(standardDir, "agent1.key"), Buffer.alloc(32, 0xAA));
    writeFileSync(join(legacyDir, "agent1-priv.key"), Buffer.alloc(32, 0xBB));

    const result = resolveKey("agent1", {
      newStandardDir: standardDir,
      legacyDir,
    });
    expect(result.source).toBe("standard");
  });
});

describe("agent rotate-key (real command, POSIX)", () => {
  const id = "agent-a";
  let tmpDir: string;
  let keysDir: string;
  let privPath: string;
  let pubPath: string;
  const opsServer = { port: 19101 };
  const httpServer = { port: 19102 };
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  let restoreGuards: () => void;
  let restoreFixture: (() => void) | undefined;
  let stagedInode: number;
  let stagedBytes: Buffer;
  let opsMode: "update-ok" | "update-500" | "ack-old-key" | "transport-failure" | "read-failure";
  let storedPublicKey: string;
  let updateBodies: any[];
  let authHeaders: string[];
  let requestCount: number;
  let writeRequests: number;
  let rotationEvents: string[];
  let readbackId: unknown;
  let storedKind: unknown;
  let storedRowPresent: boolean;
  /** When set, the stored-row read answers this body instead of a row list. */
  let storedAnswer: unknown;
  let storedReadFailure: boolean;
  /** True when a beforeKeyRead hook has fired; only asserted when orderingProbe is set. */
  let currentKeyRead: boolean;
  /** Set by the refusal cases so the preflight read checks its own ordering. */
  let orderingProbe: boolean;
  /** One entry per stored-row read: what the key read and the lock looked like then. */
  let orderingReads: Array<{ keyRead: boolean; lock: boolean }>;

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    keysDir = join(tmpDir, "keys");
    mkdirSync(keysDir, { recursive: true });
    privPath = join(keysDir, `${id}.key`);
    pubPath = join(keysDir, `${id}.pub`);
    opsMode = "update-ok";
    storedPublicKey = "";
    updateBodies = [];
    authHeaders = [];
    requestCount = 0;
    writeRequests = 0;
    rotationEvents = [];
    readbackId = id;
    storedKind = undefined;
    storedRowPresent = true;
    storedAnswer = undefined;
    storedReadFailure = false;
    currentKeyRead = false;
    orderingProbe = false;
    orderingReads = [];

    stagedInode = 0;
    stagedBytes = Buffer.alloc(0);
    // The administrator command's transport proves the local HTTP/ops pair
    // before it sends the admin credential; this test has no real listeners.
    restoreGuards = simulateProvableInstances();
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      requestCount += 1;
      const url = String(input);
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.startsWith(`http://127.0.0.1:${httpServer.port}/`)) {
        authHeaders.push(new Headers(init?.headers).get("authorization") ?? "");
        // flair#3489 slice 2b-ii: the stored-row classification and the update
        // both go through the instance's administrator command.
        if (parsed.op === "prepare") {
          if (orderingProbe) {
            // Record, rather than assert here: the reader catches a thrown fetch,
            // so an assertion inside this mock would be swallowed.
            orderingReads.push({ keyRead: currentKeyRead, lock: existsSync(join(keysDir, `${id}.rotate-key.lock`)) });
          }
          if (storedReadFailure) return Response.json({ error: "agent_lookup_failed" }, { status: 503 });
          if (storedAnswer !== undefined) return Response.json(storedAnswer as any);
          if (!storedRowPresent) return Response.json({ error: "agent_not_found" }, { status: 404 });
          const kindRefusal =
            storedKind === "surface" ? "surface_principal_dormant"
            : storedKind === "service" || storedKind === null ? "principal_policy_invalid"
            : null;
          if (kindRefusal !== null) return Response.json({ error: kindRefusal }, { status: 403 });
          return Response.json({ op: "prepare", for: parsed.for, id: parsed.id, protocol: 1, mode: null, version: "7" });
        }
        if (parsed.op === "rotateKey") {
          writeRequests += 1;
          rotationEvents.push("update");
          updateBodies.push({ url, method: init?.method, body: parsed });
          const staged = stagedOf(keysDir);
          expect(staged).toHaveLength(1);
          stagedBytes = readFileSync(staged[0]);
          expect(publicKeyOfSeed(stagedBytes)).toBe(parsed.publicKey);
          if (process.platform !== "win32") expect(modeOf(staged[0])).toBe(0o600);
          stagedInode = Number(statSync(staged[0]).ino);
          if (opsMode === "update-500") return Response.json({ error: "refused" }, { status: 500 });
          if (opsMode !== "ack-old-key") storedPublicKey = String(parsed.publicKey);
          if (opsMode === "transport-failure") throw new TypeError("update response unavailable");
          return Response.json({
            op: "rotateKey", effect: "updated", update_hashes: [parsed.id], skipped_hashes: [],
            // "ack-old-key" is a malformed acknowledgement: it carries the old key.
            stored: { id: parsed.id, publicKey: opsMode === "ack-old-key" ? storedPublicKey : parsed.publicKey, updatedAt: new Date().toISOString() },
          });
        }
        // The signed auth verification GET.
        return Response.json({ id });
      }
      expect(url).toBe(`http://127.0.0.1:${opsServer.port}/`);
      expect(parsed.operation).toBe("search_by_value");
      if (opsMode === "read-failure") return new Response("read unavailable", { status: 503 });
      return Response.json([{ id: readbackId, name: parsed.search_value, publicKey: storedPublicKey }]);
    }) as typeof fetch);
  });

  afterEach(() => {
    restoreGuards();
    restoreFixture?.();
    restoreFixture = undefined;
    setAgentKeyFileTestHooks(undefined);
    fetchSpy.mockRestore();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedCurrentKey(mode = 0o600): Buffer {
    const pair = newPair();
    writeFileSync(privPath, pair.seed);
    chmodSync(privPath, mode);
    storedPublicKey = pair.publicKey;
    return pair.seed;
  }

  /** Assert a refusal left the current key, backups, staging and the row update untouched. */
  function expectNothingDurable(oldSeed: Buffer, before: string[]): void {
    expect(updateBodies).toHaveLength(0);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(backupsOf(keysDir, id)).toEqual([]);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(readdirSync(keysDir).sort()).toEqual(before);
    const again = acquireAgentRotationLock({ id, keysDir });
    expect(again.ok).toBe(true);
    if (again.ok) again.lock.release();
  }

  for (const [label, kind, code] of [
    ["surface", "surface", "surface_principal_dormant"],
    ["service", "service", "principal_policy_invalid"],
    ["explicit-null", null, "principal_policy_invalid"],
  ] as const) {
    it(`refuses a ${label} stored kind before generating, backing up or updating`, async () => {
      const oldSeed = seedCurrentKey();
      storedKind = kind;
      orderingProbe = true;
      setAgentKeyFileTestHooks({ beforeKeyRead: () => { currentKeyRead = true; } });
      const genSpy = spyOn(nacl.sign, "keyPair");
      restoreFixture = () => genSpy.mockRestore();
      const before = readdirSync(keysDir).sort();
      const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(code);
      expect(genSpy.mock.calls.length, "a refused kind generated a keypair").toBe(0);
      expect(orderingReads.length, "the preflight read did not run exactly once").toBe(1);
      expect(orderingReads.every((r) => r.keyRead), "the stored-row classification did not wait for the read of the current key").toBe(true);
      expect(orderingReads.every((r) => r.lock), "the stored-row classification ran before the rotation lock").toBe(true);
      expectNothingDurable(oldSeed, before);
    });
  }

  it("refuses when the stored row cannot be read: no new key, backup, staged key or Agent update", async () => {
    const oldSeed = seedCurrentKey();
    storedReadFailure = true;
    orderingProbe = true;
    setAgentKeyFileTestHooks({ beforeKeyRead: () => { currentKeyRead = true; } });
    const genSpy = spyOn(nacl.sign, "keyPair");
    restoreFixture = () => genSpy.mockRestore();
    const before = readdirSync(keysDir).sort();
    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("could not confirm");
    expect(result.stderr).toContain("recheck");
    expect(genSpy.mock.calls.length, "a refused read generated a keypair").toBe(0);
    expect(orderingReads.length, "the preflight read did not run exactly once").toBe(1);
    expect(orderingReads.every((r) => r.keyRead), "the stored-row classification did not wait for the read of the current key").toBe(true);
    expect(orderingReads.every((r) => r.lock), "the stored-row classification ran before the rotation lock").toBe(true);
    expectNothingDurable(oldSeed, before);
  });

  it("refuses an absent target before generating, backing up, staging a key or sending an update", async () => {
    const oldSeed = seedCurrentKey();
    storedRowPresent = false;
    const genSpy = spyOn(nacl.sign, "keyPair");
    restoreFixture = () => genSpy.mockRestore();
    const before = readdirSync(keysDir).sort();
    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no agent 'agent-a' exists");
    expect(result.stdout).not.toContain("Generating new keypair");
    expect(result.stdout).not.toContain("Key rotation complete");
    expect(result.stdout).not.toContain("Public key updated in Flair");
    expect(genSpy.mock.calls.length, "an absent target generated a keypair").toBe(0);
    expectNothingDurable(oldSeed, before);
  });

  for (const [label, answer] of [
    ["an error envelope with an empty results array", { error: "read failed", results: [] }],
    ["an error envelope with a matching row", { error: "read failed", results: [{ id }] }],
  ] as const) {
    it(`refuses ${label} from the stored-row read before generating or updating`, async () => {
      const oldSeed = seedCurrentKey();
      storedAnswer = answer;
      const genSpy = spyOn(nacl.sign, "keyPair");
      restoreFixture = () => genSpy.mockRestore();
      const before = readdirSync(keysDir).sort();
      const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("could not confirm");
      expect(result.stderr).toContain("recheck");
      expect(result.stdout).not.toContain("Key rotation complete");
      expect(genSpy.mock.calls.length, "an unreadable read generated a keypair").toBe(0);
      expectNothingDurable(oldSeed, before);
    });
  }

  it("rotates without hard links and preserves occupied backups", async () => {
    const oldSeed = seedCurrentKey();
    const legacy = `${privPath}.bak`;
    const earlier = `${privPath}.bak.2020-01-01T00-00-00-000Z`;
    writeFileSync(legacy, "legacy");
    writeFileSync(earlier, "earlier");
    const link = spyOn(fs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" });
    });
    restoreFixture = () => link.mockRestore();

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(0);
    expect(link).not.toHaveBeenCalled();
    const backups = backupsOf(keysDir, id).filter(path => path !== earlier);
    expect(backups).toHaveLength(1);
    expect(readFileSync(backups[0]).equals(oldSeed)).toBe(true);
    if (process.platform !== "win32") expect(modeOf(backups[0])).toBe(0o600);
    expect(readFileSync(legacy, "utf8")).toBe("legacy");
    expect(readFileSync(earlier, "utf8")).toBe("earlier");
    expect(publicKeyOfSeed(readFileSync(privPath))).toBe(storedPublicKey);
    expect(Number(statSync(privPath).ino)).toBe(stagedInode);
    expect(updateBodies).toHaveLength(1);
    expect(stagedOf(keysDir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("syncs the staged directory before the update and the installed directory after rename", async () => {
    const oldSeed = seedCurrentKey();
    let syncs = 0;
    setAgentKeyFileTestHooks({
      syncKeysDir: (fd) => {
        expect(fstatSync(fd).isDirectory()).toBe(true);
        if (++syncs === 1) {
          // The existing keys directory's parent is synced before staging.
          const actual = fstatSync(fd);
          const parent = statSync(fs.realpathSync(dirname(keysDir)));
          expect([actual.dev, actual.ino]).toEqual([parent.dev, parent.ino]);
          expect(stagedOf(keysDir)).toHaveLength(0);
          rotationEvents.push("ensure parent sync");
        } else if (syncs === 2) {
          expect(stagedOf(keysDir)).toHaveLength(1);
          expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
          rotationEvents.push("staged sync");
        } else if (syncs === 3) {
          const actual = fstatSync(fd);
          const parent = statSync(fs.realpathSync(dirname(keysDir)));
          expect([actual.dev, actual.ino]).toEqual([parent.dev, parent.ino]);
          expect(stagedOf(keysDir)).toHaveLength(1);
          rotationEvents.push("parent sync");
        } else {
          expect(stagedOf(keysDir)).toEqual([]);
          expect(Number(statSync(privPath).ino)).toBe(stagedInode);
          expect(publicKeyOfSeed(readFileSync(privPath))).toBe(storedPublicKey);
          rotationEvents.push("installed sync");
        }
        fs.fsyncSync(fd);
      },
      beforePublish: () => { rotationEvents.push("rename"); },
    });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(0);
    expect(syncs).toBe(4);
    expect(rotationEvents).toEqual(["ensure parent sync", "staged sync", "parent sync", "update", "rename", "installed sync"]);
  });

  for (const missing of [1, 3, "dotdot"] as const) {
    it.skipIf(process.platform === "win32")(`syncs created-directory parents before the update (${missing})`, async () => {
      rmSync(keysDir, { recursive: true });
      keysDir = missing === "dotdot"
        ? `${tmpDir}/detour/../keys`
        : join(tmpDir, ...Array.from({ length: missing }, (_, i) => `missing-${i}`));
      privPath = join(keysDir, `${id}.key`);
      const parents: string[] = missing === "dotdot" ? [`${tmpDir}/detour/..`, tmpDir] : [];
      if (missing !== "dotdot") {
        for (let created = keysDir; created !== tmpDir; created = dirname(created)) {
          parents.push(dirname(created));
        }
      }
      const parent = dirname(keysDir);
      const directories = [...parents, keysDir, parent, keysDir];
      let syncs = 0;
      setAgentKeyFileTestHooks({
        syncKeysDir: (fd) => {
          const actual = fstatSync(fd);
          const expected = statSync(directories[syncs]);
          expect(actual.isDirectory()).toBe(true);
          expect([actual.dev, actual.ino]).toEqual([expected.dev, expected.ino]);
          rotationEvents.push(`sync ${directories[syncs++]}`);
          fs.fsyncSync(fd);
        },
        beforePublish: () => { rotationEvents.push("rename"); },
      });

      const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

      expect(result.code).toBe(0);
      expect(syncs).toBe(directories.length);
      expect(rotationEvents).toEqual([
        ...parents.map(parent => `sync ${parent}`), `sync ${keysDir}`, `sync ${parent}`, "update", "rename", `sync ${keysDir}`,
      ]);
      expect(publicKeyOfSeed(readFileSync(privPath))).toBe(storedPublicKey);
    });
  }

  it.skipIf(process.platform === "win32")("rotates through a symlinked ancestor and syncs resolved parents", async () => {
    rmSync(keysDir, { recursive: true });
    const target = join(tmpDir, "real-parent");
    const ancestor = join(tmpDir, "linked-parent");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, ancestor);
    keysDir = join(ancestor, "nested", "keys");
    privPath = join(keysDir, `${id}.key`);
    const opened: string[] = [];
    const open = fs.openSync;
    const openSpy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (typeof args[1] === "number" && (args[1] & fs.constants.O_DIRECTORY) !== 0) {
        opened.push(String(args[0]));
      }
      return open(...args);
    });
    restoreFixture = () => openSpy.mockRestore();
    const parents = [join(fs.realpathSync(target), "nested"), fs.realpathSync(target)];
    let syncs = 0;
    setAgentKeyFileTestHooks({ syncKeysDir: (fd) => {
      if (syncs < parents.length) {
        const actual = fstatSync(fd);
        const expected = statSync(parents[syncs]);
        expect([actual.dev, actual.ino]).toEqual([expected.dev, expected.ino]);
        expect(updateBodies).toHaveLength(0);
      }
      syncs += 1;
      fs.fsyncSync(fd);
    } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(0);
    const resolvedKeys = join(fs.realpathSync(target), "nested", "keys");
    expect(opened).toEqual([...parents, resolvedKeys, parents[0], resolvedKeys]);
    expect(syncs).toBe(opened.length);
    expect(publicKeyOfSeed(readFileSync(privPath))).toBe(storedPublicKey);
  });

  it.skipIf(process.platform === "win32")("syncs a pre-existing keys directory's resolved parent before the update", async () => {
    const target = join(tmpDir, "real-parent");
    const ancestor = join(tmpDir, "linked-parent");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, ancestor);
    keysDir = join(ancestor, "keys");
    mkdirSync(keysDir);
    privPath = join(keysDir, `${id}.key`);
    seedCurrentKey();
    const directories = [fs.realpathSync(target), keysDir, fs.realpathSync(target), keysDir];
    let syncs = 0;
    setAgentKeyFileTestHooks({ syncKeysDir: (fd) => {
      const actual = fstatSync(fd);
      const expected = statSync(directories[syncs]);
      expect([actual.dev, actual.ino]).toEqual([expected.dev, expected.ino]);
      // The first three syncs complete before the update is sent.
      expect(updateBodies).toHaveLength(syncs < 3 ? 0 : 1);
      rotationEvents.push(`sync ${++syncs}`);
      fs.fsyncSync(fd);
    } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(0);
    expect(syncs).toBe(4);
    expect(rotationEvents).toEqual(["sync 1", "sync 2", "sync 3", "update", "sync 4"]);
  });

  it.skipIf(process.platform === "win32")("refuses a pre-existing keys directory's failed parent sync before the update", async () => {
    const oldSeed = seedCurrentKey();
    let syncs = 0;
    setAgentKeyFileTestHooks({ syncKeysDir: (fd) => {
      syncs += 1;
      throw new Error("parent sync fixture failure");
    } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(syncs).toBe(1);
    expect(requestCount).toBe(0);
    expect(updateBodies).toHaveLength(0);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(result.stderr).toContain(`flair could not sync parent directory ${fs.realpathSync(tmpDir)}`);
    expect(result.stderr).toContain(`keys directory ${keysDir} is not confirmed durable`);
    expect(result.stderr).toContain("check the directory and filesystem, then retry");
  });

  it.skipIf(process.platform === "win32")("refuses a failed created-directory parent sync before sending an update", async () => {
    rmSync(keysDir, { recursive: true });
    let syncs = 0;
    setAgentKeyFileTestHooks({ syncKeysDir: (fd) => {
      const actual = fstatSync(fd);
      const parent = statSync(tmpDir);
      expect(actual.isDirectory()).toBe(true);
      expect([actual.dev, actual.ino]).toEqual([parent.dev, parent.ino]);
      syncs += 1;
      throw new Error("parent sync fixture failure");
    } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(syncs).toBe(1);
    expect(requestCount).toBe(0);
    expect(updateBodies).toHaveLength(0);
    expect(existsSync(privPath)).toBe(false);
    expect(result.stderr).toContain(`flair could not sync parent directory ${fs.realpathSync(tmpDir)}`);
    expect(result.stderr).toContain(`new keys directory ${keysDir} is not confirmed durable`);
    expect(result.stderr).toContain("check the directory and filesystem, then retry");
  });

  it.skipIf(process.platform === "win32")("refuses a failed staging directory sync before sending an update", async () => {
    const oldSeed = seedCurrentKey();
    let syncs = 0;
    setAgentKeyFileTestHooks({ syncKeysDir: (fd) => {
      if (++syncs === 1) {
        // The existing keys directory's parent sync succeeds first.
        fs.fsyncSync(fd);
        return;
      }
      throw new Error("directory sync fixture failure");
    } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(syncs).toBe(2);
    expect(writeRequests).toBe(0);
    expect(updateBodies).toHaveLength(0);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(result.stderr).toContain(`flair could not sync keys directory ${keysDir}`);
    expect(result.stderr).toContain("No update was sent; the current key is unchanged");
    expect(result.stderr).toContain("check the directory and filesystem, then retry rotation");
  });

  it.skipIf(process.platform === "win32")("warns after an installed directory sync fails and keeps the new key in place", async () => {
    seedCurrentKey();
    let syncs = 0;
    setAgentKeyFileTestHooks({ syncKeysDir: (fd) => {
      if (++syncs === 4) throw new Error("installed directory sync fixture failure");
      fs.fsyncSync(fd);
    } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(0);
    expect(syncs).toBe(4);
    expect(publicKeyOfSeed(readFileSync(privPath))).toBe(storedPublicKey);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(result.stderr).toContain(`Warning: flair could not sync keys directory ${keysDir}`);
    expect(result.stderr).toContain(`the new private key is in place at ${privPath}`);
  });

  it("reports a key read that throws, sends nothing and releases the lock", async () => {
    const oldSeed = seedCurrentKey();
    setAgentKeyFileTestHooks({ beforeKeyRead: () => { throw new Error("key read fixture failure"); } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`could not read the current key ${privPath}: key read fixture failure. No update was sent.`);
    expect(requestCount).toBe(0);
    setAgentKeyFileTestHooks(undefined);
    expectNothingDurable(oldSeed, [`${id}.key`]);
  });

  it("reports a backup that fails the read-back check, sends no update and releases the lock", async () => {
    const oldSeed = seedCurrentKey();
    setAgentKeyFileTestHooks({ writeSeedFile: (fd, bytes) => fs.writeSync(fd, Buffer.alloc(bytes.length)) });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not match the current key. No update was sent; the current key is unchanged.");
    expect(writeRequests).toBe(0);
    expectNothingDurable(oldSeed, [`${id}.key`]);
  });

  it("(a) replaces the current key and backs it up; checks POSIX modes and warning", async () => {
    const oldSeed = seedCurrentKey(0o644);
    const observedModes: number[] = [];
    setAgentKeyFileTestHooks({
      beforeFirstWrite: (fd) => { observedModes.push(fstatSync(fd).mode & 0o777); },
    });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(0);
    if (process.platform !== "win32") expect(result.stdout).toContain("has group or world permission bits and is being replaced");
    expect(result.stdout).toContain("Public key updated in Flair ✓");
    expect(observedModes.length).toBeGreaterThanOrEqual(2);
    if (process.platform !== "win32") expect(observedModes.every((mode) => mode === 0o600)).toBe(true);
    expect(Number(statSync(privPath).ino)).toBe(stagedInode);
    if (process.platform !== "win32") expect(modeOf(privPath)).toBe(0o600);
    expect(readFileSync(privPath).equals(stagedBytes)).toBe(true);
    const newSeed = readFileSync(privPath);
    expect(newSeed.length).toBe(32);
    expect(newSeed.equals(oldSeed)).toBe(false);
    const backups = backupsOf(keysDir, id);
    expect(backups.length).toBe(1);
    expect(backups[0]).toMatch(/\.bak\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
    if (process.platform !== "win32") expect(modeOf(backups[0])).toBe(0o600);
    expect(readFileSync(backups[0]).equals(oldSeed)).toBe(true);

    expect(updateBodies).toEqual([{
      url: `http://127.0.0.1:${httpServer.port}/AgentAdminMutation`,
      method: "POST",
      body: { op: "rotateKey", id, expectedVersion: "7", publicKey: publicKeyOfSeed(newSeed) },
    }]);
    const decoded = Buffer.from(authHeaders[0].replace("Basic ", ""), "base64").toString();
    expect(decoded).toBe("admin:throwaway-admin-pass-not-a-secret");
  });

  it("(b) an occupied <key>.bak and an earlier timestamped backup stay byte-identical; a new backup is written", async () => {
    const oldSeed = seedCurrentKey();
    const legacyBak = `${privPath}.bak`;
    const earlierBak = `${privPath}.bak.2020-01-01T00-00-00-000Z`;
    const legacyBytes = Buffer.alloc(32, 0xAA);
    const earlierBytes = Buffer.alloc(32, 0xBB);
    writeFileSync(legacyBak, legacyBytes);
    writeFileSync(earlierBak, earlierBytes);

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(0);
    expect(readFileSync(legacyBak).equals(legacyBytes)).toBe(true);
    expect(readFileSync(earlierBak).equals(earlierBytes)).toBe(true);
    const backups = backupsOf(keysDir, id).filter((p) => p !== earlierBak);
    expect(backups.length).toBe(1);
    expect(readFileSync(backups[0]).equals(oldSeed)).toBe(true);
  });

  it("(c) Flair refuses the update: the current key is byte-identical and the staged key is kept and named", async () => {
    const oldSeed = seedCurrentKey();
    opsMode = "update-500";

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    const staged = stagedOf(keysDir);
    expect(staged.length).toBe(1);
    if (process.platform !== "win32") expect(modeOf(staged[0])).toBe(0o600);
    expect(result.stderr).toContain(staged[0]);
    expect(result.stderr).toContain("Flair may now hold the new public key");
    expect(result.stderr).toContain("is unchanged");
  });

  it("(d) a 2xx acknowledgement that carries the old key is a failure; the current key is byte-identical and the staged key is kept", async () => {
    const oldSeed = seedCurrentKey();
    opsMode = "ack-old-key";

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    const staged = stagedOf(keysDir);
    expect(staged.length).toBe(1);
    if (process.platform !== "win32") expect(modeOf(staged[0])).toBe(0o600);
    expect(result.stderr).toContain("could not confirm");
    expect(result.stderr).toContain("malformed success answer");
    expect(result.stdout).not.toContain("Public key updated in Flair");
  });

  it("(e) a failed rename keeps the staged key and its public key is the one Flair stored", async () => {
    const oldSeed = seedCurrentKey();
    setAgentKeyFileTestHooks({
      beforePublish: (_tempPath, finalPath) => {
        if (finalPath === privPath) throw new Error("rename refused in test");
      },
    });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    const staged = stagedOf(keysDir);
    expect(staged.length).toBe(1);
    if (process.platform !== "win32") expect(modeOf(staged[0])).toBe(0o600);
    expect(publicKeyOfSeed(readFileSync(staged[0]))).toBe(storedPublicKey);
    expect(result.stderr).toContain(staged[0]);
  });

  it("(f) a public-key write failure after the rename says the private key was already replaced and names the backup", async () => {
    seedCurrentKey();
    mkdirSync(pubPath, { recursive: true });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    const backups = backupsOf(keysDir, id);
    expect(backups.length).toBe(1);
    expect(result.stderr).toContain("was already replaced");
    expect(result.stderr).toContain(backups[0]);
  });

  it("(g) on POSIX a symlinked current key is refused and its target is unchanged", async () => {
    const target = join(tmpDir, "target.key");
    const pair = newPair();
    writeFileSync(target, pair.seed);
    symlinkSync(target, privPath);

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is a symlink");
    expect(readFileSync(target).equals(pair.seed)).toBe(true);
    expect(stagedOf(keysDir).length).toBe(0);
    expect(requestCount).toBe(0);
  });
  it("refuses the backup name selected by a fixed UTC clock", async () => {
    const oldSeed = seedCurrentKey();
    const clock = spyOn(Date.prototype, "toISOString").mockReturnValue("2031-02-03T04:05:06.007Z");
    restoreFixture = () => clock.mockRestore();
    const backup = `${privPath}.bak.2031-02-03T04-05-06-007Z`;
    const occupied = Buffer.alloc(32, 0xA7);
    writeFileSync(backup, occupied);

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(readFileSync(backup).equals(occupied)).toBe(true);
    expect(backupsOf(keysDir, id)).toEqual([backup]);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(result.stderr).toContain(backup);
    expect(writeRequests).toBe(0);
    expect(updateBodies).toHaveLength(0);
  });

  it("a staging failure leaves the current key and backup and sends no update", async () => {
    const oldSeed = seedCurrentKey();
    let writes = 0;
    setAgentKeyFileTestHooks({ beforeFirstWrite: () => {
      if (++writes === 2) throw new Error("staging fixture failure");
    } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(writes).toBe(2);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(result.stderr).toContain(privPath);
    expect(result.stderr).toContain("could not stage");
    const saved = readdirSync(keysDir).filter((name) => name.includes(".bak."));
    expect(saved).toHaveLength(1);
    expect(result.stderr).toContain(`The old key backup is ${join(keysDir, saved[0])}.`);
    expect(backupsOf(keysDir, id)).toHaveLength(1);
    expect(readFileSync(backupsOf(keysDir, id)[0]).equals(oldSeed)).toBe(true);
    expect(writeRequests).toBe(0);
    expect(updateBodies).toHaveLength(0);
  });

  it("a staging failure without a current key names no backup", async () => {
    rmSync(privPath, { force: true });
    setAgentKeyFileTestHooks({ beforeFirstWrite: () => { throw new Error("staging fixture failure"); } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("staging fixture failure. No update was sent; the current key is unchanged.");
    expect(result.stderr).not.toContain("backup");
    expect(updateBodies).toHaveLength(0);
  });

  it("without --keys-dir it rotates the key in the default directory", async () => {
    const home = process.env.HOME;
    process.env.HOME = tmpDir;
    try {
      keysDir = join(tmpDir, ".flair", "keys");
      const result = await runRotate({ id, keysDir, defaultKeysDir: true, opsPort: opsServer.port, httpPort: httpServer.port });

      expect(result.code).toBe(0);
      expect(publicKeyOfSeed(readFileSync(join(keysDir, `${id}.key`)))).toBe(storedPublicKey);
    } finally {
      if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    }
  });

  for (const readId of [42, null, [], { toString: null }, "another-agent"]) {
    it(`retains the staged key and recovery output for read-back id ${JSON.stringify(readId)}`, async () => {
      const oldSeed = seedCurrentKey();
      readbackId = readId;

      const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

      expect(result.code).toBe(1);
      expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
      const staged = stagedOf(keysDir);
      expect(staged).toHaveLength(1);
      expect(readFileSync(staged[0]).equals(stagedBytes)).toBe(true);
      expect(result.stderr).toContain(`Flair may now hold the new public key for '${id}'`);
      expect(result.stderr).toContain(`The current private key ${privPath} is unchanged`);
      expect(result.stderr).toContain(`The new private key is kept at ${staged[0]}`);
      expect(result.stderr).toContain(`mv -- '${staged[0]}' '${privPath}'`);
      expect(result.stderr).toContain(`chmod -- 600 '${privPath}'`);
      expect(result.stderr).toContain(`rm -- '${staged[0]}'`);
      expect(result.stderr).toContain(typeof readId === "string"
        ? `the read returned Agent '${readId}' while looking up '${id}'`
        : "the read returned a non-string Agent id");
    });
  }

  for (const failure of ["transport-failure", "read-failure"] as const) {
    it(`keeps and names the staged key after ${failure}`, async () => {
      const oldSeed = seedCurrentKey();
      opsMode = failure;

      const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

      expect(result.code).toBe(1);
      expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
      const staged = stagedOf(keysDir);
      expect(staged).toHaveLength(1);
      expect(readFileSync(staged[0]).equals(stagedBytes)).toBe(true);
      if (process.platform !== "win32") expect(modeOf(staged[0])).toBe(0o600);
      expect(publicKeyOfSeed(stagedBytes)).toBe(storedPublicKey);
      expect(result.stderr).toContain(staged[0]);
      expect(result.stderr).toContain(privPath);
      expect(requestCount).toBe(failure === "transport-failure" ? 2 : 3);
      expect(updateBodies).toHaveLength(1);
    });
  }

  for (const recovery of ["move", "delete"] as const) {
    it(`runs the printed ${recovery} recovery commands through sh`, async () => {
      keysDir = join(tmpDir, "keys space ' $ ; `");
      mkdirSync(keysDir);
      privPath = join(keysDir, `${id}.key`);
      pubPath = join(keysDir, `${id}.pub`);
      const oldSeed = seedCurrentKey();
      const sentinel = join(tmpDir, "sentinel");
      writeFileSync(sentinel, "keep");
      opsMode = recovery === "move" ? "transport-failure" : "update-500";
      const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
      expect(result.code).toBe(1);
      const staged = stagedOf(keysDir);
      expect(staged).toHaveLength(1);
      const seed = readFileSync(staged[0]);
      const quoted = (path: string) => "'" + path.split("'").join("'\\''") + "'";
      const move = `mv -- ${quoted(staged[0])} ${quoted(privPath)}`;
      const chmod = `chmod -- 600 ${quoted(privPath)}`;
      const remove = `rm -- ${quoted(staged[0])}`;
      expect(result.stderr).toContain(`place: ${move}, then ${chmod}.`);
      expect(result.stderr).toContain(`file: ${remove}.`);
      const printedMove = result.stderr.split("place: ")[1].split(", then ")[0];
      const printedChmod = result.stderr.split(", then ")[1].split(". If it is another key")[0];
      const printedRemove = result.stderr.split("delete the staged file: ")[1].split("\n")[0].replace(/\.$/, "");
      const entriesBefore = readdirSync(keysDir).filter(name => !name.includes(".tmp-")).sort();
      const command = recovery === "move" ? `${printedMove} && ${printedChmod}` : printedRemove;
      const shell = spawnSync("sh", ["-c", 'eval "$FLAIR_TEST_RECOVERY_COMMAND"'], {
        cwd: tmpDir, encoding: "utf8", timeout: 2_000,
        env: {
          ...process.env, FLAIR_TEST_RECOVERY_COMMAND: command,
          FLAIR_TEST_ALLOW_BUN_HARPER: "Exercise printed recovery commands through the POSIX shell",
        },
      });
      expect(shell.stderr).toBe("");
      expect(shell.status).toBe(0);
      expect(existsSync(staged[0])).toBe(false);
      expect(readFileSync(privPath).equals(recovery === "move" ? seed : oldSeed)).toBe(true);
      expect(publicKeyOfSeed(readFileSync(privPath))).toBe(storedPublicKey);
      if (process.platform !== "win32") expect(modeOf(privPath)).toBe(0o600);
      expect(readdirSync(keysDir).sort()).toEqual(entriesBefore);
      expect(readFileSync(sentinel, "utf8")).toBe("keep");
      expect(readdirSync(tmpDir).sort()).toEqual(["keys", "keys space ' $ ; `", "sentinel"].sort());
    });
  }

  it("tightens a wide-mode keys directory before the request", async () => {
    seedCurrentKey();
    chmodSync(keysDir, 0o755);
    setAgentKeyFileTestHooks({ beforeFirstWrite: () => {
      if (process.platform !== "win32") expect(modeOf(keysDir)).toBe(0o700);
    } });
    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
    expect(result.code).toBe(0);
    if (process.platform !== "win32") expect(modeOf(keysDir)).toBe(0o700);
    expect(updateBodies).toHaveLength(1);
  });

  it("on POSIX refuses a symlinked keys directory before a request", async () => {
    const oldSeed = seedCurrentKey();
    const realKeysDir = keysDir;
    keysDir = join(tmpDir, "linked-keys");
    symlinkSync(realKeysDir, keysDir);
    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is a symlink");
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(readdirSync(realKeysDir)).toEqual([`${id}.key`]);
    expect(requestCount).toBe(0);
  });

  it.skipIf(process.platform === "win32")("refuses a keys directory under an ancestor another user can change before the lock and the backup", async () => {
    const shared = join(tmpDir, "shared");
    mkdirSync(shared, { mode: 0o700 });
    chmodSync(shared, 0o777);
    keysDir = join(shared, "keys");
    mkdirSync(keysDir, { mode: 0o700 });
    const sharedPriv = join(keysDir, `${id}.key`);
    const pair = newPair();
    writeFileSync(sharedPriv, pair.seed, { mode: 0o600 });
    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`has ancestor ${realpathSync(shared)} owned by uid`);
    expect(result.stderr).toContain("mode 0777");
    expect(readFileSync(sharedPriv).equals(pair.seed)).toBe(true);
    expect(backupsOf(keysDir, id)).toEqual([]);
    expect(existsSync(join(keysDir, `${id}.rotate-key.lock`))).toBe(false);
    expect(readdirSync(keysDir)).toEqual([`${id}.key`]);
    expect(requestCount).toBe(0);
  });

  it("refuses a non-regular current key before a request", async () => {
    mkdirSync(privPath);
    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not a regular file");
    expect(statSync(privPath).isDirectory()).toBe(true);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(requestCount).toBe(0);
  });

  it("refuses a foreign owner from the opened descriptor before a request", async () => {
    const oldSeed = seedCurrentKey();
    const originalFstat = fs.fstatSync;
    const fixture = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
      const st = originalFstat(fd);
      Object.defineProperty(st, "uid", { value: process.getuid!() + 1 });
      return st;
    }) as typeof fs.fstatSync);
    restoreFixture = () => fixture.mockRestore();
    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
    expect(result.code).toBe(1);
    expect(fixture).toHaveBeenCalled();
    expect(result.stderr).toContain("owned by another user");
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(requestCount).toBe(0);
  });

  it("releases the lock when the preparation fails and the process exits 1, so the next rotation succeeds", async () => {
    const oldSeed = seedCurrentKey();
    const lockPath = join(keysDir, `${id}.rotate-key.lock`);
    const httpPort = await closedLoopbackPort();
    const cliPath = join(import.meta.dirname, "..", "src", "cli.ts");
    const childEnv: Record<string, string> = { ...process.env } as Record<string, string>;
    for (const key of ["FLAIR_ADMIN_PASS", "FLAIR_AGENT_ID", "FLAIR_TOKEN", "HDB_ADMIN_PASSWORD", "FLAIR_KEY_DIR", "FLAIR_TEST_ROTATE_KEY_PAUSE"]) delete childEnv[key];
    childEnv.HOME = tmpDir;
    // This fixture has stopped listening on the selected port, so preparation is
    // expected to be refused before sending: exit code 1, and `finally` releases the lock.
    const seen: string[] = [];
    const watcher = fs.watch(keysDir, (_event, name) => { if (name) seen.push(String(name)); });
    let code = 0;
    let stderr = "";
    try {
      const proc = Bun.spawn([
        "bun", cliPath, "agent", "rotate-key", id,
        "--ops-port", String(opsServer.port), "--port", String(httpPort),
        "--admin-pass", "throwaway-admin-pass-not-a-secret", "--admin-user", "admin",
        "--keys-dir", keysDir,
      ], { env: childEnv, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      stderr = await new Response(proc.stderr).text();
      code = await proc.exited;
      // The lock's event can arrive after the exit: wait for it, then close.
      const deadline = Date.now() + 5_000;
      while (!seen.includes(`${id}.rotate-key.lock`) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      watcher.close();
    }

    expect(code, stderr.slice(0, 500)).toBe(1);
    expect(stderr).toContain("the preparation request was not sent");
    expect(seen, "the rotation lock was taken during the run").toContain(`${id}.rotate-key.lock`);
    expect(existsSync(lockPath), "the lock is released").toBe(false);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(stagedOf(keysDir)).toEqual([]);

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });
    expect(result.code, result.stderr.slice(0, 500)).toBe(0);
    expect(publicKeyOfSeed(readFileSync(privPath))).toBe(storedPublicKey);
    expect(existsSync(lockPath)).toBe(false);
  }, 90_000);

  it("refuses a lock left by a dead run, naming the lock file and touching no key", async () => {
    const oldSeed = seedCurrentKey();
    const lockPath = join(keysDir, `${id}.rotate-key.lock`);
    writeFileSync(lockPath, `999999 ${new Date().toISOString()} host-a\n`);
    const before = readFileSync(privPath);

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(lockPath);
    expect(result.stderr).toMatch(/Remove .* only once no rotation of that agent is running\./);
    expect(readFileSync(privPath).equals(before)).toBe(true);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(backupsOf(keysDir, id)).toEqual([]);
    expect(requestCount).toBe(0);
    // A leftover lock is never reclaimed.
    expect(existsSync(lockPath)).toBe(true);
  }, 20_000);

  it("with an existing lock, a rotation reads no key and sends no request", async () => {
    const oldSeed = seedCurrentKey();
    const lockPath = join(keysDir, `${id}.rotate-key.lock`);
    writeFileSync(lockPath, `999999 ${new Date().toISOString()} host-a\n`);
    let keyRead = false;
    setAgentKeyFileTestHooks({ beforeKeyRead: () => { keyRead = true; } });

    const result = await runRotate({ id, keysDir, opsPort: opsServer.port, httpPort: httpServer.port });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("an existing lock");
    expect(result.stderr).toContain(lockPath);
    expect(keyRead).toBe(false);
    expect(requestCount).toBe(0);
    expect(readFileSync(privPath).equals(oldSeed)).toBe(true);
    expect(stagedOf(keysDir)).toEqual([]);
    expect(backupsOf(keysDir, id)).toEqual([]);
    expect(existsSync(lockPath)).toBe(true);
  }, 20_000);

});
