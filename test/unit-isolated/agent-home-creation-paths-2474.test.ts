/**
 * agent-home-creation-paths-2474.test.ts — flair#2474.
 *
 * Agent add and import delegate the home stamp.
 *
 * Isolated because it drives the process-global commander `program`.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { chmodSync, existsSync, fstatSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { b64url, program, resolveEffectiveOpsUrl, resolveHttpPort, resolveOpsPort } from "../../src/cli.js";
import { bindCli as bindImportCli } from "../../src/commands/import.js";
import { agentKeyPath } from "../../src/lib/key-dir.js";
import { setAgentKeyFileTestHooks } from "../../src/lib/agent-key-file.js";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.js";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { provableLoopbackIo, simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import nacl from "tweetnacl";

/** A seed whose public key's standard base64 contains `+` or `/`. */
function seedWithUrlAlphabet(): Buffer {
  for (let i = 0; i < 1000; i++) {
    const seed = Buffer.alloc(32);
    seed[0] = i & 0xff;
    seed[1] = (i >> 8) & 0xff;
    if (Buffer.from(nacl.sign.keyPair.fromSeed(seed).publicKey).toString("base64").match(/[+/]/)) return seed;
  }
  throw new Error("no seed found");
}

let mutationUrl: string;
const opsUrl = "http://127.0.0.1:29925";
let tmpHome: string;
let keysDir: string;
let agentInserts: any[];
let calls: string[];
let mode: "bootstrap" | "ordinary";
let failure: string | undefined;
let storedKind: string | null | undefined;
let storedPublicKey: string | undefined;
let lookup: "ok" | "status503" | "mismatch" | "absent" | "no kind";
let afterDuplicateRefusal: (() => void) | undefined;
let restoreGuards: () => void;
let restoreFetch: () => void;

beforeEach(() => {
  restoreGuards = simulateProvableInstances();
  mutationUrl = "http://127.0.0.1:29926";
  tmpHome = mkdtempSync(join(tmpdir(), "flair-2474-paths-"));
  keysDir = join(tmpHome, "keys");
  agentInserts = [];
  calls = [];
  failure = undefined;
  storedKind = undefined;
  storedPublicKey = undefined;
  lookup = "ok";
  afterDuplicateRefusal = undefined;
  mode = "bootstrap";
  const send = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const url = String(input);
    calls.push(`${init?.method} ${url} ${body.op ?? body.operation ?? ""}`);
    if (url === opsUrl + "/" && body.operation === "search_by_value") return Response.json([]);
    if (body.operation === "get_configuration") {
      return Response.json({ http: { port: 29926 }, operationsApi: { network: { port: 29925 } } });
    }
    if (body.operation === "search_by_id" && storedKind !== undefined && new Headers(init?.headers).has("authorization")) {
      if (lookup === "status503") return new Response("busy", { status: 503 });
      if (lookup === "mismatch") return Response.json([{ id: "some-other-agent", kind: storedKind }]);
      if (lookup === "absent") return Response.json([]);
      if (lookup === "no kind") return Response.json([{ id: body.ids[0], publicKey: storedPublicKey }]);
      return Response.json([{ id: body.ids[0], kind: storedKind, publicKey: storedPublicKey }]);
    }
    if (init?.method === "PUT" && (url === mutationUrl + "/Soul/s" || url === mutationUrl + "/Memory/m")) return Response.json({});
    if (url !== mutationUrl + "/AgentAdminMutation" || init?.method !== "POST") return Response.json({}, { status: 400 });
    if (body.op === "recheck") return Response.json({ op: body.op, stored: { id: body.id }, fence_cleared: false });
    if (body.op === "prepare" && body.for === "agentAdd") {
      if (failure === "prepare lost") throw new Error("connection lost");
      if (failure === "old") return new Response("missing", { status: 404 });
      return Response.json({ ...body, protocol: 1, mode, version: null });
    }
    if (body.op !== "insertAgent" || body.mode !== mode) return Response.json({}, { status: 400 });
    agentInserts.push(body);
    if (failure === "lost") {
      storedKind = "agent";
      storedPublicKey = body.publicKey;
      throw new Error("connection lost");
    }
    if (failure === "malformed") return Response.json({ op: "insertAgent", effect: "inserted" });
    if (failure) {
      const refusal = Response.json({ error: failure }, { status: 409 });
      afterDuplicateRefusal?.();
      return refusal;
    }
    const now = new Date().toISOString();
    return Response.json({
      op: "insertAgent", effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [],
      stored: {
        id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent",
        status: "active", admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey,
        createdAt: now, updatedAt: now, originatorInstanceId: null,
      },
    });
  }) as typeof fetch);
  restoreFetch = () => send.mockRestore();
});

afterEach(() => {
  setInstancePairOsReadsForTests(null);
  restoreFetch();
  restoreGuards();
  rmSync(tmpHome, { recursive: true, force: true });
});

let output: string[];
let lastErrors: string[] = [];

async function withOpsTargetEnv<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  const before = process.env.FLAIR_OPS_TARGET;
  if (value === undefined) delete process.env.FLAIR_OPS_TARGET;
  else process.env.FLAIR_OPS_TARGET = value;
  try {
    return await body();
  } finally {
    if (before === undefined) delete process.env.FLAIR_OPS_TARGET;
    else process.env.FLAIR_OPS_TARGET = before;
  }
}

async function run(args: string[]): Promise<number> {
  output = [];
  const logSpy = spyOn(console, "log").mockImplementation((...args) => { output.push(args.join(" ")); });
  lastErrors = [];
  const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lastErrors.push(args.map(String).join(" "));
  });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`);
  }) as typeof process.exit;
  const saved = process.exitCode;
  process.exitCode = 0;
  let code = 0;
  try {
    await program.parseAsync([...args], { from: "user" });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const match = message.match(/^process\.exit\((\d+)\)$/);
    if (!match) throw err;
    code = Number(match[1]);
  } finally {
    code ||= Number(process.exitCode);
    process.exitCode = saved;
    process.exit = origExit;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  return code;
}

describe("flair#2474 — home assignment on creation", () => {
  test("flair agent add delegates the home stamp", async () => {
    const code = await run([
      "agent", "add", "path-agent",
      "--target", mutationUrl,
      "--ops-target", opsUrl,
      "--admin-pass", "throwaway-admin-pass-not-a-secret",
      "--keys-dir", keysDir,
    ]);
    expect(lastErrors.join("\n")).not.toContain("Error");
    expect(code).toBe(0);
    expect(agentInserts).toHaveLength(1);
    expect(agentInserts[0].id).toBe("path-agent");
    expect(agentInserts[0].mode).toBe("bootstrap");
    expect(agentInserts[0]).not.toHaveProperty("originatorInstanceId");
  });

  for (const [url, message, ops] of [
    ["https://remote.invalid:9926/space", "without a path prefix"],
    ["http://[::1]:29926", "local recovery requires 127.0.0.1"],
    ["http://127.0.0.2:29926", "local recovery requires 127.0.0.1", opsUrl],
    ["http://127.0.0.1:29926", "local recovery requires 127.0.0.1", "http://[::1]:29925"],
  ]) {
    test(`import refuses ${url} before sending a request`, async () => {
      restoreGuards();
      restoreGuards = simulateProvableInstances("::1");
      const path = join(tmpHome, "agent-export.json");
      writeFileSync(path, JSON.stringify({ type: "agent-export", agent: { id: "imported-agent" } }));
      const code = await run(["import", path, "--url", url, ...(ops ? ["--ops-target", ops] : []), "--admin-pass", "fixture-pass", "--keys-dir", keysDir]);
      expect(code).toBe(1);
      expect(calls).toEqual([]);
      expect(existsSync(join(keysDir, "imported-agent.key"))).toBe(false);
      expect(lastErrors.join("\n")).toContain(message);
    });
  }

  /** The whole diagnostic: it names the inputs and the form, never the refused value. */
  const INVALID_TARGET =
    "Error: invalid import URL. Give --url, and --ops-target or FLAIR_OPS_TARGET when set, as http://host:port or https://host:port, with no user name or password.";
  const goodUrl = "https://hub.invalid:9926";
  for (const [name, flags, env] of [
    ...["", "http://[", "ftp://hub.invalid:9926", "http:/hub.invalid:9926", "http://http:9926", "http://user:pass@127.0.0.1:29926", "http://:pass@127.0.0.1:29926"]
      .map((url) => [`--url "${url}"`, ["--url", url], undefined] as const),
    ...["", "https:/hub.invalid:9925", "http://http:9925", "http://user@hub.invalid:9925", "http://:pass@hub.invalid:9925", "ftp://hub.invalid:9925"]
      .map((ops) => [`--ops-target "${ops}"`, ["--url", goodUrl, "--ops-target", ops], undefined] as const),
    ...["https:/hub.invalid:9925", "http://http:9925", "http://user@hub.invalid:9925", "http://:pass@hub.invalid:9925", "ftp://hub.invalid:9925"]
      .map((ops) => [`FLAIR_OPS_TARGET "${ops}"`, ["--url", goodUrl], ops] as const),
    ['--ops-target "" with a usable FLAIR_OPS_TARGET', ["--url", goodUrl, "--ops-target", ""], "https://hub.invalid:9925"] as const,
  ]) {
    test(`the import action refuses ${name} with one target diagnostic before validating --ops-port`, async () => {
      const path = join(tmpHome, "agent-export.json");
      writeFileSync(path, JSON.stringify({ type: "agent-export", agent: { id: "imported-agent" } }));
      // The invalid --ops-port has its own refusal, so its absence shows which check ran first.
      const code = await withOpsTargetEnv(env, () => run(["import", path, ...flags, "--ops-port", "not-a-port", "--admin-pass", "fixture-pass", "--keys-dir", keysDir]));
      expect(code).toBe(1);
      expect(lastErrors).toEqual([INVALID_TARGET]);
      expect(output).toEqual([]);
      expect(calls).toEqual([]);
      expect(existsSync(join(keysDir, "imported-agent.key"))).toBe(false);
    });
  }

  for (const [name, flags, env, valid] of [
    ['an empty --ops-target', ["--ops-target", ""], undefined, false],
    ['a malformed --ops-target', ["--ops-target", "https:/hub.invalid:9925"], undefined, false],
    ['a malformed FLAIR_OPS_TARGET', [], "https:/hub.invalid:9925", false],
    ['a usable --ops-target', ["--ops-target", opsUrl], undefined, true],
  ] as const) {
    test(`the import action without --url ${valid ? "accepts" : "refuses"} ${name} ${valid ? "and uses" : "before it uses"} an endpoint resolver`, async () => {
      const resolved: string[] = [];
      const own = { b64url, privKeyPath: (id: string, dir: string) => agentKeyPath(dir, id) };
      bindImportCli({
        ...own,
        resolveHttpPort: () => { resolved.push("http port"); return 29926; },
        resolveOpsPort: () => { resolved.push("ops port"); return 29925; },
        resolveEffectiveOpsUrl: (opts) => { resolved.push("ops url"); return resolveEffectiveOpsUrl(opts); },
      });
      try {
        const path = join(tmpHome, "agent-export.json");
        writeFileSync(path, JSON.stringify({ type: "agent-export", agent: { id: "imported-agent" } }));
        const code = await withOpsTargetEnv(env, () => run(["import", path, ...flags, "--admin-pass", "fixture-pass", "--keys-dir", keysDir]));
        if (valid) {
          expect(lastErrors).toEqual([]);
          expect(code).toBe(0);
          expect(new Set(resolved)).toEqual(new Set(["http port", "ops port", "ops url"]));
          expect(agentInserts).toHaveLength(1);
        } else {
          expect(code).toBe(1);
          expect(lastErrors).toEqual([INVALID_TARGET]);
          expect(resolved).toEqual([]);
          expect(output).toEqual([]);
          expect(calls).toEqual([]);
          expect(existsSync(join(keysDir, "imported-agent.key"))).toBe(false);
        }
      } finally {
        bindImportCli({ ...own, resolveHttpPort, resolveOpsPort, resolveEffectiveOpsUrl });
      }
    });
  }

  for (const [name, flags, env] of [
    ["an empty FLAIR_OPS_TARGET counts as unset", ["--ops-port", "29925"], ""],
    ["--ops-target is used instead of an unusable FLAIR_OPS_TARGET", ["--ops-target", opsUrl], "ftp://hub.invalid:9925"],
  ] as const) {
    test(`import: ${name}`, async () => {
      const path = join(tmpHome, "agent-export.json");
      writeFileSync(path, JSON.stringify({ type: "agent-export", agent: { id: "imported-agent" } }));
      const code = await withOpsTargetEnv(env, () => run(["import", path, "--url", mutationUrl, ...flags, "--admin-pass", "fixture-pass", "--keys-dir", keysDir]));
      expect(lastErrors.join("\n")).not.toContain("invalid import URL");
      expect(code).toBe(0);
      expect(agentInserts).toHaveLength(1);
    });
  }

  for (const stage of ["prepare", "insertAgent"]) {
    test(`import replays local recovery after a lost ${stage} answer`, async () => {
      failure = stage === "prepare" ? "prepare lost" : "lost";
      const path = join(tmpHome, "agent-export.json");
      writeFileSync(path, JSON.stringify({ type: "agent-export", agent: { id: "imported-agent" } }));
      expect(await run(["import", path, "--url", mutationUrl, "--ops-target", opsUrl,
        "--admin-pass", "fixture-pass", "--keys-dir", keysDir])).toBe(1);
      expect(calls.at(-1)).toBe(`POST ${mutationUrl}/AgentAdminMutation ${stage}`);
      const hint = lastErrors.join("\n").match(/env -u FLAIR_URL flair (principal recheck [^\n]+)/)?.[1];
      expect(hint).toContain("-- imported-agent");
      setInstancePairOsReadsForTests({
        listeners: () => ({ kind: "listeners", pids: [4242] }),
        birth: () => ({ kind: "birth", id: "pid-4242" }),
        commandLine: () => "/usr/bin/node node_modules/harper/dist/bin/harper.js",
      });
      calls = [];
      const passFile = join(tmpHome, "admin-pass");
      writeFileSync(passFile, "fixture-pass\n", { mode: 0o600 });
      expect(await run(hint!.replace("'<path>'", passFile).split(" "))).toBe(0);
      expect(calls).toEqual([`POST ${opsUrl}/ get_configuration`, `POST ${mutationUrl}/AgentAdminMutation recheck`]);
    });
  }

  for (const [kind, refusal] of [["surface", "surface_principal_dormant"], ["service", "principal_policy_invalid"], ["agent", null]] as const) {
    test(`import refuses a duplicate stored ${kind} row with a different key`, async () => {
      failure = "agent_already_exists";
      mode = "ordinary";
      storedKind = kind;
      storedPublicKey = Buffer.alloc(32, 8).toString("base64url");
      const path = join(tmpHome, "agent-export.json");
      writeFileSync(path, JSON.stringify({
        type: "agent-export", agent: { id: "duplicate" },
        souls: [{ id: "s", agentId: "duplicate", key: "name", value: "v", createdAt: new Date().toISOString() }],
        memories: [{ id: "m", agentId: "duplicate", content: "content", createdAt: new Date().toISOString() }],
      }));
      expect(await run(["import", path, "--url", mutationUrl, "--ops-target", opsUrl,
        "--admin-pass", "fixture-pass", "--keys-dir", keysDir])).toBe(1);
      const errors = lastErrors.join("\n");
      expect(errors).toContain("Creation was refused because the agent ID already exists (HTTP 409 agent_already_exists).");
      if (refusal) expect(errors).toContain(`A subsequent lookup returned ${refusal}.`);
      else expect(errors).not.toContain("A subsequent lookup returned");
      expect(errors).toContain("New private key retained at");
      expect(existsSync(join(keysDir, "duplicate.key"))).toBe(true);
      expect(calls).toEqual([`POST ${mutationUrl}/AgentAdminMutation prepare`, `POST ${mutationUrl}/AgentAdminMutation insertAgent`,
        `POST ${opsUrl}/ search_by_id`]);
    });
  }

  for (const [row, kind, answer, continues, kindRefusal] of [
    ["kind agent", "agent", "ok", true, null],
    ["kind human", "human", "ok", true, null],
    ["no kind", "agent", "no kind", true, null],
    ["kind surface", "surface", "ok", false, "surface_principal_dormant"],
    ["kind service", "service", "ok", false, "principal_policy_invalid"],
    ["kind null", null, "ok", false, "principal_policy_invalid"],
    ["no stored row", "agent", "absent", false, null],
    ["stored key in padded base64", "agent", "ok", true, null],
    ["stored key in base64 without padding", "agent", "ok", true, null],
    ["stored key in hex", "agent", "ok", true, null],
    ["a different key as base64url", "agent", "ok", false, null],
    ["a different key in padded base64", "agent", "ok", false, null],
    ["a different key in standard base64 without padding", "agent", "ok", false, null],
    ["a different key in hex", "agent", "ok", false, null],
    ["a stored value that is not a key", "agent", "ok", false, null],
    ["a different exported private key", "agent", "ok", true, null],
  ] as const) {
    test(`import re-run after a lost insert answer with the same key: ${row}`, async () => {
      failure = "lost";
      const path = join(tmpHome, "agent-export.json");
      const exported = {
        type: "agent-export", agent: { id: "duplicate" }, privateKey: seedWithUrlAlphabet().toString("base64"),
        souls: [{ id: "s", agentId: "duplicate", key: "name", value: "v", createdAt: new Date().toISOString() }],
        memories: [{ id: "m", agentId: "duplicate", content: "content", createdAt: new Date().toISOString() }],
      };
      writeFileSync(path, JSON.stringify(exported));
      const args = ["import", path, "--url", mutationUrl, "--ops-target", opsUrl,
        "--admin-pass", "fixture-pass", "--keys-dir", keysDir];
      expect(await run(args)).toBe(1);
      expect(agentInserts).toHaveLength(1);
      const key = readFileSync(join(keysDir, "duplicate.key"));
      const publicKey: string = agentInserts[0].publicKey;
      if (row === "stored key in padded base64") storedPublicKey = Buffer.from(publicKey, "base64url").toString("base64");
      if (row === "stored key in base64 without padding") storedPublicKey = Buffer.from(publicKey, "base64url").toString("base64").replace(/=+$/, "");
      if (row === "stored key in hex") storedPublicKey = Buffer.from(publicKey, "base64url").toString("hex");
      if (row === "a different key as base64url") storedPublicKey = Buffer.alloc(32, 8).toString("base64url");
      if (row === "a different key in padded base64") storedPublicKey = Buffer.alloc(32, 8).toString("base64");
      if (row === "a different key in standard base64 without padding") storedPublicKey = Buffer.alloc(32, 8).toString("base64").replace(/=+$/, "");
      if (row === "a different key in hex") storedPublicKey = Buffer.alloc(32, 8).toString("hex");
      if (row === "a stored value that is not a key") storedPublicKey = "not a key";
      if (row === "a different exported private key") {
        writeFileSync(path, JSON.stringify({ ...exported, privateKey: Buffer.alloc(32, 8).toString("base64") }));
      }
      failure = "agent_already_exists";
      mode = "ordinary";
      storedKind = kind;
      lookup = answer;
      calls = [];
      agentInserts = [];
      expect(await run(args), lastErrors.join("\n")).toBe(continues ? 0 : 1);
      expect(readFileSync(join(keysDir, "duplicate.key"))).toEqual(key);
      expect(agentInserts.map((insert) => insert.publicKey)).toEqual([publicKey]);
      expect(calls).toEqual([
        `POST ${mutationUrl}/AgentAdminMutation prepare`,
        `POST ${mutationUrl}/AgentAdminMutation insertAgent`,
        `POST ${opsUrl}/ search_by_id`,
        ...(continues ? [`PUT ${mutationUrl}/Soul/s `, `PUT ${mutationUrl}/Memory/m `] : []),
      ]);
      expect(output.join("\n")).not.toContain("Agent registered");
      if (continues) {
        expect(output.join("\n")).toContain("already registered with this key; import continues.");
      } else {
        const errors = lastErrors.join("\n");
        expect(errors).toContain("Creation was refused because the agent ID already exists (HTTP 409 agent_already_exists).");
        if (kindRefusal) expect(errors).toContain(`A subsequent lookup returned ${kindRefusal}.`);
        else expect(errors).not.toContain("A subsequent lookup returned");
        expect(errors).toContain("Existing private key retained at");
        expect(output.join("\n")).not.toContain("import continues");
      }
    });
  }

  test("import sends no duplicate lookup after the listener holder changes", async () => {
    failure = "agent_already_exists";
    mode = "ordinary";
    storedKind = "agent";
    const io = provableLoopbackIo();
    const runTool = io.run!;
    let pid = 4242;
    io.run = (file, args) => {
      const result = runTool(file, args);
      return file.endsWith("/lsof") ? result.replace(/^p\d+/m, `p${pid}`) : result;
    };
    resetCommandInstanceGuards({ io, env: {} });
    afterDuplicateRefusal = () => { pid++; };
    const path = join(tmpHome, "agent-export.json");
    writeFileSync(path, JSON.stringify({
      type: "agent-export", agent: { id: "duplicate" },
      souls: [{ id: "s", agentId: "duplicate", key: "name", value: "v", createdAt: new Date().toISOString() }],
      memories: [{ id: "m", agentId: "duplicate", content: "content", createdAt: new Date().toISOString() }],
    }));
    const code = await run(["import", path, "--url", mutationUrl, "--ops-target", opsUrl,
      "--admin-pass", "fixture-pass", "--keys-dir", keysDir]);
    const errors = lastErrors.join("\n");
    expect(code, errors).toBe(1);
    expect(calls).toEqual([`POST ${mutationUrl}/AgentAdminMutation prepare`, `POST ${mutationUrl}/AgentAdminMutation insertAgent`]);
    expect(errors).toContain("Creation was refused because the agent ID already exists (HTTP 409 agent_already_exists).");
    expect(errors).toContain("New private key retained at");
    expect(existsSync(join(keysDir, "duplicate.key"))).toBe(true);
    expect(output.join("\n")).not.toContain("Agent registered");
    expect(calls.some((call) => call.includes("/Soul") || call.includes("/Memory"))).toBe(false);
  });

  for (const [name, mode509] of [["a failed lookup (HTTP 503)", "status503"], ["a mismatched lookup row", "mismatch"]] as const) {
    test(`import reports only the existence refusal for ${name}`, async () => {
      failure = "agent_already_exists";
      mode = "ordinary";
      storedKind = mode509 === "mismatch" ? "surface" : "agent";
      lookup = mode509;
      const path = join(tmpHome, "agent-export.json");
      writeFileSync(path, JSON.stringify({
        type: "agent-export", agent: { id: "duplicate" },
        souls: [{ id: "s", agentId: "duplicate", key: "name", value: "v", createdAt: new Date().toISOString() }],
        memories: [{ id: "m", agentId: "duplicate", content: "content", createdAt: new Date().toISOString() }],
      }));
      const code = await run(["import", path, "--url", mutationUrl, "--ops-target", opsUrl,
        "--admin-pass", "fixture-pass", "--keys-dir", keysDir]);
      const errors = lastErrors.join("\n");
      expect(code, errors).toBe(1);
      expect(errors).toContain("Creation was refused because the agent ID already exists (HTTP 409 agent_already_exists).");
      expect(errors).not.toContain("A subsequent lookup returned");
      expect(errors).toContain("New private key retained at");
      expect(existsSync(join(keysDir, "duplicate.key"))).toBe(true);
      expect(calls).toEqual([`POST ${mutationUrl}/AgentAdminMutation prepare`, `POST ${mutationUrl}/AgentAdminMutation insertAgent`,
        `POST ${opsUrl}/ search_by_id`]);
      expect(output.join("\n")).not.toContain("Agent registered");
    });
  }

  test("flair import delegates the home stamp at the supplied URL", async () => {
    mutationUrl = "https://remote.invalid:9926";
    const exportPath = join(tmpHome, "agent-export.json");
    writeFileSync(exportPath, JSON.stringify({ type: "agent-export", agent: { id: "imported-agent" }, souls: [], memories: [] }));
    const code = await run([
      "import", exportPath,
      "--url", mutationUrl,
      "--admin-pass", "throwaway-admin-pass-not-a-secret",
      "--keys-dir", keysDir,
    ]);
    expect(code).toBe(0);
    expect(agentInserts).toHaveLength(1);
    expect(calls).toEqual(["POST https://remote.invalid:9926/AgentAdminMutation prepare", "POST https://remote.invalid:9926/AgentAdminMutation insertAgent"]);
    expect(agentInserts[0].id).toBe("imported-agent");
    expect(agentInserts[0].mode).toBe("bootstrap");
    expect(agentInserts[0]).not.toHaveProperty("originatorInstanceId");
  });
});

for (const problem of ["old", "lost", "malformed", "bootstrap_roster_not_empty", "stored_row_changed"]) {
  test(`import stops before restoring Soul and Memory on ${problem}`, async () => {
    failure = problem;
    mode = problem === "bootstrap_roster_not_empty" ? "bootstrap" : "ordinary";
    const path = join(tmpHome, "export.json");
    writeFileSync(path, JSON.stringify({
      type: "agent-export", agent: { id: "uncertain" },
      souls: [{ id: "s", agentId: "uncertain", key: "name", value: "v", createdAt: new Date().toISOString() }],
      memories: [{ id: "m", agentId: "uncertain", content: "content", createdAt: new Date().toISOString() }],
    }));
    const code = await run(["import", path, "--url", mutationUrl, "--ops-target", opsUrl,
      "--admin-pass", "throwaway-admin-pass-not-a-secret", "--keys-dir", keysDir]);
    const errors = lastErrors.join("\n");
    expect(code, errors).toBe(1);
    const prefix = `POST ${mutationUrl}/AgentAdminMutation `;
    expect(calls).toEqual(problem === "old" ? [prefix + "prepare"] : [prefix + "prepare", prefix + "insertAgent"]);
    expect(existsSync(join(keysDir, "uncertain.key"))).toBe(problem !== "old");
    expect(output.join("\n")).not.toContain("Agent registered");
    if (problem === "old") expect(errors).toContain("Upgrade the instance");
    else if (problem === "lost" || problem === "malformed") {
      expect(errors).toContain("could not confirm");
      expect(errors).toContain("flair principal recheck");
    } else {
      expect(errors).toContain(problem);
      expect(errors).not.toContain("could not confirm");
    }
  });
}

test("agent stamp-home prints a refused stamp and its command as an error, without a stack trace", async () => {
  spyOn(globalThis, "fetch").mockImplementation((async (_url, init) => {
    if (init?.method === "PATCH") return Response.json({ error: "write_outcome_unknown" }, { status: 503 });
    return Response.json([{ id: JSON.parse(String(init?.body)).operation === "sql" ? "inst-local" : "stamp-agent" }]);
  }) as typeof fetch);
  const args = ["agent", "stamp-home", "--port", "29926", "--ops-port", "29925", "--admin-user", "ops admin", "--admin-pass", "fixture-pass"];
  expect(await run(args)).toBe(0);
  expect(output.at(-1)).toContain("Dry run — nothing written. Re-run with --apply to stamp 1 row(s)");
  const code = await run([...args, "--apply"]);
  expect(lastErrors).toEqual([
    "Error: Failed to stamp the home on agent 'stamp-agent': HTTP 503: write_outcome_unknown\n" +
      "The outcome of a write to this agent is not known.\n" +
      "Run this first, then the stamp again (a stamp changes only an agent that has no home):\n" +
      "env -u FLAIR_URL flair principal recheck --ops-port 29925 --admin-user 'ops admin' --admin-pass-file '<path>' -- stamp-agent",
  ]);
  expect(output).toEqual([]);
  expect(code).toBe(1);
});

describe("flair#3077 — import checks the existing key file before reuse", () => {
  function exportPath(id: string, privateKey?: boolean): string {
    const path = join(tmpHome, `${id}.json`);
    writeFileSync(path, JSON.stringify({
      type: "agent-export",
      agent: { id },
      ...(privateKey ? { privateKey: Buffer.alloc(32, 6).toString("base64") } : {}),
      souls: [],
      memories: [],
    }));
    return path;
  }

  for (const withPrivateKey of [true, false]) {
    test(`a 0644 key is refused and unchanged (export ${withPrivateKey ? "with" : "without"} a private key)`, async () => {
      const id = withPrivateKey ? "import-wide-export-3077" : "import-wide-generate-3077";
      mkdirSync(keysDir, { recursive: true });
      const keyPath = join(keysDir, `${id}.key`);
      const prior = Buffer.alloc(32, 5);
      writeFileSync(keyPath, prior);
      chmodSync(keyPath, 0o644);
      const path = exportPath(id, withPrivateKey);

      const code = await run([
        "import", path,
        "--url", mutationUrl,
        "--ops-target", opsUrl,
        "--admin-pass", "throwaway-admin-pass-not-a-secret",
        "--keys-dir", keysDir,
      ]);

      expect(code).toBe(1);
      expect(lastErrors.join("\n")).toContain(`chmod 600 ${realpathSync(keyPath)}`);
      expect(readFileSync(keyPath).equals(prior)).toBe(true);
      expect(agentInserts).toHaveLength(0);
      expect(statSync(keyPath).mode & 0o777).toBe(0o644);
    });

    test(`a fresh ${withPrivateKey ? "restored" : "generated"} key is 0600 at its first write under a zero umask`, async () => {
      const id = withPrivateKey ? "import-restore-first-3077" : "import-generate-first-3077";
      const keyPath = join(keysDir, `${id}.key`);
      const path = exportPath(id, withPrivateKey);
      const observed: number[] = [];
      setAgentKeyFileTestHooks({
        beforeFirstWrite: (fd) => {
          observed.push(fstatSync(fd).mode & 0o777);
        },
      });
      const previous = process.umask(0);
      let code: number;
      try {
        code = await run([
          "import", path,
          "--url", mutationUrl,
          "--ops-target", opsUrl,
          "--admin-pass", "throwaway-admin-pass-not-a-secret",
          "--keys-dir", keysDir,
        ]);
      } finally {
        process.umask(previous);
        setAgentKeyFileTestHooks(undefined);
      }
      expect(code).toBe(0);
      expect(observed).toEqual([0o600]);
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    });
  }
});
