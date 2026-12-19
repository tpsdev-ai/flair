/**
 * flair#3452 — `flair principal add` REPORTS the keypair a refused add created
 * and never deletes it; an ambiguous insert reply stops registration; writes
 * never follow redirects; a fresh keypair refuses an occupied public key file.
 * A reused key gets the refusal alone. Local path only: explicit ephemeral
 * `--ops-port` / `--port` point at this file's stubs on 127.0.0.1, and the
 * child HOME is a scratch dir.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nacl from "tweetnacl";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";

const CHILD_DEADLINE_MS = 20_000;
const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");
const ID = "carol";
const HOME_ID = "home-a";
const OTHER_HOME_ID = "home-b";

type Refusal =
  | "differing-home-reread"
  | "unreadable-reread"
  | "home-immutable"
  | "dormant"
  | "policy-invalid"
  | "no-row"
  | "other"
  | "malformed-message"
  | "transport"
  | "patch-redirect"
  | "immutable-empty-message"
  | "dormant-object-message"
  | "other-malformed";

function runCli(
  args: string[],
  env: Record<string, string> = {},
  nodeArgs: string[] = [],
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv = { ...process.env, FLAIR_AGENT_ID: "", FLAIR_URL: "", FLAIR_OPS_PORT: "", FLAIR_TARGET: "", FLAIR_OPS_TARGET: "", ...env };
    const child = spawn(nodeBin({ env: childEnv, cwd: env.HOME }), [...nodeArgs, CLI_PATH, ...args], {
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

interface InsertAnswer {
  status: number;
  body: string;
  destroy?: boolean;
}

const SKIP_INSERT: InsertAnswer = { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [ID] }) };

/** Ops API stub: one Instance row, an existing Agent row, and a settable insert answer. */
async function startOpsStub() {
  let mode: Refusal = "home-immutable";
  let firstReadUnreadable = false;
  let insertAnswer: InsertAnswer = SKIP_INSERT;
  let searches = 0;
  const operations: string[] = [];
  const inserts: Array<Record<string, unknown>> = [];
  let requests = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requests += 1;
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: { operation?: string; records?: Array<Record<string, unknown>> };
      try { body = JSON.parse(raw); } catch { body = {}; }
      operations.push(body.operation ?? req.method ?? "?");
      res.setHeader("Content-Type", "application/json");
      if (body.operation === "sql") {
        res.writeHead(200);
        res.end(JSON.stringify([{ id: HOME_ID }]));
        return;
      }
      if (body.operation === "search_by_id") {
        searches += 1;
        if (searches === 1 && firstReadUnreadable) {
          res.writeHead(500);
          res.end("[]");
          return;
        }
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
        if (insertAnswer.destroy) {
          res.destroy();
          return;
        }
        inserts.push(body.records?.[0] ?? {});
        if (insertAnswer.status >= 300 && insertAnswer.status < 400) res.setHeader("Location", "/apparently-ok");
        res.writeHead(insertAnswer.status);
        res.end(insertAnswer.body);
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
    inserts,
    get requests() { return requests; },
    setMode: (m: Refusal) => { mode = m; searches = 0; firstReadUnreadable = false; operations.length = 0; inserts.length = 0; insertAnswer = SKIP_INSERT; requests = 0; },
    setFirstReadUnreadable: () => { firstReadUnreadable = true; },
    setInsert: (answer: InsertAnswer) => { insertAnswer = answer; },
  };
}

/** The Agent resource PATCH stub: answers according to `mode`, recording each target and body. */
async function startWriteBackStub() {
  let mode: Refusal | "ok" = "home-immutable";
  const targets: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      targets.push(`${req.method} ${req.url}`);
      try { bodies.push(JSON.parse(raw)); } catch { bodies.push({}); }
      res.setHeader("Content-Type", "application/json");
      if (mode === "transport") { res.destroy(); return; }
      if (mode === "patch-redirect") {
        res.writeHead(307, { Location: "/apparently-ok" });
        res.end();
        return;
      }
      if (mode === "home-immutable") {
        res.writeHead(409);
        res.end(JSON.stringify({ error: "originator_instance_immutable", message: `agent '${ID}' already has a home instance (${OTHER_HOME_ID})` }));
        return;
      }
      if (mode === "immutable-empty-message") {
        res.writeHead(409);
        res.end(JSON.stringify({ error: "originator_instance_immutable", message: "" }));
        return;
      }
      if (mode === "dormant-object-message") {
        res.writeHead(403);
        res.end('{"error":"surface_principal_dormant","message":{"toString":0}}');
        return;
      }
      if (mode === "other-malformed") {
        res.writeHead(500);
        res.end('{"error":"internal_error","message":{"toString":0}}');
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
    bodies,
    setMode: (m: Refusal | "ok") => { mode = m; targets.length = 0; bodies.length = 0; },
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

/** The audit fingerprint a reader derives from the published file, not from the message. */
function fingerprintOf(pubPath: string): string {
  return createHash("sha256").update(readFileSync(pubPath).toString("base64url")).digest("hex");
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

/** A prior pair on disk: a valid 32-byte seed and a distinct public key. */
function writeReusedPair(keysDir: string): { privateKey: Buffer; publicKey: Buffer } {
  mkdirSync(keysDir, { recursive: true });
  const privateKey = Buffer.alloc(32, 7);
  const publicKey = Buffer.alloc(32, 9);
  writeFileSync(join(keysDir, `${ID}.key`), privateKey, { mode: 0o600 });
  writeFileSync(join(keysDir, `${ID}.pub`), publicKey, { mode: 0o600 });
  return { privateKey, publicKey };
}

const UNCERTAIN_MARK = "the registration outcome is uncertain";
const NOTICE_FIRST = "This run created";
const NOTICE_SECOND = "Before removing these files, stop competing key operations.";

const INSERT_CASES: Array<{ name: string; answer: InsertAnswer; outcome: "inserted" | "skipped" | "uncertain" }> = [
  { name: "inserted shape", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [] }) }, outcome: "inserted" },
  { name: "skipped shape", answer: SKIP_INSERT, outcome: "skipped" },
  { name: "missing skipped_hashes", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID] }) }, outcome: "uncertain" },
  { name: "missing inserted_hashes", answer: { status: 200, body: JSON.stringify({ skipped_hashes: [ID] }) }, outcome: "uncertain" },
  { name: "null skipped_hashes", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: null }) }, outcome: "uncertain" },
  { name: "non-array inserted_hashes", answer: { status: 200, body: JSON.stringify({ inserted_hashes: ID, skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "both arrays empty", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "both arrays populated", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [ID] }) }, outcome: "uncertain" },
  { name: "wrong id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: ["dave"] }) }, outcome: "uncertain" },
  { name: "extra id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [ID, "dave"] }) }, outcome: "uncertain" },
  { name: "duplicate id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [ID, ID] }) }, outcome: "uncertain" },
  { name: "nested id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [[ID]] }) }, outcome: "uncertain" },
  { name: "numeric equivalent", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [0] }) }, outcome: "uncertain" },
  { name: "conversion object", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [{ toString: 0 }] }) }, outcome: "uncertain" },
  { name: "inserted with an error", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [], error: { code: "x" } }) }, outcome: "uncertain" },
  { name: "skipped with an error", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [ID], error: "boom" }) }, outcome: "uncertain" },
  { name: "empty object", answer: { status: 200, body: "{}" }, outcome: "uncertain" },
  { name: "array body", answer: { status: 200, body: JSON.stringify([ID]) }, outcome: "uncertain" },
  { name: "string body", answer: { status: 200, body: JSON.stringify("ok") }, outcome: "uncertain" },
  { name: "unreadable json", answer: { status: 200, body: "{" }, outcome: "uncertain" },
];

const slug = (name: string) => name.replace(/[^a-z0-9]+/gi, "-");

describe("principal add: insert classification, refusals and reporting (#3452)", () => {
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

  for (const { name, answer, outcome } of INSERT_CASES) {
    test(`insert answer: ${name} is ${outcome}`, async () => {
      ops.setMode("home-immutable");
      writeBack.setMode("ok");
      ops.setInsert(answer);
      const keysDir = join(scratch, `class-${slug(name)}`);
      const result = await runCli(addArgs(keysDir), { HOME: scratch });
      if (outcome === "uncertain") {
        expect(result.code, result.stderr).toBe(1);
        expect(result.stderr).toContain("the insert for principal 'carol' was not confirmed by the operations API");
        expect(result.stderr).toContain(UNCERTAIN_MARK);
        expect(result.stderr).not.toContain(NOTICE_FIRST);
        expect(result.stderr).not.toContain("Re-run");
        expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
        expect(writeBack.targets).toEqual([]);
        expect(ops.operations).toEqual(["sql", "search_by_id", "insert"]);
        return;
      }
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).not.toContain(UNCERTAIN_MARK);
      expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
      const pub = readFileSync(join(keysDir, `${ID}.pub`)).toString("base64url");
      expect(ops.inserts[0]!.publicKey, "the insert did not carry the derived key").toBe(pub);
      if (outcome === "inserted") {
        expect(writeBack.targets).toEqual([]);
      } else {
        expect(writeBack.targets).toEqual([`PATCH /Agent/${ID}`]);
        expect(writeBack.bodies[0]!.publicKey, "the guarded PATCH carried the public key").toBeUndefined();
      }
    }, 25_000);
  }

  const ROUTES: Array<{ name: string; answer: InsertAnswer }> = [
    { name: "rejected fetch", answer: { status: 200, body: "", destroy: true } },
    { name: "redirect", answer: { status: 302, body: "" } },
    { name: "non-2xx", answer: { status: 500, body: '{"error":"internal_error"}' } },
    { name: "unreadable json", answer: { status: 200, body: "{" } },
  ];

  for (const { name, answer } of ROUTES) {
    for (const reused of [false, true]) {
      test(`insert ${name} (${reused ? "reused" : "fresh"} key) stops at the insert and keeps the files`, async () => {
        ops.setMode("home-immutable");
        writeBack.setMode("ok");
        ops.setInsert(answer);
        const keysDir = join(scratch, `route-${slug(name)}-${reused ? "reused" : "fresh"}`);
        const prior = reused ? writeReusedPair(keysDir) : null;
        const result = await runCli(addArgs(keysDir), { HOME: scratch });
        expect(result.code, result.stderr).toBe(1);
        expect(result.stderr).toContain(UNCERTAIN_MARK);
        expect(result.stderr).not.toContain(NOTICE_FIRST);
        expect(result.stderr).not.toContain("Re-run");
        expect(result.stderr).not.toContain("the PATCH outcome");
        expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
        if (prior) {
          expect(readFileSync(join(keysDir, `${ID}.key`)).toString("base64")).toBe(prior.privateKey.toString("base64"));
          expect(readFileSync(join(keysDir, `${ID}.pub`)).toString("base64")).toBe(prior.publicKey.toString("base64"));
        }
        expect(writeBack.targets).toEqual([]);
        expect(ops.operations).toEqual(["sql", "search_by_id", "insert"]);
        expect(ops.requests, "the insert request was followed").toBe(3);
      }, 25_000);
    }
  }

  const REFUSALS: Array<{ mode: Refusal | "other-malformed"; text: string; patch: boolean }> = [
    { mode: "differing-home-reread", text: `already has a home instance (${OTHER_HOME_ID})`, patch: false },
    { mode: "unreadable-reread", text: `could not read agent '${ID}' before writing it (HTTP 500)`, patch: false },
    { mode: "home-immutable", text: `already has a home instance (${OTHER_HOME_ID})`, patch: true },
    { mode: "dormant", text: "was not changed (surface_principal_dormant): the stored principal's kind may not act", patch: true },
    { mode: "policy-invalid", text: "was not changed (principal_policy_invalid): the stored principal's kind is not valid", patch: true },
    { mode: "no-row", text: "could not confirm a stored agent row, so it was not changed and not re-created", patch: true },
    { mode: "other", text: "failed (500: the stored row write failed); the PATCH outcome is uncertain", patch: true },
    { mode: "transport", text: "the PATCH outcome is uncertain", patch: true },
    { mode: "patch-redirect", text: "failed (307); the PATCH outcome is uncertain", patch: true },
  ];

  for (const { mode, text, patch } of REFUSALS) {
    for (const reused of [false, true]) {
      test(`${mode} (${reused ? "reused" : "fresh"} key) reports the original refusal and keeps the pair`, async () => {
        ops.setMode(mode);
        writeBack.setMode(mode);
        const keysDir = join(scratch, `refusal-${slug(mode)}-${reused ? "reused" : "fresh"}`);
        const prior = reused ? writeReusedPair(keysDir) : null;
        const result = await runCli(addArgs(keysDir), { HOME: scratch });
        expect(result.code, result.stderr).toBe(1);
        expect(result.stderr).toContain(text);
        expect(result.stderr).not.toContain("Re-run");
        if (reused) {
          expect(result.stderr).not.toContain(NOTICE_FIRST);
          expect(result.stderr).not.toContain(NOTICE_SECOND);
          expect(readFileSync(join(keysDir, `${ID}.key`)).toString("base64")).toBe(prior!.privateKey.toString("base64"));
          expect(readFileSync(join(keysDir, `${ID}.pub`)).toString("base64")).toBe(prior!.publicKey.toString("base64"));
        } else {
          expect(result.stderr).toContain(NOTICE_FIRST);
          expect(result.stderr).toContain(NOTICE_SECOND);
          expect(result.stderr).toContain(`(fingerprint \`${fingerprintOf(join(keysDir, `${ID}.pub`))}\`)`);
          expect(readFileSync(join(keysDir, `${ID}.pub`)).length).toBe(32);
        }
        expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
        expect(ops.operations).toEqual(["sql", "search_by_id", "insert", "search_by_id"]);
        expect(writeBack.targets).toEqual(patch ? [`PATCH /Agent/${ID}`] : []);
      }, 25_000);
    }
  }

  test("a generic 500 whose message is an object prints no coercion", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("other-malformed");
    const keysDir = join(scratch, "message-object-generic");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`failed (500); the PATCH outcome is uncertain`);
    expect(result.stderr).not.toContain("TypeError");
    expect(result.stderr).not.toContain("toString");
  }, 25_000);

  test("an immutable 409 with an empty message falls back to the named error", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("immutable-empty-message");
    const keysDir = join(scratch, "message-empty-immutable");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Error: originator_instance_immutable");
    expect(result.stderr).toContain(NOTICE_FIRST);
  }, 25_000);

  test("a policy 403 with an object message keeps its original text", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("dormant-object-message");
    const keysDir = join(scratch, "message-object-policy");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Error: principal '${ID}' was not changed (surface_principal_dormant)`);
    expect(result.stderr).not.toContain("Error: principal 'carol' was not changed (surface_principal_dormant): ");
    expect(result.stderr).not.toContain("TypeError");
  }, 25_000);

  test("a disconnected PATCH reports its cause label and PATCH uncertainty", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("transport");
    const keysDir = join(scratch, "message-transport-label");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/did not complete \([A-Za-z0-9_]+\)/);
    expect(result.stderr).not.toContain("did not complete ()");
    expect(result.stderr).not.toContain("undefined");
    expect(result.stderr).toContain("the PATCH outcome is uncertain");
  }, 25_000);

  /** A preload that arms the key-file test hooks in the CLI child (same module URL). */
  function writePubHook(action: "occupy" | "fail"): string {
    const hookPath = join(scratch, `pub-hook-${action}.mjs`);
    const modulePath = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "lib", "agent-key-file.js");
    const source =
      'import { writeFileSync } from "node:fs";\n' +
      `import { setAgentKeyFileTestHooks } from ${JSON.stringify(modulePath)};\n` +
      'const action = process.env.FLAIR_3452_PUB_HOOK;\n' +
      'setAgentKeyFileTestHooks({\n' +
      '  beforePublish(tempPath, finalPath) {\n' +
      '    if (!finalPath.endsWith(".pub")) return;\n' +
      '    if (action === "occupy") writeFileSync(finalPath, process.env.FLAIR_3452_OCCUPANT ?? "occupied", { mode: 0o600, flag: "wx" });\n' +
      '    else if (action === "fail") throw new Error("simulated public-key publication failure");\n' +
      '  },\n' +
      '});\n';
    writeFileSync(hookPath, source);
    return hookPath;
  }

  test("an occupied public path refuses before a seed is generated", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("ok");
    const keysDir = join(scratch, "pub-occupied");
    mkdirSync(keysDir, { recursive: true });
    const occupant = Buffer.from("the existing public key");
    writeFileSync(join(keysDir, `${ID}.pub`), occupant, { mode: 0o600 });
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`public key file ${join(keysDir, `${ID}.pub`)} already exists; refusing to replace it`);
    expect(result.stderr).not.toContain(NOTICE_FIRST);
    expect(existsSync(join(keysDir, `${ID}.key`)), "a seed was generated over an occupied public path").toBe(false);
    expect(readFileSync(join(keysDir, `${ID}.pub`)).toString("base64")).toBe(occupant.toString("base64"));
    expect(ops.operations).toEqual(["sql", "search_by_id"]);
    expect(writeBack.targets).toEqual([]);
  }, 25_000);

  test("a symlink at the public path refuses before a seed is generated", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("ok");
    const keysDir = join(scratch, "pub-symlink");
    mkdirSync(keysDir, { recursive: true });
    const target = join(scratch, "pub-symlink-target");
    writeFileSync(target, Buffer.alloc(32, 3), { mode: 0o600 });
    symlinkSync(target, join(keysDir, `${ID}.pub`));
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists; refusing to replace it");
    expect(existsSync(join(keysDir, `${ID}.key`)), "a seed was generated over a symlinked public path").toBe(false);
    expect(readFileSync(target).toString("base64")).toBe(Buffer.alloc(32, 3).toString("base64"));
    expect(ops.operations).toEqual(["sql", "search_by_id"]);
  }, 25_000);

  test("a competing publication is never overwritten and the report is partial", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("ok");
    const keysDir = join(scratch, "pub-competing");
    const hook = writePubHook("occupy");
    const occupant = "a public key written by a competing run";
    const result = await runCli(addArgs(keysDir), { HOME: scratch, FLAIR_3452_PUB_HOOK: "occupy", FLAIR_3452_OCCUPANT: occupant }, ["--import", hook]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`This run created the private key file \`${join(keysDir, `${ID}.key`)}\``);
    expect(result.stderr).toContain("no insert was sent, and that file was left in place.");
    expect(result.stderr).not.toContain(`and \`${join(keysDir, `${ID}.pub`)}\``);
    expect(result.stderr).not.toContain("fingerprint");
    expect(readFileSync(join(keysDir, `${ID}.pub`), "utf8")).toBe(occupant);
    expect(readFileSync(join(keysDir, `${ID}.key`)).length).toBe(32);
    expect(ops.operations).toEqual(["sql", "search_by_id"]);
    expect(writeBack.targets).toEqual([]);
  }, 25_000);

  test("a public-write failure after private creation keeps the seed and stops before insert", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("ok");
    const keysDir = join(scratch, "pub-write-failure");
    const hook = writePubHook("fail");
    const result = await runCli(addArgs(keysDir), { HOME: scratch, FLAIR_3452_PUB_HOOK: "fail" }, ["--import", hook]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("simulated public-key publication failure");
    expect(result.stderr).toContain(`This run created the private key file \`${join(keysDir, `${ID}.key`)}\``);
    expect(result.stderr).toContain("no insert was sent, and that file was left in place.");
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`]);
    expect(ops.operations).toEqual(["sql", "search_by_id"]);
    expect(writeBack.targets).toEqual([]);
  }, 25_000);

  test("a fresh refusal names both paths, the derived fingerprint and the conditional guidance", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("home-immutable");
    const keysDir = join(scratch, "report-fresh");
    const privPath = join(keysDir, `${ID}.key`);
    const pubPath = join(keysDir, `${ID}.pub`);
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    const fingerprint = fingerprintOf(pubPath);
    expect(result.stderr).toContain(`This run created \`${privPath}\` and \`${pubPath}\`.`);
    expect(result.stderr).toContain(`Its insert was skipped and this run did not register the public key (fingerprint \`${fingerprint}\`).`);
    expect(result.stderr).toContain("Another command may have registered it. A later run can reuse it.");
    expect(result.stderr).toContain("Remove only that verified pair. If unsure, keep both.");
    // The retained pair still matches: the public key derives from the seed on disk.
    const derived = Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(readFileSync(privPath))).publicKey);
    expect(readFileSync(pubPath).toString("base64")).toBe(derived.toString("base64"));
    expect(result.stderr.split("\n").some((line) => line.trimStart().startsWith("rm "))).toBe(false);
  }, 25_000);

  test("a reused pair and a replaced public file survive without ownership or removal claims", async () => {
    ops.setMode("differing-home-reread");
    writeBack.setMode("ok");
    const keysDir = join(scratch, "report-reused");
    const prior = writeReusedPair(keysDir);
    const replacedPub = Buffer.alloc(32, 11);
    writeFileSync(join(keysDir, `${ID}.pub`), replacedPub, { mode: 0o600 });
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`already has a home instance (${OTHER_HOME_ID})`);
    expect(result.stderr).not.toContain(NOTICE_FIRST);
    expect(result.stderr).not.toContain(NOTICE_SECOND);
    expect(readFileSync(join(keysDir, `${ID}.key`)).toString("base64")).toBe(prior.privateKey.toString("base64"));
    expect(readFileSync(join(keysDir, `${ID}.pub`)).toString("base64")).toBe(replacedPub.toString("base64"));
  }, 25_000);

  test("confirmed insert and confirmed skipped write-back exit 0 without refusal advice", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("ok");
    ops.setInsert({ status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [] }) });
    const inserted = await runCli(addArgs(join(scratch, "control-inserted")), { HOME: scratch });
    expect(inserted.code, inserted.stderr).toBe(0);
    expect(inserted.stderr).not.toContain(NOTICE_FIRST);
    expect(inserted.stderr).not.toContain(UNCERTAIN_MARK);

    ops.setMode("home-immutable");
    writeBack.setMode("ok");
    const skipped = await runCli(addArgs(join(scratch, "control-skipped")), { HOME: scratch });
    expect(skipped.code, skipped.stderr).toBe(0);
    expect(skipped.stderr).not.toContain(NOTICE_FIRST);
    expect(writeBack.targets).toEqual([`PATCH /Agent/${ID}`]);
  }, 25_000);

  test("a preflight refusal creates no key file", async () => {
    ops.setMode("home-immutable");
    ops.setFirstReadUnreadable();
    writeBack.setMode("ok");
    const keysDir = join(scratch, "control-preflight");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`could not read agent '${ID}'`);
    expect(keyFilesIn(keysDir)).toEqual([]);
    expect(ops.operations).toEqual(["sql", "search_by_id"]);
    expect(ops.inserts).toEqual([]);
  }, 25_000);

  test("a competing registration of the same key leaves its matching seed untouched", async () => {
    ops.setMode("home-immutable");
    writeBack.setMode("ok");
    const keysDir = join(scratch, "registration-competitor");
    const first = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(first.code, first.stderr).toBe(0);
    const privateKey = readFileSync(join(keysDir, `${ID}.key`));
    const publicKey = readFileSync(join(keysDir, `${ID}.pub`));
    const registered = publicKey.toString("base64url");
    expect(ops.inserts[0]!.publicKey).toBe(registered);

    // Another command registered exactly this key before this run's skip.
    ops.setMode("differing-home-reread");
    const second = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(second.code).toBe(1);
    expect(second.stderr).toContain(`already has a home instance (${OTHER_HOME_ID})`);
    expect(second.stderr).not.toContain(NOTICE_FIRST);
    expect(ops.inserts[0]!.publicKey).toBe(registered);
    expect(readFileSync(join(keysDir, `${ID}.key`)).toString("base64")).toBe(privateKey.toString("base64"));
    expect(readFileSync(join(keysDir, `${ID}.pub`)).toString("base64")).toBe(publicKey.toString("base64"));
  }, 25_000);

  test("--help and a malformed -carol argument never print broken retry advice", async () => {
    const help = await runCli(["principal", "add", "--help"], { HOME: scratch });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage:");
    expect(help.stdout).not.toContain("Re-run");
    const malformed = await runCli(["principal", "add", "-carol"], { HOME: scratch });
    expect(malformed.code).not.toBe(0);
    expect(malformed.stdout + malformed.stderr).not.toContain("Re-run");
  }, 25_000);
});
