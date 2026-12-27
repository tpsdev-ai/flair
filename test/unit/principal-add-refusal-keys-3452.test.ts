/** flair#3452 — principal add reports newly published files on refusal or uncertainty. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { provableLoopbackIo } from "../helpers/simulated-instance-guard.ts";
import { LSOF_PATH, PS_PATH } from "../../src/lib/listener-table.ts";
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

function runCli(
  args: string[],
  env: Record<string, string> = {},
  nodeArgs: string[] = [],
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const childEnv = { ...process.env, FLAIR_AGENT_ID: "", FLAIR_URL: "", FLAIR_OPS_PORT: "", FLAIR_TARGET: "", FLAIR_OPS_TARGET: "", ...env };
    writeFileSync(join(scratch, "scenario.json"), JSON.stringify({ preflight, answer }));
    writeFileSync(join(scratch, "requests.jsonl"), "");
    const child = spawn(nodeBin({ env: childEnv, cwd: env.HOME }), ["--import", hookPath, ...nodeArgs, CLI_PATH, ...args], {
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
      try {
        const requests = readFileSync(join(scratch, "requests.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
        operations = requests.map(({ body }) => body.operation ?? body.op);
        for (const { url, method, redirect, body } of requests) {
          expect(method).toBe("POST");
          expect(url).toBe(body.operation ? "http://127.0.0.1:34520/" : "http://127.0.0.1:34521/AgentAdminMutation");
          if (body.op) expect(redirect).toBe("manual");
        }
        creation = requests.find(({ body }) => body.op === "addPrincipal")?.body;
        resolve({ stdout, stderr, code });
      } catch (err) { reject(err); }
    });
  });
}

interface CommandAnswer {
  status: number;
  body: string;
  destroy?: boolean;
}

const UPDATED: CommandAnswer = { status: 200, body: JSON.stringify({ update_hashes: [ID], skipped_hashes: [] }) };
const REFUSED: CommandAnswer = { status: 409, body: JSON.stringify({ error: "originator_instance_immutable" }) };
const PREFLIGHT = ["sql", "search_by_id"];
const PREPARED = [...PREFLIGHT, "prepare"];
const SENT = [...PREPARED, "addPrincipal"];
let answer: CommandAnswer;
let preflight: { id?: string; instance?: string; home?: string; absent?: boolean; unreadable?: boolean; sqlFailure?: string };
let operations: string[];
let creation: Record<string, unknown>;

beforeEach(() => {
  answer = REFUSED;
  preflight = {};
});

/** Run the built CLI with a simulated listener table and record its guarded requests. */
function writeCommandHook(): string {
  const hook = join(scratch, "command.mjs");
  const io = provableLoopbackIo().run!;
  const guards = join(import.meta.dirname, "../../dist/lib/guarded-instance-fetch.js");
  writeFileSync(hook, `
    import { resetCommandInstanceGuards } from ${JSON.stringify(guards)};
    import { readFileSync, appendFileSync } from "node:fs";
    const { preflight, answer } = JSON.parse(readFileSync("scenario.json", "utf8"));
    resetCommandInstanceGuards({ env: {}, io: { platform: "darwin", run(file, args) {
      if (file === ${JSON.stringify(LSOF_PATH)}) return ${JSON.stringify(io(LSOF_PATH, ["-iTCP:34520,34521"]))};
      if (args.includes("lstart=")) return ${JSON.stringify(io(PS_PATH, ["lstart="]))};
      if (args.includes("command=")) return ${JSON.stringify(io(PS_PATH, ["command="]))};
      throw new Error("unexpected listener lookup");
    } } });
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      const { operation, op, id, name, kind, admin, defaultTrustTier, runtime, publicKey } = body;
      appendFileSync("requests.jsonl", JSON.stringify({ url, method: init.method, redirect: init.redirect, body }) + "\\n");
      if (operation === "sql") return preflight.sqlFailure
        ? new Response(preflight.sqlFailure, { status: 500 })
        : Response.json([{ id: preflight.instance ?? "home-a" }]);
      if (operation === "search_by_id") return Response.json(preflight.absent ? [] :
        [{ id: preflight.id ?? "carol", kind: "agent", originatorInstanceId: preflight.home ?? "home-a" }],
        { status: preflight.unreadable ? 500 : 200 });
      if (op === "prepare") return Response.json({ ...body, protocol: 1, version: null, mode: null });
      if (op !== "addPrincipal") throw new Error("unexpected command");
      if (answer.destroy) throw Object.assign(new TypeError("socket closed"), { cause: { code: "ECONNRESET" } });
      const status = answer.status;
      if (status >= 300 && status < 400) return new Response("", { status, headers: { Location: "/apparently-ok" } });
      let reply;
      try { reply = JSON.parse(answer.body); } catch { return new Response(answer.body, { status }); }
      if (reply && typeof reply === "object" && ("inserted_hashes" in reply || "update_hashes" in reply || "skipped_hashes" in reply)) {
        const updatedAt = new Date().toISOString();
        const stored = { id, name, displayName: name, kind, type: kind, status: "active", admin, role: "agent",
          defaultTrustTier, runtime, updatedAt };
        const effect = "update_hashes" in reply ? "updated" : "inserted";
        if (effect === "inserted") Object.assign(stored, { publicKey, createdAt: updatedAt, originatorInstanceId: "home-a" });
        return Response.json({ op, effect, stored, ...reply }, { status });
      }
      return new Response(answer.body, { status });
    };
  `);
  return hook;
}

/** Names in the keys directory for one principal (read, never a stat before a later read). */
function keyFilesIn(keysDir: string, id: string = ID): string[] {
  let names: string[];
  try {
    names = readdirSync(keysDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const wanted = new Set([`${id}.key`, `${id}.pub`]);
  return names.filter((name) => wanted.has(name)).sort();
}

/** The audit fingerprint a reader derives from the published file, not from the message. */
function fingerprintOf(pubPath: string): string {
  return createHash("sha256").update(readFileSync(pubPath).toString("base64url")).digest("hex");
}

let hookPath: string;
let scratch: string;

const addOptions = (keysDir: string) => [
  "--ops-port", "34520",
  "--port", "34521",
  "--admin-pass", "local-pass-3452",
  "--admin-user", "admin",
  "--keys-dir", keysDir,
];

const addArgs = (keysDir: string, id: string = ID) => ["principal", "add", id, ...addOptions(keysDir)];

/** A prior pair on disk: a valid 32-byte seed and a distinct public key. */
function writeReusedPair(keysDir: string): { privateKey: Buffer; publicKey: Buffer } {
  mkdirSync(keysDir, { recursive: true });
  const privateKey = Buffer.alloc(32, 7);
  const publicKey = Buffer.alloc(32, 9);
  writeFileSync(join(keysDir, `${ID}.key`), privateKey, { mode: 0o600 });
  writeFileSync(join(keysDir, `${ID}.pub`), publicKey, { mode: 0o600 });
  return { privateKey, publicKey };
}

const UNCERTAIN_MARK = "could not confirm that the principal write";
const NOTICE_FIRST = "This run created";
const NOTICE_SECOND = "Before removing these files, stop competing key operations.";
/** CR, LF, NEL, LS, PS, VT, FF and ESC between A and B. */
const LINE_BREAK_RUN = "A\r\n\u0085\u2028\u2029\u000b\u000c\u001bB";

const COMMAND_CASES: Array<{ name: string; answer: CommandAnswer; outcome: "inserted" | "updated" | "uncertain" }> = [
  { name: "inserted shape", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [] }) }, outcome: "inserted" },
  { name: "updated shape", answer: UPDATED, outcome: "updated" },
  { name: "skipped shape", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [ID] }) }, outcome: "uncertain" },
  { name: "missing skipped_hashes", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID] }) }, outcome: "uncertain" },
  { name: "missing inserted_hashes", answer: { status: 200, body: JSON.stringify({ skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "null skipped_hashes", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: null }) }, outcome: "uncertain" },
  { name: "non-array inserted_hashes", answer: { status: 200, body: JSON.stringify({ inserted_hashes: ID, skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "both arrays empty", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "both arrays populated", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [ID] }) }, outcome: "uncertain" },
  { name: "insert with a different skipped id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: ["other"] }) }, outcome: "uncertain" },
  { name: "write-back with a different skipped id", answer: { status: 200, body: JSON.stringify({ update_hashes: [ID], skipped_hashes: ["other"] }) }, outcome: "uncertain" },
  { name: "extra id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [ID, "dave"] }) }, outcome: "uncertain" },
  { name: "duplicate id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [ID, ID] }) }, outcome: "uncertain" },
  { name: "nested id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [[ID]] }) }, outcome: "uncertain" },
  { name: "numeric id instead of the string id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [0] }) }, outcome: "uncertain" },
  { name: "conversion object", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [{ toString: 0 }] }) }, outcome: "uncertain" },
  { name: "inserted wrong id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: ["dave"], skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "inserted extra id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID, "dave"], skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "inserted duplicate id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID, ID], skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "inserted nested id", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [[ID]], skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "inserted conversion object", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [{ toString: 0 }], skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "inserted array-like object", answer: { status: 200, body: JSON.stringify({ inserted_hashes: { "0": ID, length: 1 }, skipped_hashes: [] }) }, outcome: "uncertain" },
  { name: "skipped array-like object", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: { "0": ID, length: 1 } }) }, outcome: "uncertain" },
  { name: "inserted shape with a null error", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [], error: null }) }, outcome: "uncertain" },
  { name: "inserted shape with a false error", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [], error: false }) }, outcome: "uncertain" },
  { name: "malformed inserted field beside a valid skip", answer: { status: 200, body: JSON.stringify({ inserted_hashes: ID, skipped_hashes: [ID] }) }, outcome: "uncertain" },
  { name: "inserted with an error", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [], error: { code: "x" } }) }, outcome: "uncertain" },
  { name: "skipped with an error", answer: { status: 200, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [ID], error: "boom" }) }, outcome: "uncertain" },
  { name: "empty object", answer: { status: 200, body: "{}" }, outcome: "uncertain" },
  { name: "array body", answer: { status: 200, body: JSON.stringify([ID]) }, outcome: "uncertain" },
  { name: "string body", answer: { status: 200, body: JSON.stringify("ok") }, outcome: "uncertain" },
  { name: "unreadable json", answer: { status: 200, body: "{" }, outcome: "uncertain" },
];

const slug = (name: string) => name.replace(/[^a-z0-9]+/gi, "-");

/** One terminal diagnostic: a leading `Error:` line, no stack, no success banner. */
function expectTerminalDiagnostic(result: { stdout: string; stderr: string }): void {
  expect(result.stderr.startsWith("Error: ")).toBe(true);
  expect(result.stderr.match(/^Error: /gm) ?? []).toHaveLength(1);
  expect(result.stderr).not.toMatch(/\n\s+at /);
  expect(result.stdout).not.toContain("✅ Principal");
}

/**
 * Path spellings the notice must produce, written out literally so the test
 * names the displayed text rather than mirroring the production formatter.
 */
const PATH_CASES: Array<{ name: string; display: string }> = [
  { name: "plain", display: "plain" },
  { name: "line\nbreak", display: "line\\u{0a}break" },
  { name: "back\\slash", display: "back\\\\slash" },
  { name: "back`tick", display: "back\\`tick" },
  { name: "next\u0085line", display: "next\\u{85}line" },
  { name: "para\u2028sep", display: "para\\u{2028}sep" },
  { name: "para\u2029sep", display: "para\\u{2029}sep" },
  { name: "cr\rhere", display: "cr\\u{0d}here" },
  { name: "vt\u000bhere", display: "vt\\u{0b}here" },
  { name: "ff\u000chere", display: "ff\\u{0c}here" },
  { name: "esc\u001bhere", display: "esc\\u{1b}here" },
  // A newline and the two characters backslash-n must not display the same.
  { name: "pair\nline", display: "pair\\u{0a}line" },
  { name: "pair\\nline", display: "pair\\\\nline" },
];

/** No raw control or line-separator code point reached the text (the notice's own line break excepted). */
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;

describe("principal add: command classification, refusals and reporting (#3452)", () => {
  beforeAll(async () => {
    ensureCliBuild();
    scratch = mkdtempSync(join(tmpdir(), "flair-3452-addkeys-"));
    hookPath = writeCommandHook();
  }, 120_000);
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  for (const { name, answer: response, outcome } of COMMAND_CASES) {
    test(`command answer: ${name} is ${outcome}`, async () => {
      answer = response;
      const keysDir = join(scratch, `class-${slug(name)}`);
      const result = await runCli(addArgs(keysDir), { HOME: scratch });
      if (outcome === "uncertain") {
        expect(result.code, result.stderr).toBe(1);
        expectTerminalDiagnostic(result);
        expect(result.stderr).toContain("flair principal recheck");
        expect(result.stderr).toContain(UNCERTAIN_MARK);
        expect(result.stderr).toContain(NOTICE_FIRST);
        expect(result.stderr).toContain("The registration outcome is uncertain");
        expect(result.stderr).not.toContain("did not register");
        expect(result.stderr).not.toContain("Re-run");
        expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
        expect(operations).toEqual(SENT);
        return;
      }
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain("✅ Principal");
      expect(result.stderr).not.toContain(UNCERTAIN_MARK);
      expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
      const pub = readFileSync(join(keysDir, `${ID}.pub`)).toString("base64url");
      expect(creation.publicKey, "addPrincipal did not carry the derived key").toBe(pub);
      expect(operations).toEqual(SENT);
      expect(result.stdout).toContain(outcome === "inserted" ? "Principal 'carol' created" : "Principal 'carol' updated");
      if (outcome === "updated") expect(result.stdout).toContain("Stored key: unchanged by this write-back");
    }, 25_000);
  }

  const ROUTES: Array<{ name: string; answer: CommandAnswer }> = [
    { name: "rejected fetch", answer: { status: 200, body: "", destroy: true } },
    { name: "redirect", answer: { status: 302, body: "" } },
    { name: "non-2xx", answer: { status: 500, body: '{"error":"internal_error"}' } },
    { name: "unreadable json", answer: { status: 200, body: "{" } },
    { name: "503 with a valid inserted shape", answer: { status: 503, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [] }) } },
    { name: "503 with a skipped acknowledgement", answer: { status: 503, body: JSON.stringify({ inserted_hashes: [], skipped_hashes: [ID] }) } },
    { name: "deeply nested json", answer: { status: 200, body: `${["[".repeat(12_000), "]".repeat(12_000)].join("")}` } },
    { name: "unexpectedly long body", answer: { status: 500, body: `${LINE_BREAK_RUN}${"x".repeat(1024 * 1024)}` } },
  ];

  for (const { name, answer: response } of ROUTES) {
    for (const reused of [false, true]) {
      test(`addPrincipal ${name} (${reused ? "reused" : "fresh"} key) stops after one command and keeps the files`, async () => {
        answer = response;
        const keysDir = join(scratch, `route-${slug(name)}-${reused ? "reused" : "fresh"}`);
        const prior = reused ? writeReusedPair(keysDir) : null;
        const result = await runCli(addArgs(keysDir), { HOME: scratch });
        expect(result.code, result.stderr).toBe(1);
        expectTerminalDiagnostic(result);
        expect(result.stderr).toContain(UNCERTAIN_MARK);
        if (answer.destroy) {
          expect(result.stderr).toMatch(/transport error \([A-Za-z0-9_]+\)/);
        } else if (answer.status < 200 || answer.status >= 300) {
          expect(result.stderr).toContain(`HTTP ${answer.status}`);
        } else {
          expect(result.stderr).toContain("flair principal recheck");
        }
        expect(result.stderr.length, "unexpectedly long command diagnostic").toBeLessThan(4096);
        if (reused) expect(result.stderr).not.toContain(NOTICE_FIRST);
        else {
          expect(result.stderr).toContain(`This run created \`${join(keysDir, "carol.key")}\` and \`${join(keysDir, "carol.pub")}\`.`);
          expect(result.stderr).toContain(`(fingerprint \`${fingerprintOf(join(keysDir, "carol.pub"))}\`)`);
          expect(result.stderr).toContain(NOTICE_SECOND);
        }
        expect(result.stderr).not.toContain("Re-run");
        expect(result.stderr).not.toContain("did not register");
        expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
        if (prior) {
          expect(readFileSync(join(keysDir, `${ID}.key`)).toString("base64")).toBe(prior.privateKey.toString("base64"));
          expect(readFileSync(join(keysDir, `${ID}.pub`)).toString("base64")).toBe(prior.publicKey.toString("base64"));
        }
        expect(operations).toEqual(SENT);
      }, 25_000);
    }
  }

  function refusal(status: number, error: string, message: unknown): CommandAnswer {
    return { status, body: JSON.stringify({ error, message }) };
  }

  const REFUSALS: Array<{ mode: string; response: CommandAnswer; text: string }> = [
    { mode: "differing-home", response: REFUSED, text: "HTTP 409 originator_instance_immutable" },
    { mode: "unreadable-basis", response: refusal(503, "agent_lookup_failed", ""), text: "HTTP 503 agent_lookup_failed" },
    { mode: "home-immutable", response: refusal(409, "originator_instance_immutable", "other home"), text: "HTTP 409 originator_instance_immutable" },
    { mode: "dormant", response: refusal(403, "surface_principal_dormant", "dormant"), text: "HTTP 403 surface_principal_dormant" },
    { mode: "policy-invalid", response: refusal(403, "principal_policy_invalid", "invalid"), text: "HTTP 403 principal_policy_invalid" },
    { mode: "no-row", response: refusal(409, "stored_row_changed", "deleted"), text: "HTTP 409 stored_row_changed" },
    { mode: "other", response: refusal(500, "internal_error", "failed"), text: "HTTP 500, unrecognized code" },
    { mode: "other-malformed", response: refusal(500, "internal_error", { toString: 0 }), text: "HTTP 500, unrecognized code" },
    { mode: "dormant-object-message", response: refusal(403, "surface_principal_dormant", { toString: 0 }), text: "HTTP 403 surface_principal_dormant" },
    { mode: "malformed-message", response: refusal(409, "originator_instance_immutable", { toString: 0 }), text: "HTTP 409 originator_instance_immutable" },
    { mode: "array-message", response: refusal(500, "internal_error", ["array message"]), text: "HTTP 500, unrecognized code" },
    { mode: "other-oversized", response: refusal(500, "internal_error", LINE_BREAK_RUN + "y".repeat(1024 * 1024)), text: "HTTP 500, unrecognized code" },
    { mode: "transport", response: { status: 200, body: "", destroy: true }, text: "transport error (ECONNRESET)" },
    { mode: "redirect", response: { status: 307, body: "" }, text: "HTTP 307 redirect" },
  ];

  for (const { mode, response, text } of REFUSALS) {
    for (const reused of [false, true]) {
      test(`${mode} (${reused ? "reused" : "fresh"} key) reports the command outcome and keeps the pair`, async () => {
        answer = response;
        const keysDir = join(scratch, `refusal-${slug(mode)}-${reused ? "reused" : "fresh"}`);
        const prior = reused ? writeReusedPair(keysDir) : null;
        const result = await runCli(addArgs(keysDir), { HOME: scratch });
        expect(result.code, result.stderr).toBe(1);
        expectTerminalDiagnostic(result);
        expect(result.stderr).toContain(text);
        if (response.status === 409 || response.status === 403) {
          expect(result.stderr).toContain("no row was written");
          expect(result.stderr).not.toContain(UNCERTAIN_MARK);
        } else {
          expect(result.stderr).toContain(UNCERTAIN_MARK);
          expect(result.stderr).not.toContain("did not register");
        }
        expect(result.stderr.length, "unexpectedly long refusal diagnostic").toBeLessThan(4096);
        expect(result.stderr).not.toContain("Re-run");
        if (reused) {
          // addPrincipal carries the public key derived from the retained seed, not the
          // fixture's (deliberately different) public-file bytes.
          const expected = Buffer.from(
            nacl.sign.keyPair.fromSeed(new Uint8Array(prior!.privateKey)).publicKey,
          ).toString("base64url");
          expect(creation.publicKey).toBe(expected);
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
        expect(operations).toEqual(SENT);
      }, 25_000);
    }
  }

  const HUGE = "h".repeat(1024 * 1024);

  test("a 1 MiB home in a command refusal is omitted", async () => {
    answer = refusal(409, "originator_instance_immutable", HUGE);
    const keysDir = join(scratch, "huge-stored-home");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code, result.stderr).toBe(1);
    expectTerminalDiagnostic(result);
    expect(result.stderr).toContain("originator_instance_immutable");
    expect(result.stderr.length, "a server-controlled home was printed in full").toBeLessThan(4096);
    expect(result.stderr).not.toContain(HUGE.slice(0, 300));
    expect(result.stderr).toContain(`This run created \`${join(keysDir, `${ID}.key`)}\` and \`${join(keysDir, `${ID}.pub`)}\`.`);
    expect(result.stderr).toContain(`(fingerprint \`${fingerprintOf(join(keysDir, `${ID}.pub`))}\`)`);
    expect(result.stderr).toContain(NOTICE_SECOND);
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
    expect(operations).toEqual(SENT);
  }, 25_000);

  test("a 1 MiB resolved instance id stays out of the creation command", async () => {
    preflight.absent = true;
    preflight.instance = HUGE;
    const keysDir = join(scratch, "huge-resolved-id");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code, result.stderr).toBe(1);
    expect(operations).toEqual(SENT);
    expect(creation).not.toHaveProperty("originatorInstanceId");
    expectTerminalDiagnostic(result);
    expect(result.stderr).toContain("originator_instance_immutable");
    expect(result.stderr.length, "the resolved id was printed in full").toBeLessThan(4096);
    expect(result.stderr).toContain(`This run created \`${join(keysDir, `${ID}.key`)}\` and \`${join(keysDir, `${ID}.pub`)}\`.`);
    expect(result.stderr).toContain(`(fingerprint \`${fingerprintOf(join(keysDir, `${ID}.pub`))}\`)`);
    expect(result.stderr).toContain(NOTICE_SECOND);
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
  }, 25_000);

  test("an oversized preflight home is bounded and publishes nothing", async () => {
    preflight.home = HUGE;
    const keysDir = join(scratch, "huge-preflight-home");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code, result.stderr).toBe(1);
    expectTerminalDiagnostic(result);
    expect(result.stderr).toContain("originator_instance_immutable");
    expect(result.stderr.length).toBeLessThan(4096);
    expect(keyFilesIn(keysDir)).toEqual([]);
    expect(operations).toEqual(PREFLIGHT);
    expect(creation).toBeUndefined();
  }, 25_000);

  test("a preflight read error stops before publication", async () => {
    preflight.unreadable = true;
    const keysDir = join(scratch, "control-preflight-error");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code, result.stderr).toBe(1);
    expectTerminalDiagnostic(result);
    expect(result.stderr).toContain(`could not read agent '${ID}' before writing it (HTTP 500)`);
    expect(result.stderr.length).toBeLessThan(4096);
    expect(keyFilesIn(keysDir)).toEqual([]);
    expect(operations).toEqual(PREFLIGHT);
  }, 25_000);

  test("a malformed command reply with a newline does not split the refusal", async () => {
    answer = { status: 500, body: "oops\nnext-line" };
    const keysDir = join(scratch, "reread-newline");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code, result.stderr).toBe(1);
    expectTerminalDiagnostic(result);
    expect(result.stderr).not.toContain("oops\nnext-line");
    expect(result.stderr).not.toContain("next-line");
    expect(operations).toEqual(SENT);
    expect(result.stderr).toContain("HTTP 500");
    expect(result.stderr).toContain(NOTICE_FIRST);
    expect(result.stderr).toContain(NOTICE_SECOND);
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
  }, 25_000);

  test("an unexpectedly long command error body is omitted", async () => {
    answer = { status: 500, body: `${LINE_BREAK_RUN}${"x".repeat(1024 * 1024)}` };
    const keysDir = join(scratch, "bounded-insert-body");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code, result.stderr).toBe(1);
    expectTerminalDiagnostic(result);
    expect(result.stderr).toContain("HTTP 500");
    expect(result.stderr).not.toContain(LINE_BREAK_RUN);
    expect(operations).toEqual(SENT);
    expect(result.stderr).toContain(UNCERTAIN_MARK);
    expect(result.stderr.length).toBeLessThan(4096);
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
  }, 25_000);

  test("an unexpectedly long refusal message is omitted", async () => {
    answer = refusal(500, "internal_error", LINE_BREAK_RUN + "y".repeat(1024 * 1024));
    const keysDir = join(scratch, "bounded-patch-message");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code, result.stderr).toBe(1);
    expectTerminalDiagnostic(result);
    expect(result.stderr).toContain("HTTP 500");
    expect(result.stderr).not.toContain(LINE_BREAK_RUN);
    expect(operations).toEqual(SENT);
    expect(result.stderr).toContain(UNCERTAIN_MARK);
    expect(result.stderr.length).toBeLessThan(4096);
    expect(result.stderr).toContain(NOTICE_FIRST);
    expect(result.stderr).toContain(NOTICE_SECOND);
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
  }, 25_000);

  test("a generic 500 whose message is an object prints no coercion", async () => {
    answer = refusal(500, "internal_error", { toString: 0 });
    const keysDir = join(scratch, "message-object-generic");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("HTTP 500, unrecognized code");
    expect(result.stderr).not.toContain("TypeError");
    expect(result.stderr).not.toContain("toString");
  }, 25_000);

  test("an immutable 409 with an empty message falls back to the named error", async () => {
    answer = refusal(409, "originator_instance_immutable", "");
    const keysDir = join(scratch, "message-empty-immutable");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("HTTP 409 originator_instance_immutable");
    expect(result.stderr).toContain(NOTICE_FIRST);
  }, 25_000);

  test("A policy 403 preserves its code and discards an object-valued message", async () => {
    answer = refusal(403, "surface_principal_dormant", { toString: 0 });
    const keysDir = join(scratch, "message-object-policy");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    // The object-valued message is discarded; the policy error code is preserved.
    expect(result.stderr).toContain("HTTP 403 surface_principal_dormant");
    expect(result.stderr).not.toContain("toString");
    expect(result.stderr).not.toContain("TypeError");
  }, 25_000);

  test("a disconnected command reports a non-empty cause label", async () => {
    answer = { status: 200, body: "", destroy: true };
    const keysDir = join(scratch, "message-transport-label");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    // The fixture establishes a label is present, not which code it carries.
    expect(result.stderr).toMatch(/transport error \([A-Za-z0-9_]+\)/);
    expect(result.stderr).not.toContain("transport error ()");
    expect(result.stderr).not.toContain("undefined");
    expect(result.stderr).toContain(UNCERTAIN_MARK);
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

  /** A preload that makes stderr queue in the stream buffer until the next turn of the event loop. */
  function writeCorkHook(): string {
    const hookPath = join(scratch, "stderr-cork-hook.mjs");
    const source =
      'const emit = console.error.bind(console);\n' +
      'console.error = (...args) => { process.stderr.cork(); emit(...args); setImmediate(() => process.stderr.uncork()); };\n';
    writeFileSync(hookPath, source);
    return hookPath;
  }

  test("a queued creation-uncertainty diagnostic is complete before the exit", async () => {
    answer = { status: 200, body: "{}" };
    const hook = writeCorkHook();
    const result = await runCli(addArgs(join(scratch, "cork-insert")), { HOME: scratch }, ["--import", hook]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr.trimEnd().endsWith("Remove only that verified pair. If unsure, keep both."), result.stderr).toBe(true);
  }, 25_000);

  test("a queued command-refusal diagnostic is complete before the exit", async () => {
    const hook = writeCorkHook();
    const result = await runCli(addArgs(join(scratch, "cork-patch")), { HOME: scratch }, ["--import", hook]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr.trimEnd().endsWith("Remove only that verified pair. If unsure, keep both."), result.stderr).toBe(true);
  }, 25_000);

  test("a queued private-only publication diagnostic is complete before the exit", async () => {
    const hook = writeCorkHook();
    const pubHook = writePubHook("fail");
    const result = await runCli(
      addArgs(join(scratch, "cork-publish")),
      { HOME: scratch, FLAIR_3452_PUB_HOOK: "fail" },
      ["--import", hook, "--import", pubHook],
    );
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr.trimEnd().endsWith("no creation request was sent, and this command did not remove it."), result.stderr).toBe(true);
  }, 25_000);

  test("an oversized failed Instance read does not displace the creation-uncertainty ending", async () => {
    preflight.sqlFailure = `${LINE_BREAK_RUN}${"z".repeat(1024 * 1024)}`;
    answer = { status: 200, body: "{}" };
    const hook = writeCorkHook();
    const result = await runCli(addArgs(join(scratch, "cork-sql-insert")), { HOME: scratch }, ["--import", hook]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/^Agent home: .+: HTTP 500\)$/m);
    expect(result.stderr).not.toContain("zzzzzzzzzz");
    expect(result.stderr.trimEnd().endsWith("Remove only that verified pair. If unsure, keep both."), result.stderr).toBe(true);
  }, 25_000);

  test("an oversized failed Instance read does not displace the command-refusal ending", async () => {
    preflight.sqlFailure = `${LINE_BREAK_RUN}${"z".repeat(1024 * 1024)}`;
    const hook = writeCorkHook();
    const result = await runCli(addArgs(join(scratch, "cork-sql-patch")), { HOME: scratch }, ["--import", hook]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/^Agent home: .+: HTTP 500\)$/m);
    expect(result.stderr).not.toContain("zzzzzzzzzz");
    expect(result.stderr.trimEnd().endsWith("Remove only that verified pair. If unsure, keep both."), result.stderr).toBe(true);
  }, 25_000);

  test("an occupied public path publishes no private key file", async () => {
    const keysDir = join(scratch, "pub-occupied");
    mkdirSync(keysDir, { recursive: true });
    const occupant = Buffer.from("the existing public key");
    writeFileSync(join(keysDir, `${ID}.pub`), occupant, { mode: 0o600 });
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`public key file ${join(keysDir, `${ID}.pub`)} already exists; refusing to replace it`);
    expect(result.stderr).not.toContain(NOTICE_FIRST);
    expect(existsSync(join(keysDir, `${ID}.key`)), "a private key file was published over an occupied public path").toBe(false);
    expect(readFileSync(join(keysDir, `${ID}.pub`)).toString("base64")).toBe(occupant.toString("base64"));
    expect(operations).toEqual(PREPARED);
  }, 25_000);

  test("a symlink at the public path publishes no private key file", async () => {
    const keysDir = join(scratch, "pub-symlink");
    mkdirSync(keysDir, { recursive: true });
    const target = join(scratch, "pub-symlink-target");
    writeFileSync(target, Buffer.alloc(32, 3), { mode: 0o600 });
    symlinkSync(target, join(keysDir, `${ID}.pub`));
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists; refusing to replace it");
    expect(existsSync(join(keysDir, `${ID}.key`)), "a private key file was published over a symlinked public path").toBe(false);
    expect(readFileSync(target).toString("base64")).toBe(Buffer.alloc(32, 3).toString("base64"));
    expect(operations).toEqual(PREPARED);
  }, 25_000);

  test("A competing public file survives and the command reports private-file creation", async () => {
    const keysDir = join(scratch, "pub-competing");
    const hook = writePubHook("occupy");
    const occupant = "a public key written by a competing run";
    const result = await runCli(addArgs(keysDir), { HOME: scratch, FLAIR_3452_PUB_HOOK: "occupy", FLAIR_3452_OCCUPANT: occupant }, ["--import", hook]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`This run created the private key file \`${join(keysDir, `${ID}.key`)}\``);
    expect(result.stderr).toContain("no creation request was sent, and this command did not remove it.");
    expect(result.stderr).not.toContain(`and \`${join(keysDir, `${ID}.pub`)}\``);
    expect(result.stderr).not.toContain("fingerprint");
    expect(readFileSync(join(keysDir, `${ID}.pub`), "utf8")).toBe(occupant);
    expect(readFileSync(join(keysDir, `${ID}.key`)).length).toBe(32);
    expect(operations).toEqual(PREPARED);
  }, 25_000);

  test("a publication failure after private creation keeps the seed and stops before creation", async () => {
    const keysDir = join(scratch, "pub-write-failure");
    const hook = writePubHook("fail");
    const result = await runCli(addArgs(keysDir), { HOME: scratch, FLAIR_3452_PUB_HOOK: "fail" }, ["--import", hook]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("simulated public-key publication failure");
    expect(result.stderr).toContain(`This run created the private key file \`${join(keysDir, `${ID}.key`)}\``);
    expect(result.stderr).toContain("no creation request was sent, and this command did not remove it.");
    expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`]);
    expect(operations).toEqual(PREPARED);
  }, 25_000);

  test("a fresh refusal names both paths, the derived fingerprint and the conditional guidance", async () => {
    const keysDir = join(scratch, "report-fresh");
    const privPath = join(keysDir, `${ID}.key`);
    const pubPath = join(keysDir, `${ID}.pub`);
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    const fingerprint = fingerprintOf(pubPath);
    expect(result.stderr).toContain(`This run created \`${privPath}\` and \`${pubPath}\`.`);
    expect(result.stderr).toContain(`This run did not register the public key (fingerprint \`${fingerprint}\`).`);
    expect(result.stderr).toContain("Another command may have registered it. A later run can reuse it.");
    expect(result.stderr).toContain(
      "Verify that both files still match this fingerprint and that no instance uses the key or has a registration pending.",
    );
    expect(result.stderr).toContain("Remove only that verified pair. If unsure, keep both.");
    // The retained pair still matches: the public key derives from the seed on disk.
    const derived = Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(readFileSync(privPath))).publicKey);
    expect(readFileSync(pubPath).toString("base64")).toBe(derived.toString("base64"));
    expect(result.stderr.split("\n").some((line) => line.trimStart().startsWith("rm "))).toBe(false);
  }, 25_000);

  test("the notice escapes the tested path characters", async () => {
    for (const { name, display } of PATH_CASES) {
      const keysDir = join(scratch, `escape-${name}`);
      const result = await runCli(addArgs(keysDir), { HOME: scratch });
      expect(result.code, result.stderr).toBe(1);
      const privDisplay = `${scratch}/escape-${display}/${ID}.key`;
      const pubDisplay = `${scratch}/escape-${display}/${ID}.pub`;
      expect(result.stderr).toContain(`This run created \`${privDisplay}\` and \`${pubDisplay}\`.`);
      expect(result.stderr).toContain(NOTICE_SECOND);
      expect(result.stderr).not.toMatch(RAW_CONTROL);
      expect(result.stderr.split("\n").length, "a path value added a line break").toBe(3);
    }
  }, 180_000);

  test("A reused seed and the replacement public file survive without ownership or removal claims.", async () => {
    const keysDir = join(scratch, "report-reused");
    const prior = writeReusedPair(keysDir);
    const replacedPub = Buffer.alloc(32, 11);
    writeFileSync(join(keysDir, `${ID}.pub`), replacedPub, { mode: 0o600 });
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("HTTP 409 originator_instance_immutable");
    expect(result.stderr).not.toContain(NOTICE_FIRST);
    expect(result.stderr).not.toContain(NOTICE_SECOND);
    expect(readFileSync(join(keysDir, `${ID}.key`)).toString("base64")).toBe(prior.privateKey.toString("base64"));
    expect(readFileSync(join(keysDir, `${ID}.pub`)).toString("base64")).toBe(replacedPub.toString("base64"));
  }, 25_000);

  test("Confirmed insert and write-back exit 0 without refusal advice.", async () => {
    answer = { status: 200, body: JSON.stringify({ inserted_hashes: [ID], skipped_hashes: [] }) };
    const inserted = await runCli(addArgs(join(scratch, "control-inserted")), { HOME: scratch });
    expect(inserted.code, inserted.stderr).toBe(0);
    expect(inserted.stderr).not.toContain(NOTICE_FIRST);
    expect(inserted.stderr).not.toContain(UNCERTAIN_MARK);

    answer = UPDATED;
    const updated = await runCli(addArgs(join(scratch, "control-updated")), { HOME: scratch });
    expect(updated.code, updated.stderr).toBe(0);
    expect(updated.stderr).not.toContain(NOTICE_FIRST);
    expect(operations).toEqual(SENT);
    expect(updated.stdout).toContain("Principal 'carol' updated");
  }, 25_000);

  test("a preflight refusal creates no key file", async () => {
    preflight.unreadable = true;
    const keysDir = join(scratch, "control-preflight");
    const result = await runCli(addArgs(keysDir), { HOME: scratch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`could not read agent '${ID}'`);
    expect(keyFilesIn(keysDir)).toEqual([]);
    expect(operations).toEqual(PREFLIGHT);
    expect(creation).toBeUndefined();
  }, 25_000);

  for (const side of ["inserted_hashes", "skipped_hashes"] as const) {
    test(`an id '0' is not matched by a numeric 0 in ${side}`, async () => {
      preflight.id = "0";
      answer = {
        status: 200,
        body: JSON.stringify({ inserted_hashes: ["0"], skipped_hashes: [], [side]: [0] }),
      };
      const keysDir = join(scratch, `numeric-string-id-${side}`);
      const result = await runCli(addArgs(keysDir, "0"), { HOME: scratch });
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain("a malformed success answer");
      expect(result.stderr).toContain(UNCERTAIN_MARK);
      expect(operations).toEqual(SENT);
      expect(keyFilesIn(keysDir, "0")).toEqual(["0.key", "0.pub"]);
    }, 25_000);
  }

  for (const id of ["-carol", "--carol"]) {
    test(`an accepted leading-hyphen id ${id} reaches the refusal without retry advice`, async () => {
      preflight.id = id;
      const keysDir = join(scratch, `hyphen-${slug(id)}`);
      const result = await runCli(["principal", "add", ...addOptions(keysDir), "--", id], { HOME: scratch });
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain("HTTP 409 originator_instance_immutable");
      expect(result.stderr).not.toContain("Re-run");
      expect(creation.id).toBe(id);
      expect(operations).toEqual(SENT);
      expect(keyFilesIn(keysDir, id)).toEqual([`${id}.key`, `${id}.pub`]);
    }, 25_000);
  }

  test("`--help` displays usage", async () => {
    const help = await runCli(["principal", "add", "--help"], { HOME: scratch });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage:");
    expect(help.stdout).not.toContain("Re-run");
  }, 25_000);
});
