/**
 * flair#3452 — `flair principal add` over an EXISTING row that then refuses
 * removes only the key files THIS run attempted to create (checked against the
 * identity it published), and only after an UNAMBIGUOUS skipped insert. Every
 * ambiguous insert outcome keeps the files; a reused key is never touched.
 *
 * Local path only: explicit ephemeral `--ops-port` / `--port` point at this
 * file's stubs on 127.0.0.1, and the child HOME is a scratch dir.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";

const CHILD_DEADLINE_MS = 20_000;
const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const ID = "carol";
const HOME_ID = "home-a";
const OTHER_HOME_ID = "home-b";

type Mode =
  | "differing-home-reread"
  | "unreadable-reread"
  | "home-immutable"
  | "dormant"
  | "policy-invalid"
  | "no-row"
  | "other"
  | "malformed-message"
  | "transport"
  | "insert-non-2xx"
  | "insert-empty"
  | "insert-ambiguous"
  | "insert-success"
  | "skip-success";

function runCli(args: string[], env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv = { ...process.env, FLAIR_AGENT_ID: "", FLAIR_URL: "", FLAIR_OPS_PORT: "", FLAIR_TARGET: "", FLAIR_OPS_TARGET: "", ...env };
    const child = spawn(nodeBin({ env: childEnv, cwd: env.HOME }), [CLI_PATH, ...args], {
      cwd: env.HOME,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(new Error(childOverranDeadline("flair CLI", cliLeg(args), CHILD_DEADLINE_MS, { status: code, signal, elapsedMs: Date.now() - startedAt, stdout, stderr })));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

/** Ops API stub: one Instance row, an existing Agent row, and the configured insert answer. */
async function startOpsStub() {
  let mode: Mode = "home-immutable";
  let searches = 0;
  const operations: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      operations.push(body.operation);
      res.setHeader("Content-Type", "application/json");
      if (body.operation === "sql") {
        res.writeHead(200);
        res.end(JSON.stringify([{ id: HOME_ID }]));
        return;
      }
      if (body.operation === "search_by_id") {
        searches += 1;
        if (searches === 1) {
          res.writeHead(200);
          res.end(JSON.stringify([{ id: ID, kind: "agent", originatorInstanceId: HOME_ID }]));
          return;
        }
        if (mode === "unreadable-reread") {
          res.writeHead(500);
          res.end("[]");
          return;
        }
        const home = mode === "differing-home-reread" ? OTHER_HOME_ID : HOME_ID;
        res.writeHead(200);
        res.end(JSON.stringify([{ id: ID, kind: "agent", originatorInstanceId: home }]));
        return;
      }
      if (body.operation === "insert") {
        if (mode === "insert-non-2xx") {
          res.writeHead(500);
          res.end('{"error":"internal_error"}');
          return;
        }
        const answer =
          mode === "insert-empty" ? {}
          : mode === "insert-ambiguous" ? { inserted_hashes: [], skipped_hashes: [ID, OTHER_HOME_ID] }
          : mode === "insert-success" ? { inserted_hashes: [ID], skipped_hashes: [] }
          : { inserted_hashes: [], skipped_hashes: [ID] };
        res.writeHead(200);
        res.end(JSON.stringify(answer));
        return;
      }
      res.writeHead(200);
      res.end("[]");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    port,
    operations,
    setMode: (m: Mode) => { mode = m; searches = 0; operations.length = 0; },
  };
}

/** The Agent resource PATCH stub: answers according to `mode`, recording each target. */
async function startWriteBackStub() {
  let mode: Mode = "home-immutable";
  let duringPatch: (() => void) | null = null;
  const targets: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      targets.push(`${req.method} ${req.url}`);
      duringPatch?.();
      res.setHeader("Content-Type", "application/json");
      if (mode === "transport") {
        res.destroy();
        return;
      }
      if (mode === "home-immutable") {
        res.writeHead(409);
        res.end(JSON.stringify({ error: "originator_instance_immutable", message: `agent '${ID}' already has a home instance (${OTHER_HOME_ID})` }));
        return;
      }
      if (mode === "malformed-message") {
        res.writeHead(409);
        res.end('{"error":"originator_instance_immutable","message":{"toString":0}}');
        return;
      }
      if (mode === "dormant") {
        res.writeHead(403);
        res.end(JSON.stringify({ error: "surface_principal_dormant", message: "the stored principal's kind may not act" }));
        return;
      }
      if (mode === "policy-invalid") {
        res.writeHead(403);
        res.end(JSON.stringify({ error: "principal_policy_invalid", message: "the stored principal's kind is not valid" }));
        return;
      }
      if (mode === "no-row") {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "agent_principal_write_back_no_row", message: "no stored row" }));
        return;
      }
      if (mode === "other") {
        res.writeHead(500);
        res.end(JSON.stringify({ error: "internal_error", message: "the stored row write failed" }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    port,
    targets,
    setMode: (m: Mode) => { mode = m; duringPatch = null; targets.length = 0; },
    setDuringPatch: (fn: (() => void) | null) => { duringPatch = fn; },
  };
}

/** Names in the keys directory for this principal (read, never a stat before a later read). */
function keyFilesIn(keysDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(keysDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const wanted = new Set([`${ID}.key`, `${ID}.pub`]);
  return names.filter((name) => wanted.has(name)).sort();
}

let ops: Awaited<ReturnType<typeof startOpsStub>>;
let writeBack: Awaited<ReturnType<typeof startWriteBackStub>>;
let scratch: string;

const addArgs = (keysDir: string) => [
  "principal", "add", ID,
  "--ops-port", String(ops.port),
  "--port", String(writeBack.port),
  "--admin-pass", "local-pass-3452",
  "--admin-user", "admin",
  "--keys-dir", keysDir,
];

const REFUSALS: Array<{ mode: Mode; text: string }> = [
  { mode: "differing-home-reread", text: `already has a home instance (${OTHER_HOME_ID})` },
  { mode: "unreadable-reread", text: `could not read agent '${ID}' before writing it (HTTP 500)` },
  { mode: "home-immutable", text: `already has a home instance (${OTHER_HOME_ID})` },
  { mode: "dormant", text: "was not changed (surface_principal_dormant)" },
  { mode: "policy-invalid", text: "was not changed (principal_policy_invalid)" },
  { mode: "no-row", text: "could not confirm a stored agent row" },
  { mode: "other", text: "the stored row write failed" },
  { mode: "malformed-message", text: "originator_instance_immutable" },
  { mode: "transport", text: "the PATCH outcome is uncertain" },
];

const patchSkipped = (mode: Mode) => mode !== "differing-home-reread" && mode !== "unreadable-reread";

describe("principal add over an existing row keeps no key it created (#3452)", () => {
  beforeAll(async () => {
    ensureCliBuild();
    scratch = mkdtempSync(join(tmpdir(), "flair-3452-addkeys-"));
    ops = await startOpsStub();
    writeBack = await startWriteBackStub();
  }, 120_000);
  afterAll(async () => {
    for (const server of [ops.server, writeBack.server]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  for (const { mode, text } of REFUSALS) {
    test(`${mode}: a fresh key is removed when the skipped-insert add refuses`, async () => {
      ops.setMode(mode);
      writeBack.setMode(mode);
      const keysDir = join(scratch, `keys-${mode}-fresh`);
      const result = await runCli(addArgs(keysDir), { HOME: scratch });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(text);
      if (mode === "transport") expect(result.stderr).toContain("did not complete (");
      expect(result.stderr).toContain("The keypair this run attempted to create was removed.");
      expect(result.stderr).not.toContain("Cleanup was incomplete");
      expect(keyFilesIn(keysDir)).toEqual([]);
      expect(ops.operations).toEqual(["sql", "search_by_id", "insert", "search_by_id"]);
      expect(writeBack.targets).toEqual(patchSkipped(mode) ? [`PATCH /Agent/${ID}`] : []);
    }, 25_000);

    test(`${mode}: a reused key is byte-identical when the skipped-insert add refuses`, async () => {
      ops.setMode(mode);
      writeBack.setMode(mode);
      const keysDir = join(scratch, `keys-${mode}-present`);
      mkdirSync(keysDir, { recursive: true });
      const privateKey = Buffer.alloc(32, 7);
      const publicKey = Buffer.alloc(32, 9);
      writeFileSync(join(keysDir, `${ID}.key`), privateKey, { mode: 0o600 });
      writeFileSync(join(keysDir, `${ID}.pub`), publicKey, { mode: 0o600 });
      const result = await runCli(addArgs(keysDir), { HOME: scratch });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(text);
      expect(result.stderr).not.toContain("The keypair this run attempted to create was removed.");
      expect(result.stderr).not.toContain("Cleanup was incomplete");
      expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
      expect(readFileSync(join(keysDir, `${ID}.key`))).toEqual(privateKey);
      expect(readFileSync(join(keysDir, `${ID}.pub`))).toEqual(publicKey);
      expect(writeBack.targets).toEqual(patchSkipped(mode) ? [`PATCH /Agent/${ID}`] : []);
    }, 25_000);
  }

  test("a malformed error message never escapes as a conversion error", async () => {
    ops.setMode("malformed-message");
    writeBack.setMode("malformed-message");
    const keysDir = join(scratch, "keys-malformed-message-text");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Error: originator_instance_immutable`);
    expect(result.stderr).not.toContain("TypeError");
    expect(result.stderr).not.toContain("toString");
    expect(keyFilesIn(keysDir)).toEqual([]);
  }, 25_000);

  for (const role of ["key", "pub"] as const) {
    test(`a failed unlink of the ${role} file reports incomplete cleanup and keeps the rest`, async () => {
      ops.setMode("home-immutable");
      writeBack.setMode("home-immutable");
      const keysDir = join(scratch, `keys-unlink-fail-${role}`);
      const failed = join(keysDir, `${ID}.${role}`);
      const result = await runCli(addArgs(keysDir), { HOME: scratch, FLAIR_TEST_PRINCIPAL_ADD_UNLINK_FAIL: failed });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`already has a home instance (${OTHER_HOME_ID})`);
      expect(result.stderr).toContain("Cleanup was incomplete; these files were left in place:");
      expect(result.stderr).toContain(failed);
      expect(result.stderr).not.toContain("was removed.");
      expect(keyFilesIn(keysDir)).toEqual([`${ID}.${role}`]);
    }, 25_000);
  }

  for (const mode of ["insert-empty", "insert-ambiguous"] as const) {
    test(`${mode}: both files are kept, no PATCH is sent and no cleanup is claimed`, async () => {
      ops.setMode(mode);
      writeBack.setMode(mode);
      const keysDir = join(scratch, `keys-${mode}`);
      const result = await runCli(addArgs(keysDir), { HOME: scratch });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("the registration outcome is uncertain");
      expect(result.stderr).not.toContain("Cleanup was incomplete");
      expect(result.stderr).not.toContain("was removed");
      expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
      expect(writeBack.targets).toEqual([]);
      expect(ops.operations).toEqual(["sql", "search_by_id", "insert"]);
    }, 25_000);
  }

  test("insert-non-2xx: both files are kept, no PATCH is sent and no cleanup is claimed", async () => {
    ops.setMode("insert-non-2xx");
    writeBack.setMode("insert-non-2xx");
    const keysDir = join(scratch, "keys-insert-non-2xx");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Error: 500");
    expect(result.stderr).not.toContain("Cleanup was incomplete");
    expect(result.stderr).not.toContain("was removed");
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
    expect(writeBack.targets).toEqual([]);
    expect(ops.operations).toEqual(["sql", "search_by_id", "insert"]);
  }, 25_000);

  test("a successful insert keeps both files and sends no PATCH", async () => {
    ops.setMode("insert-success");
    writeBack.setMode("insert-success");
    const keysDir = join(scratch, "keys-insert-success");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Principal '${ID}' created`);
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
    expect(writeBack.targets).toEqual([]);
    expect(ops.operations).toEqual(["sql", "search_by_id", "insert"]);
  }, 25_000);

  test("a confirmed skip whose write-back succeeds keeps both files", async () => {
    ops.setMode("skip-success");
    writeBack.setMode("skip-success");
    const keysDir = join(scratch, "keys-skip-success");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Principal '${ID}' created`);
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
    expect(writeBack.targets).toEqual([`PATCH /Agent/${ID}`]);
  }, 25_000);

  test("an occupied public path is left in place and reported as incomplete cleanup", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("home-immutable");
    const keysDir = join(scratch, "keys-occupied-pub");
    mkdirSync(keysDir, { recursive: true });
    const occupant = Buffer.from("the existing public key");
    writeFileSync(join(keysDir, `${ID}.pub`), occupant, { mode: 0o600 });
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`public key file ${join(keysDir, `${ID}.pub`)} already exists; refusing to replace it`);
    expect(result.stderr).toContain("Cleanup was incomplete; these files were left in place:");
    expect(result.stderr).not.toContain("was removed.");
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.pub`]);
    expect(readFileSync(join(keysDir, `${ID}.pub`))).toEqual(occupant);
    expect(writeBack.targets).toEqual([]);
  }, 25_000);

  test("a symlink at the key path is refused and left alone", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("home-immutable");
    const keysDir = join(scratch, "keys-symlink");
    mkdirSync(keysDir, { recursive: true });
    const target = join(scratch, "symlink-target");
    writeFileSync(target, Buffer.alloc(32, 3), { mode: 0o600 });
    symlinkSync(target, join(keysDir, `${ID}.key`));
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is a symlink");
    expect(result.stderr).not.toContain("was removed");
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`]);
    expect(readFileSync(target)).toEqual(Buffer.alloc(32, 3));
    expect(writeBack.targets).toEqual([]);
    expect(ops.operations).toEqual(["sql", "search_by_id"]);
  }, 25_000);

  test("a key file replaced while the PATCH is pending is left in place", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("home-immutable");
    const keysDir = join(scratch, "keys-replaced-during-patch");
    const pubPath = join(keysDir, `${ID}.pub`);
    const replacement = Buffer.from("a replacement written by someone else");
    const staged = join(scratch, "replacement-pub-file");
    writeFileSync(staged, replacement, { mode: 0o600 });
    writeBack.setDuringPatch(() => {
      // rename publishes a different, already-allocated inode over the path.
      renameSync(staged, pubPath);
    });
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Cleanup was incomplete; these files were left in place:");
    expect(result.stderr).toContain(`${pubPath} (the path no longer names the file this run created)`);
    expect(result.stderr).not.toContain("was removed.");
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.pub`]);
    expect(readFileSync(pubPath)).toEqual(replacement);
  }, 25_000);

  test("a keys directory replaced while the PATCH is pending leaves both entries alone", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("home-immutable");
    const keysDir = join(scratch, "keys-changed-dir");
    const movedDir = `${keysDir}-moved`;
    const decoyKey = Buffer.from("a decoy private key in the new directory");
    const decoyPub = Buffer.from("a decoy public key in the new directory");
    writeBack.setDuringPatch(() => {
      renameSync(keysDir, movedDir);
      mkdirSync(keysDir);
      writeFileSync(join(keysDir, `${ID}.key`), decoyKey, { mode: 0o600 });
      writeFileSync(join(keysDir, `${ID}.pub`), decoyPub, { mode: 0o600 });
    });
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Cleanup was incomplete; these files were left in place:");
    expect(result.stderr).toContain("the keys directory no longer names the directory this run wrote to");
    expect(result.stderr).not.toContain("was removed.");
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
    expect(readFileSync(join(keysDir, `${ID}.key`))).toEqual(decoyKey);
    expect(readFileSync(join(keysDir, `${ID}.pub`))).toEqual(decoyPub);
    expect(keyFilesIn(movedDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
  }, 25_000);
});
