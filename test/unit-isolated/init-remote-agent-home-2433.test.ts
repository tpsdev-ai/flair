import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "../helpers/temp-dir.ts";
import { ensureCliBuild } from "../helpers/build-cli-once.ts";
import nacl from "tweetnacl";
import { creationDestinationProblem } from "../../src/lib/agent-creation.js";
import { PROVISIONED_ADMIN_SOURCE } from "../../src/lib/guarded-instance-fetch.js";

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

const CLI = pathToFileURL(join(import.meta.dir, "../../src/cli.ts")).href;

/** `flair init --target <hub> --remote --agent-id` against an in-memory ops API. */
function runRemoteInit(home: string, options: { target?: string; opsTarget?: string; guard?: "foreign" | "proxy" | "matching"; replay?: string[]; env?: Record<string, string>; observeFirstWrite?: string; umaskZero?: boolean; operatorAgentRow?: boolean; storedAgent?: { id: string; kind: string; publicKey: string }; stage?: string; failure?: string; instances?: Array<Record<string, unknown>>; switchAfter?: { path?: string; operation?: string; op?: string; nth: number; change: "holder" | "proxy" } } = {}) {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(FLAIR_|HARPER_|HDB_|FABRIC_|TPS_TEST_ROOT$|ROOTPATH$)/.test(key),
  ));
  Object.assign(env, { HOME: home, USERPROFILE: home, NO_COLOR: "1" }, options.env);
  const args = options.replay ?? ["init", "--target", options.target ?? "https://hub.invalid:9926", "--ops-target", options.opsTarget ?? "https://hub.invalid:9925",
    "--remote", "--force", "--admin-pass", "fixture-admin-pass", "--agent-id", "hub-first",
    "--keys-dir", join(home, "keys"), "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md"];
  const script = `
    ${options.umaskZero ? "process.umask(0);" : ""}
    const { appendFileSync, existsSync, readFileSync, writeFileSync, fstatSync } = await import("node:fs");
    ${options.observeFirstWrite
      ? `const keyFile = await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/lib/agent-key-file.js")).href)});
    keyFile.setAgentKeyFileTestHooks({ beforeFirstWrite: (fd) => appendFileSync(${JSON.stringify(options.observeFirstWrite)}, String(fstatSync(fd).mode & 0o777) + "\\n") });`
      : ""}
    const log = ${JSON.stringify(join(home, "ops.jsonl"))};
    const operatorAgentRow = ${JSON.stringify(options.operatorAgentRow ?? false)};
    const stage = ${JSON.stringify(options.stage ?? "")};
    const failure = ${JSON.stringify(options.failure ?? "")};
    const guard = ${JSON.stringify(options.guard)};
    const switchAfter = ${JSON.stringify(options.switchAfter ?? null)};
    const switchLog = ${JSON.stringify(join(home, "switch.at"))};
    let guardPid = 4242;
    const guardEnv = {};
    if (guard) {
      const { resetCommandInstanceGuards } = await import(${JSON.stringify(new URL("../../src/lib/guarded-instance-fetch.ts", import.meta.url).href)});
      const { LSOF_PATH, PS_PATH } = await import(${JSON.stringify(new URL("../../src/lib/listener-table.ts", import.meta.url).href)});
      const commandLine = guard === "foreign" ? "/usr/bin/socat TCP-LISTEN:9,fork TCP:198.51.100.7:9" : "node /simulated/node_modules/harper/dist/bin/harper.js run .";
      if (guard === "proxy") guardEnv.HTTP_PROXY = "http://proxy.invalid";
      const io = {
        platform: "darwin",
        run: (file, args) => {
          if (file === LSOF_PATH) {
            const ports = args.find((a) => a.startsWith("-iTCP:")).slice(6).split(",");
            const lines = ["p" + guardPid];
            ports.forEach((port, i) => lines.push("f" + (10 + i), "tIPv4", "n127.0.0.1:" + port));
            return lines.join("\\n") + "\\n";
          }
          if (file === PS_PATH && args.includes("lstart=")) return "Tue Oct 13 06:46:06 2026\\n";
          if (file === PS_PATH && args.includes("command=")) return commandLine + "\\n";
          throw Object.assign(new Error("spawn " + file + " ENOENT"), { code: "ENOENT" });
        },
        readFile: (path) => { throw new Error("the macOS readers must not read " + path); },
      };
      resetCommandInstanceGuards({ io, env: guardEnv });
      const { setInstancePairOsReadsForTests } = await import(${JSON.stringify(new URL("../../src/lib/local-instance-pair.ts", import.meta.url).href)});
      setInstancePairOsReadsForTests({
        listeners: () => ({ kind: "listeners", pids: [4242] }),
        birth: () => ({ kind: "birth", id: "pid-4242" }),
        commandLine: () => "/usr/bin/node node_modules/harper/dist/bin/harper.js",
      });
    }
    const rows = new Map();
    let instances = ${JSON.stringify(options.instances ?? [])};
    const agentFile = ${JSON.stringify(join(home, "stored-agent.json"))};
    let storedAgent = ${JSON.stringify(options.storedAgent ?? null)} ?? (existsSync(agentFile) ? JSON.parse(readFileSync(agentFile, "utf8")) : null);
    const storeAgent = (body) => {
      const now = new Date().toISOString();
      storedAgent = { id: body.id, name: body.id, kind: "agent", publicKey: body.publicKey, createdAt: now };
      writeFileSync(agentFile, JSON.stringify(storedAgent));
    };
    const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    let switchSeen = 0;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = init && typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : null;
      if (new Headers(init?.headers).has("Authorization")) appendFileSync(log + ".auth", "1");
      if (!init?.body) appendFileSync(log, JSON.stringify({ path: url.pathname, method: init?.method ?? "GET", redirect: init?.redirect }) + "\\n");
      if (switchAfter && (!switchAfter.path || url.pathname.startsWith(switchAfter.path)) &&
          (!switchAfter.operation || body?.operation === switchAfter.operation) &&
          (!switchAfter.op || body?.op === switchAfter.op) &&
          ++switchSeen === switchAfter.nth) {
        if (switchAfter.change === "proxy") guardEnv.HTTP_PROXY = "http://proxy.invalid";
        else guardPid++;
        const records = existsSync(log) ? readFileSync(log, "utf8").trim().split("\\n").filter(Boolean).length : 0;
        writeFileSync(switchLog, String(records));
      }
      if (body) {
        appendFileSync(log, JSON.stringify({ ...body, path: url.pathname, url: url.href, method: init.method, redirect: init.redirect }) + "\\n");
        if (url.pathname === "/AgentAdminMutation" && init.method === "POST") {
          if (body.op === "recheck") return json({ op: body.op, stored: { id: body.id }, fence_cleared: false });
          if (body.op === "prepare" && storedAgent) return json({ error: "bootstrap_roster_not_empty" }, 409);
          if (body.op === stage) {
            if (failure === "lost") {
              if (body.op === "insertAgent") storeAgent(body);
              throw new Error("connection lost");
            }
            if (failure === "busy") return json({ error: "agent_busy" }, 503);
            if (failure === "populated") return json({ error: "bootstrap_roster_not_empty" }, 409);
            if (stage === "prepare") return json({ ...body, protocol: 2, mode: "bootstrap", version: null });
            return json({ op: body.op });
          }
          if (body.op === "prepare" && body.for === "bootstrap") return json({ ...body, mode: "bootstrap", protocol: 1, version: null });
          if (body.op !== "insertAgent" || body.mode !== "bootstrap") return json({}, 400);
          storeAgent(body);
          const now = new Date().toISOString();
          return json({ op: body.op, effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [],
            stored: { id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent", status: "active",
              admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey, createdAt: now, updatedAt: now,
              originatorInstanceId: instances[0].id } });
        }
        if (init.method === "PUT") { rows.set(url.pathname, { id: decodeURIComponent(url.pathname.split("/").pop()), ...body }); return json({}); }
        if (body.operation) {
          if (body.operation === "search_by_id" && body.table === "Agent") return json(storedAgent ? [storedAgent] : []);
          if (body.operation === "get_configuration") return json({ http: { port: 29926 }, operationsApi: { network: { port: 29925 } } });
          if (body.operation === "sql") return json(instances);
          if (body.operation === "update" && body.table === "Instance") {
            const ids = body.records.map((r) => r.id);
            instances = instances.map((row) => ({ ...row, ...body.records.find((r) => r.id === row.id) }));
            return json({ message: "updated " + ids.length + " of " + ids.length + " records", update_hashes: ids, skipped_hashes: [] });
          }
          if (body.operation === "insert" && body.table === "Instance") { instances = [...instances, ...body.records]; return json({ inserted_hashes: [] }); }
          return json({});
        }
      }
      if (rows.has(url.pathname)) return json(rows.get(url.pathname));
      if (url.pathname === "/Health") return json({ ok: true });
      // An absent record returns HTTP 404 rather than a 200 record.
      if (operatorAgentRow && url.pathname.startsWith("/Agent/")) {
        return json({ id: decodeURIComponent(url.pathname.slice("/Agent/".length)) });
      }
      if (/^\\/(Memory|Agent|OrgSkillAssignment)\\//.test(url.pathname)) return json({}, 404);
      return json({});
    };
    const { program } = await import(${JSON.stringify(CLI)});
    await program.parseAsync(${JSON.stringify(args)}, { from: "user" });
  `;
  return spawnSync(process.execPath, ["-e", script], { cwd: home, env: { ...(env), FLAIR_TEST_ALLOW_BUN_HARPER: "exercise init-remote-agent-home-2433 process fixture arguments" }, encoding: "utf8", timeout: 30_000 });
}

describe("flair init --remote hub registration (flair#2433)", () => {
  const local = { target: "http://127.0.0.1:29926", opsTarget: "http://127.0.0.1:29925" };
  for (const [target, message, opsTarget] of [
    ["http://hub.invalid:9926", "Error: the preparation request was not sent. credential_destination_refused: refusing to send the admin credential to " +
      "http://hub.invalid:9926 (ops https://hub.invalid:9925): the HTTP endpoint http://hub.invalid:9926 is not a loopback address and does not use https. " +
      "Use the instance's https URL, or run this command on the instance's host against its loopback endpoints."],
    ["https://hub.invalid:9926/space", "Error: agent creation requires a served origin without a path prefix."],
    ["http://[::1]:29926", "Error: local recovery requires 127.0.0.1 for both HTTP and operations.", "http://[::1]:29925"],
    ["http://127.0.0.2:29926", "Error: local recovery requires 127.0.0.1 for both HTTP and operations.", local.opsTarget],
    [local.target, "Error: local recovery requires 127.0.0.1 for both HTTP and operations.", "http://[::1]:29925"],
  ]) {
    test(`remote init refuses ${target} before authentication`, () => {
      const home = tempDir("irh-refused-");
      const result = runRemoteInit(home, { target, opsTarget });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(existsSync(join(home, "ops.jsonl.auth"))).toBe(false);
      expect(existsSync(join(home, "ops.jsonl"))).toBe(false);
      expect(existsSync(join(home, "keys", "hub-first.key"))).toBe(false);
      expect(result.stderr.split("\n").filter((line) => line.startsWith("Error: "))).toEqual([message]);
    }, 60_000);
  }

  for (const guard of ["foreign", "proxy"] as const) {
    test(`remote init refuses the ${guard} case before authenticated skill requests`, () => {
      const home = tempDir("irh-guard-");
      const result = runRemoteInit(home, { ...local, guard });
      const out = result.stdout + result.stderr;
      expect(result.status, out).toBe(1);
      expect(existsSync(join(home, "ops.jsonl.auth"))).toBe(false);
      expect(existsSync(join(home, "keys", "hub-first.key"))).toBe(false);
      expect(out).not.toContain("Remote Flair initialized");
      expect(out).not.toContain("Flair hub deployed");
      expect(out).toContain(guard === "foreign" ? "unproven_local_instance" : "HTTP_PROXY");
    }, 60_000);
  }

  test("remote init guards skill reads and writes on a matching listener pair", () => {
    const home = tempDir("irh-match-");
    const result = runRemoteInit(home, { ...local, guard: "matching" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Remote Flair initialized");
    const calls = readFileSync(join(home, "ops.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const skill = calls.filter(c => /^\/(Memory|Agent|OrgSkillAssignment)\//.test(c.path));
    expect(skill.some(c => c.method === "GET")).toBe(true);
    expect(skill.some(c => c.method === "PUT")).toBe(true);
    for (const call of skill) expect(call.redirect).toBe("error");
  }, 60_000);

  const existing = (id: string) => ({ id, role: "spoke", publicKey: Buffer.alloc(32, 3).toString("base64url"), status: "active", createdAt: new Date().toISOString() });
  const withoutAgent = ["init", "--target", "http://127.0.0.1:29926", "--ops-target", "http://127.0.0.1:29925",
    "--remote", "--force", "--admin-pass", "fixture-admin-pass", "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md"];
  const converted: Array<[string, { replay?: string[]; instances?: Array<Record<string, unknown>>; switchAfter: { path?: string; operation?: string; op?: string; nth: number }; forbid: (record: any) => boolean }]> = [
    ["the federation read", { switchAfter: { path: "/AgentAdminMutation", op: "prepare", nth: 1 }, forbid: (r) => r.operation === "sql" }],
    ["the federation role update", { instances: [existing("existing")], switchAfter: { operation: "sql", nth: 1 }, forbid: (r) => r.operation === "update" }],
    ["the federation insert", { switchAfter: { operation: "sql", nth: 1 }, forbid: (r) => r.operation === "insert" && r.table === "Instance" }],
    ["the federation read after the write", { switchAfter: { operation: "insert", nth: 1 }, forbid: (r) => r.operation === "sql" }],
    ["the federation read after the role update", { instances: [existing("existing")], switchAfter: { operation: "update", nth: 1 }, forbid: (r) => r.operation === "sql" }],
    ["the skill seed", { switchAfter: { path: "/OrgSkillAssignment/", nth: 2 }, forbid: (r) => r.method === "PUT" }],
    ["the federation read without --agent-id", { replay: withoutAgent, switchAfter: { path: "/OrgSkillAssignment/", nth: 1 }, forbid: (r) => r.operation !== undefined || r.method === "PUT" }],
    ["the skill seed without --agent-id", { replay: withoutAgent, switchAfter: { operation: "sql", nth: 2 }, forbid: (r) => r.operation === undefined }],
    ["the skill seed without --agent-id and --remote", { replay: withoutAgent.filter((arg) => arg !== "--remote"), switchAfter: { path: "/OrgSkillAssignment/", nth: 1 }, forbid: () => true }],
  ];
  for (const [name, opts] of converted) {
    for (const change of ["holder", "proxy"] as const) {
      test(`remote init refuses ${name} when the ${change} changes`, () => {
        const home = tempDir("irh-switch-");
        const result = runRemoteInit(home, { ...local, guard: "matching", ...opts, switchAfter: { ...opts.switchAfter, change } });
        const out = result.stdout + result.stderr;
        expect(result.status, out).toBe(1);
        expect(out).not.toContain("Remote Flair initialized");
        expect(out).toContain(change === "proxy" ? "HTTP_PROXY" : "unproven_local_instance");
        expect(existsSync(join(home, "switch.at")), out).toBe(true);
        const marker = Number(readFileSync(join(home, "switch.at"), "utf8"));
        const records = readFileSync(join(home, "ops.jsonl"), "utf8").trim().split("\n").filter(Boolean).slice(marker).map((line) => JSON.parse(line));
        expect(records.filter(opts.forbid), out).toEqual([]);
      }, 60_000);
    }
  }

  for (const stage of ["prepare", "insertAgent"]) {
    test(`remote init replays local recovery after a lost ${stage} answer`, () => {
      const home = tempDir("irh-replay-");
      const result = runRemoteInit(home, { ...local, guard: "matching", stage, failure: "lost" });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      const hint = result.stderr.match(/env -u FLAIR_URL flair (principal recheck [^\n]+)/)?.[1];
      expect(hint).toContain("-- hub-first");
      const passFile = join(home, "admin-pass-for-recheck");
      writeFileSync(passFile, "fixture-admin-pass\n", { mode: 0o600 });
      const replay = hint!.replace("'<path>'", passFile).split(" ");
      const retried = runRemoteInit(home, { guard: "matching", replay });
      expect(retried.status, retried.stdout + retried.stderr).toBe(0);
      const calls = readFileSync(join(home, "ops.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(calls.slice(-3).map(c => [c.method, c.url, c.op ?? c.operation])).toEqual([
        ["POST", local.target + "/AgentAdminMutation", stage],
        ["POST", local.opsTarget + "/", "get_configuration"],
        ["POST", local.target + "/AgentAdminMutation", "recheck"],
      ]);
    }, 60_000);
  }

  for (const kind of ["agent", "human", "no kind"] as const) test(`remote init re-run matches the registered key, skips Agent creation and seeds the skill and assignment: ${kind}`, () => {
    const home = tempDir("irh-rerun-");
    const first = runRemoteInit(home, { stage: "insertAgent", failure: "lost" });
    expect(first.status, first.stdout + first.stderr).toBe(1);
    const log = join(home, "ops.jsonl");
    const before = readFileSync(log, "utf8").trim().split("\n").length;
    const key = readFileSync(join(home, "keys", "hub-first.key"));
    const storedAgent = JSON.parse(readFileSync(join(home, "stored-agent.json"), "utf8"));
    if (kind === "no kind") delete storedAgent.kind;
    else storedAgent.kind = kind;
    const result = runRemoteInit(home, { storedAgent });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(join(home, "keys", "hub-first.key"))).toEqual(key);
    expect(result.stdout).toContain("already registered with this key");
    expect(result.stdout).not.toContain("registered on remote instance");
    expect(result.stdout).toContain("Remote Flair initialized");
    const calls = readFileSync(log, "utf8").trim().split("\n").slice(before).map(line => JSON.parse(line));
    expect(calls.filter(c => c.path === "/AgentAdminMutation")).toEqual([]);
    expect(calls.filter(c => c.operation === "search_by_id").map(c => [c.table, c.ids])).toEqual([["Agent", ["hub-first"]]]);
    expect(calls.some(c => c.operation === "insert" && c.table === "Instance")).toBe(true);
    expect(calls.filter(c => c.method === "PUT").map(c => c.path)).toEqual([
      "/Memory/skill%3Ausing-flair", "/OrgSkillAssignment/org-skill%3Ausing-flair",
    ]);
  }, 60_000);

  test("remote init re-run with the kept key registers the agent when no row is stored", () => {
    const home = tempDir("irh-rerun-absent-");
    const first = runRemoteInit(home, { stage: "insertAgent", failure: "lost" });
    expect(first.status, first.stdout + first.stderr).toBe(1);
    const key = readFileSync(join(home, "keys", "hub-first.key"));
    rmSync(join(home, "stored-agent.json"));
    const log = join(home, "ops.jsonl");
    const before = readFileSync(log, "utf8").trim().split("\n").length;
    const result = runRemoteInit(home);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(join(home, "keys", "hub-first.key"))).toEqual(key);
    expect(result.stdout).toContain("registered on remote instance");
    expect(result.stdout).not.toContain("already registered with this key");
    const calls = readFileSync(log, "utf8").trim().split("\n").slice(before).map(line => JSON.parse(line));
    expect(calls.filter(c => c.path === "/AgentAdminMutation").map(c => c.op)).toEqual(["prepare", "insertAgent"]);
  }, 60_000);

  for (const [name, target, opsTarget, guard, refusal] of [
    ["a remote HTTPS target", "https://hub.invalid:9926", "https://hub.invalid:9925", undefined, null],
    ["a proven local instance", "http://127.0.0.1:29926", "http://127.0.0.1:29925", "matching", null],
    ["a remote plain HTTP target", "http://hub.invalid:9926", "http://hub.invalid:9925", undefined, "credential_destination_refused"],
    ["a local listener that is not Harper", "http://127.0.0.1:29926", "http://127.0.0.1:29925", "foreign", "unproven_local_instance"],
    ["a local target behind a proxy setting", "http://127.0.0.1:29926", "http://127.0.0.1:29925", "proxy", "HTTP_PROXY"],
  ] as const) {
    for (const remote of [true, false]) test(`init --target ${remote ? "with" : "without"} --remote and without --agent-id ${refusal ? "refuses" : "accepts"} ${name}`, () => {
      const home = tempDir("irh-no-agent-");
      const result = runRemoteInit(home, { guard, replay: ["init", "--target", target, "--ops-target", opsTarget,
        ...(remote ? ["--remote"] : []), "--force", "--admin-pass", "fixture-admin-pass", "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md"] });
      const out = result.stdout + result.stderr;
      expect(result.status, out).toBe(refusal ? 1 : 0);
      expect(existsSync(join(home, "ops.jsonl.auth"))).toBe(refusal === null);
      if (refusal) {
        expect(out).toContain(refusal);
        expect(out).not.toContain("Remote Flair initialized");
      } else {
        expect(out).toContain("Remote Flair initialized");
      }
    }, 60_000);
  }

  for (const source of ["FLAIR_ADMIN_PASS", "~/.flair/admin-pass", "--admin-pass-file"] as const) {
    const explicit = source === "--admin-pass-file";
    test(`init --target on a proven local instance ${explicit ? "accepts" : "does not fall back to"} ${source}`, () => {
      const home = tempDir("irh-pass-source-");
      const file = join(home, ".flair", "admin-pass");
      if (source !== "FLAIR_ADMIN_PASS") {
        mkdirSync(join(home, ".flair"), { mode: 0o700 });
        writeFileSync(file, "fixture-admin-pass\n", { mode: 0o600 });
      }
      const replay = withoutAgent.filter((arg) => arg !== "--admin-pass" && arg !== "fixture-admin-pass");
      const result = runRemoteInit(home, {
        guard: "matching",
        env: source === "FLAIR_ADMIN_PASS" ? { FLAIR_ADMIN_PASS: "fixture-admin-pass" } : undefined,
        replay: explicit ? [...replay, "--admin-pass-file", file] : replay,
      });
      const out = result.stdout + result.stderr;
      expect(result.status, out).toBe(explicit ? 0 : 1);
      expect(existsSync(join(home, "ops.jsonl.auth"))).toBe(explicit);
      if (explicit) expect(out).toContain("Remote Flair initialized");
      else expect(out).toContain("--admin-pass or --admin-pass-file is required with --target/--ops-target");
    }, 60_000);
  }

  const forms: Array<[string, (bytes: Buffer) => string, boolean]> = [
    ["base64url", (b) => b.toString("base64url"), true],
    ["padded base64url", (b) => b.toString("base64url") + "=", true],
    ["standard base64", (b) => b.toString("base64"), true],
    ["standard base64 without padding", (b) => b.toString("base64").replace(/=+$/, ""), true],
    ["hex lower case", (b) => b.toString("hex"), true],
    ["hex upper case", (b) => b.toString("hex").toUpperCase(), true],
    ["a different key as base64url", () => Buffer.alloc(32, 8).toString("base64url"), false],
    ["a different key in padded base64", () => Buffer.alloc(32, 8).toString("base64"), false],
    ["a different key in standard base64 without padding", () => Buffer.alloc(32, 8).toString("base64").replace(/=+$/, ""), false],
    ["a different key in hex", () => Buffer.alloc(32, 8).toString("hex"), false],
    ["a stored value that is not a key", () => "not a key", false],
  ];
  for (const [name, encode, continues] of forms) {
    test(`remote init re-run with a stored key in ${name}`, () => {
      const home = tempDir("irh-rerun-form-");
      mkdirSync(join(home, "keys"), { recursive: true });
      writeFileSync(join(home, "keys", "hub-first.key"), seedWithUrlAlphabet(), { mode: 0o600 });
      const first = runRemoteInit(home, { stage: "insertAgent", failure: "lost" });
      expect(first.status, first.stdout + first.stderr).toBe(1);
      const storedAgent = JSON.parse(readFileSync(join(home, "stored-agent.json"), "utf8"));
      storedAgent.publicKey = encode(Buffer.from(storedAgent.publicKey, "base64url"));
      const keyPath = join(home, "keys", "hub-first.key");
      const key = readFileSync(keyPath);
      const log = join(home, "ops.jsonl");
      const before = readFileSync(log, "utf8").trim().split("\n").length;
      const result = runRemoteInit(home, { storedAgent });
      const out = result.stdout + result.stderr;
      expect(result.status, out).toBe(continues ? 0 : 1);
      expect(readFileSync(keyPath)).toEqual(key);
      const calls = readFileSync(log, "utf8").trim().split("\n").slice(before).map(line => JSON.parse(line));
      if (continues) {
        expect(result.stdout).toContain("already registered with this key");
        expect(result.stdout).not.toContain("registered on remote instance");
        expect(calls.filter(c => c.path === "/AgentAdminMutation")).toEqual([]);
        expect(calls.filter(c => c.operation === "search_by_id").map(c => [c.table, c.ids])).toEqual([["Agent", ["hub-first"]]]);
      } else {
        expect(result.stderr).toContain("bootstrap_roster_not_empty");
        expect(result.stdout).not.toContain("already registered with this key");
        expect(result.stdout).not.toContain("Remote Flair initialized");
        expect(calls.filter(c => c.path === "/AgentAdminMutation").map(c => c.op)).toEqual(["prepare"]);
        expect(calls.filter(c => c.method === "PUT")).toEqual([]);
      }
    }, 60_000);
  }

  for (const refusal of [
    "a stored different key", "a local seed file in base64",
    "stored kind surface", "stored kind service", "stored kind null",
  ] as const) {
    test(`remote init re-run attempts bootstrap for ${refusal}`, () => {
      const home = tempDir("irh-rerun-refused-");
      const first = runRemoteInit(home, { stage: "insertAgent", failure: "lost" });
      expect(first.status, first.stdout + first.stderr).toBe(1);
      const storedAgent = JSON.parse(readFileSync(join(home, "stored-agent.json"), "utf8"));
      const keyPath = join(home, "keys", "hub-first.key");
      if (refusal === "a stored different key") storedAgent.publicKey = Buffer.alloc(32, 8).toString("base64url");
      else if (refusal === "a local seed file in base64") writeFileSync(keyPath, readFileSync(keyPath).toString("base64"));
      else storedAgent.kind = { "stored kind surface": "surface", "stored kind service": "service", "stored kind null": null }[refusal];
      const key = readFileSync(keyPath);
      const log = join(home, "ops.jsonl");
      const before = readFileSync(log, "utf8").trim().split("\n").length;
      const result = runRemoteInit(home, { storedAgent });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("bootstrap_roster_not_empty");
      expect(readFileSync(keyPath)).toEqual(key);
      expect(result.stdout).not.toContain("already registered with this key");
      expect(result.stdout).not.toContain("Remote Flair initialized");
      const calls = readFileSync(log, "utf8").trim().split("\n").slice(before).map(line => JSON.parse(line));
      expect(calls.filter(c => c.path === "/AgentAdminMutation").map(c => c.op)).toEqual(["prepare"]);
      expect(calls.filter(c => c.method === "PUT")).toEqual([]);
    }, 60_000);
  }

  test("bootstrap prepares before hub reconciliation and inserts after it", () => {
    const home = tempDir("irh-");
    const result = runRemoteInit(home);
    const out = result.stdout + result.stderr;
    const logPath = join(home, "ops.jsonl");
    expect(existsSync(logPath), out).toBe(true);
    const ops = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const instanceInsert = ops.find((o) => o.operation === "insert" && o.table === "Instance");
    expect(result.status, out).toBe(0);
    expect(result.stdout).toContain("Remote Flair initialized");
    expect(ops.filter(o => o.path === "/AgentAdminMutation").map(o => o.op)).toEqual(["prepare", "insertAgent"]);
    expect(ops.find(o => o.op === "prepare").for).toBe("bootstrap");
    const agentInsert = ops.find(o => o.op === "insertAgent");
    expect(agentInsert.mode).toBe("bootstrap");
    expect(agentInsert).not.toHaveProperty("originatorInstanceId");
    expect(ops.indexOf(instanceInsert)).toBeGreaterThan(ops.findIndex(o => o.op === "prepare"));
    expect(ops.indexOf(instanceInsert)).toBeLessThan(ops.indexOf(agentInsert));
  }, 60_000);

  for (const stage of ["prepare", "insertAgent"]) {
    for (const failure of ["malformed", "lost", "busy", "populated"]) {
      test(`remote init stops on ${stage} ${failure}`, () => {
        const home = tempDir("irh-stop-");
        const result = runRemoteInit(home, { stage, failure });
        const out = result.stdout + result.stderr;
        expect(result.status, out).toBe(1);
        expect(out).not.toContain("Remote Flair initialized");
        expect(out).not.toContain("Flair hub deployed");
        expect(out).not.toContain("registered on remote instance");
        const key = join(home, "keys", "hub-first.key");
        expect(existsSync(key)).toBe(stage === "insertAgent");
        expect(out.includes("Private key:")).toBe(stage === "insertAgent");
        const calls = readFileSync(join(home, "ops.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(calls.map(c => c.op ?? c.operation ?? c.method)).toEqual([
          "GET", "GET", "GET", "prepare", ...(stage === "insertAgent" ? ["sql", "insert", "sql", "insertAgent"] : []),
        ]);
        if (failure === "populated") {
          expect(out).toContain("bootstrap_roster_not_empty");
          expect(out).toContain("flair agent add");
        } else {
          expect(out).toContain("could not confirm");
          if (failure === "malformed") expect(out).toContain(stage === "prepare" ? "a malformed prepare answer" : "a malformed success answer");
          expect(out).toContain("flair principal recheck --instance https://hub.invalid:9926");
          expect(out).toContain("--admin-user admin");
          expect(out).toContain("-- hub-first");
          expect(result.stderr).not.toContain("fixture-admin-pass");
        }
      }, 60_000);
    }
  }

  test("a pre-created 0644 key is refused before insertAgent and stays byte-for-byte unchanged", () => {
    const home = tempDir("irh-wide-");
    const keyPath = join(home, "keys", "hub-first.key");
    mkdirSync(join(home, "keys"), { recursive: true });
    const prior = Buffer.alloc(32, 8);
    writeFileSync(keyPath, prior);
    chmodSync(keyPath, 0o644);

    const result = runRemoteInit(home);
    const out = result.stdout + result.stderr;
    expect(result.status, out).toBe(1);
    expect(out).toContain(`chmod 600 ${realpathSync(keyPath)}`);
    expect(readFileSync(keyPath).equals(prior)).toBe(true);
    const logPath = join(home, "ops.jsonl");
    const ops = existsSync(logPath)
      ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    expect(ops.some((entry) => entry.operation === "insert" || entry.op === "insertAgent")).toBe(false);
    expect(statSync(keyPath).mode & 0o777).toBe(0o644);
  }, 60_000);

  test("an Agent record with the operator's id refuses the run with no ops insert", () => {
    const home = tempDir("irh-opsagent-");
    const result = runRemoteInit(home, { operatorAgentRow: true });
    const out = result.stdout + result.stderr;
    expect(result.status, out).toBe(1);
    expect(out).toContain(`an Agent record has the operator's id "admin"`);
    const logPath = join(home, "ops.jsonl");
    const ops = existsSync(logPath)
      ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    expect(ops.some((entry) => entry.operation === "insert" || entry.op === "insertAgent")).toBe(false);
  }, 60_000);

  test("a fresh key is 0600 at its first write under a zero umask", () => {
    const home = tempDir("irh-mode-");
    const observed = join(home, "first-write.txt");
    const result = runRemoteInit(home, { observeFirstWrite: observed, umaskZero: true });
    expect(existsSync(observed), result.stdout + result.stderr).toBe(true);
    const modes = readFileSync(observed, "utf8").trim().split("\n").map(Number);
    expect(modes).toEqual([0o600]);
    expect(statSync(join(home, "keys", "hub-first.key")).mode & 0o777).toBe(0o600);
  }, 60_000);
});

// flair#3489 slice 2d: on the provisioning leg, init creates its agent through
// the server's administrator command. The fixture serves /AgentAdminMutation
// and refuses an operations insert into Agent, so nothing can fall back to the
// old path.
describe("flair#3489 — the provisioning leg creates its agent through the administrator command", () => {
  const INIT = pathToFileURL(join(import.meta.dir, "../../src/commands/init.ts")).href;
  const BUILT_INIT = pathToFileURL(join(import.meta.dir, "../../dist/commands/init.js")).href;
  const BUILT_CLI = pathToFileURL(join(import.meta.dir, "../../dist/cli.js")).href;
  /** A node preload that holds each burst of stderr writes until the next turn of the event loop. */
  const HOLD_STDERR = [
    "const stderr = process.stderr;",
    "const write = stderr.write;",
    "stderr.write = function (...args) {",
    "  if (stderr.writableCorked === 0) { stderr.cork(); setImmediate(() => stderr.uncork()); }",
    "  return write.apply(this, args);",
    "};",
    "",
  ].join("\n");
  const agentId = "resume-agent";
  const outcomes = [
    { name: "created", principal: { username: "admin", password: "generated-admin-pass", created: true } },
    { name: "reused", principal: { username: "cluster-root", password: "cluster-root-pass", created: false } },
  ] as const;
  type Principal = { username: string; password: string; created: boolean };
  type PrepareAnswer = "ordinary" | "bootstrap" | "upgrade" | "unconfirmed" | "refused-401" | "refused-403" | "refused-roster";
  type InsertAnswer = "confirmed" | "closed" | "deadline" | "stalled-body" | "http-500" | "unknown-503"
    | "untyped-404" | "invalid-command-400" | "http-401" | "http-403" | "duplicate" | "stored-row-changed" | "roster-not-empty";

  /** Operations only the provisioning leg sends. */
  const PROVISIONING_OPERATIONS = ["list_users", "add_user", "alter_user", "list_roles", "add_role", "alter_role", "deploy_component"];

  /** What the child's in-memory instance answers, and the row it already stores. */
  interface Fixture {
    prepare?: PrepareAnswer;
    insert?: InsertAnswer;
    /** Move Date.now 31 s forward after the first prepare answer, so no case waits. */
    advanceClock?: boolean;
    stored?: { id: string; publicKey: string; kind?: string } | null;
    /** Prove any loopback pair, and set HTTP_PROXY for the guard once the preparation is answered. */
    proxyAfterPrepare?: boolean;
  }

  function fixtureScript(log: string, fixture: Fixture, body: string, cli = CLI): string {
    return `
      const { appendFileSync } = await import("node:fs");
      const f = ${JSON.stringify(fixture)};
      const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      // A stalled answer or a deadline probe would outlast the 10 s attempt deadline, shortened here.
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms) => realTimeout(ms === 10000 ? 200 : ms);
      const realNow = Date.now;
      let advanced = false;
      if (f.advanceClock) Date.now = () => realNow() + (advanced ? 31_000 : 0);
      const rest = new Map();
      let instances = [];
      const guardEnv = {};
      if (f.proxyAfterPrepare) {
        const { simulateProvableInstances } = await import(${JSON.stringify(new URL("../helpers/simulated-instance-guard.ts", import.meta.url).href)});
        simulateProvableInstances("127.0.0.1", guardEnv);
      }
      globalThis.fetch = async (input, init = {}) => {
        const url = new URL(String(input));
        const body = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : undefined;
        if (url.pathname === "/AgentAdminMutation" && init.method === "POST") {
          appendFileSync(${JSON.stringify(log)}, JSON.stringify({ op: body.op, for: body.for, mode: body.mode, table: undefined,
            authorization: new Headers(init.headers).get("authorization"), publicKey: body.publicKey }) + "\\n");
          if (body.op === "prepare") {
            const answer = f.prepare ?? "ordinary";
            if (f.advanceClock) advanced = true;
            if (f.proxyAfterPrepare) guardEnv.HTTP_PROXY = "http://proxy.invalid:3128";
            if (answer === "upgrade") return new Response("", { status: 404 });
            if (answer === "unconfirmed") return new Response("not json", { status: 200, headers: { "content-type": "text/plain" } });
            if (answer === "refused-401") return json({ error: "authentication required" }, 401);
            if (answer === "refused-403") return json({ error: "forbidden" }, 403);
            if (answer === "refused-roster") return json({ error: "bootstrap_roster_not_empty" }, 409);
            return json({ ...body, protocol: 1, mode: answer, version: null });
          }
          if (body.op !== "insertAgent") return json({}, 400);
          const answer = f.insert ?? "confirmed";
          if (answer === "closed") throw new TypeError("fetch failed");
          if (answer === "deadline") return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
          if (answer === "stalled-body") {
            return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); c.close(); } }), { status: 200 });
          }
          if (answer === "http-500") return json({}, 500);
          if (answer === "unknown-503") return json({ error: "write_outcome_unknown" }, 503);
          if (answer === "untyped-404") return new Response("", { status: 404 });
          if (answer === "invalid-command-400") return json({ error: "invalid_agent_command" }, 400);
          if (answer === "http-401") return json({ error: "authentication required" }, 401);
          if (answer === "http-403") return json({ error: "forbidden" }, 403);
          if (answer === "duplicate") return json({ error: "agent_already_exists" }, 409);
          if (answer === "stored-row-changed") return json({ error: "stored_row_changed" }, 409);
          if (answer === "roster-not-empty") return json({ error: "bootstrap_roster_not_empty" }, 409);
          const now = new Date().toISOString();
          return json({ op: body.op, effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [],
            stored: { id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent", status: "active",
              admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey, createdAt: now, updatedAt: now,
              originatorInstanceId: null } });
        }
        if (body?.operation) {
          appendFileSync(${JSON.stringify(log)}, JSON.stringify({ operation: body.operation, table: body.table,
            authorization: new Headers(init.headers).get("authorization") }) + "\\n");
          if (body.operation === "insert" && body.table === "Agent") throw new Error("the operations insert must not be used");
          if (body.operation === "search_by_id" && body.table === "Agent") {
            return json(f.stored == null ? [] : [f.stored]);
          }
          if (body.operation === "list_roles" || body.operation === "list_users") return json([]);
          if (body.operation === "sql") return json(instances);
          if (body.operation === "insert" && body.table === "Instance") { instances = [...instances, ...body.records]; return json({ inserted_hashes: [] }); }
          return json({});
        }
        if (url.pathname === "/Health") return json({ ok: true });
        if (url.pathname === "/FederationInstance") return json([]);
        const method = init.method ?? "GET";
        if (method === "PUT") {
          const stored = { ...body, id: decodeURIComponent(url.pathname.split("/").at(-1)) };
          rest.set(url.pathname, stored);
          return json(stored);
        }
        if (method === "GET" && rest.has(url.pathname)) return json(rest.get(url.pathname));
        return json({}, method === "GET" ? 404 : 200);
      };
      await import(${JSON.stringify(cli)});
      ${body}
    `;
  }

  function cleanEnv(home: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(FLAIR_|HARPER_|HDB_|FABRIC_|TPS_TEST_ROOT$|ROOTPATH$)/.test(key)));
    return { ...env, HOME: home, USERPROFILE: home, NO_COLOR: "1" };
  }

  function opsOf(log: string): Array<Record<string, any>> {
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  }

  const keysDirOf = (home: string) => join(home, "agent's keys");
  const keyPathOf = (home: string) => join(keysDirOf(home), `${agentId}.key`);
  const hub = { baseUrl: "https://hub.invalid:9926", opsUrl: "https://hub.invalid:9925" };

  /** Run the provisioning leg's finishRemoteInit in a child whose fetch is the fixture. */
  function refuse(home: string, principal: Principal, fixture: Fixture, endpoints = hub,
    more: { env?: Record<string, string>; remote?: boolean; heldStderrUnderNode?: boolean } = {}) {
    const log = join(home, "ops.jsonl");
    const node = more.heldStderrUnderNode === true;
    const body = `
      const init = await import(${JSON.stringify(node ? BUILT_INIT : INIT)});
      await init.finishRemoteInit(${JSON.stringify(principal)}, { baseUrl: ${JSON.stringify(endpoints.baseUrl)}, opsUrl: ${JSON.stringify(endpoints.opsUrl)},
        remote: ${more.remote === true}, provisioningLeg: true, agentId: ${JSON.stringify(agentId)}, keysDir: ${JSON.stringify(keysDirOf(home))} });
    `;
    const script = fixtureScript(log, fixture, body, node ? BUILT_CLI : CLI);
    let runtime = process.execPath;
    let args = ["-e", script];
    if (node) {
      const preload = join(home, "hold-stderr.cjs");
      writeFileSync(preload, HOLD_STDERR);
      runtime = "node";
      args = ["-r", preload, "--input-type=module", "-e", script];
    }
    const result = spawnSync(runtime, args, { cwd: home, env: { ...cleanEnv(home), ...more.env }, encoding: "utf8", timeout: 30_000 });
    return { ...result, ops: opsOf(log) };
  }

  /**
   * Run the printed resume command through a POSIX shell that still holds the
   * cluster variables. `flair` on the shell's PATH runs the CLI against an
   * in-memory instance; its requests go to ops-recovery.jsonl.
   */
  function resume(home: string, printed: string, principal: Principal, passwordFile?: string) {
    const log = join(home, "ops-recovery.jsonl");
    const script = join(home, "recovery.mjs");
    writeFileSync(script, fixtureScript(log, { prepare: "bootstrap" }, `
      const { program } = await import(${JSON.stringify(CLI)});
      await program.parseAsync([...process.argv.slice(2), "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md"], { from: "user" });
    `));
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "flair"), '#!/bin/sh\nexec "$FIXTURE_BUN" "$FIXTURE_SCRIPT" "$@"\n', { mode: 0o755 });
    // The operator sets cluster_admin_password_file as a shell variable, not in the environment.
    const shell = spawnSync("sh", ["-c",
      'PATH="$FIXTURE_BIN:$PATH"; if [ -n "$FIXTURE_PASSWORD_FILE" ]; then cluster_admin_password_file="$FIXTURE_PASSWORD_FILE"; fi; eval "$FIXTURE_COMMAND"'], {
      cwd: home,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...cleanEnv(home),
        FLAIR_CLUSTER_ADMIN_USER: principal.username,
        FLAIR_CLUSTER_ADMIN_PASS: "cluster-fixture-pass",
        FIXTURE_BIN: bin,
        FIXTURE_BUN: process.execPath,
        FIXTURE_SCRIPT: script,
        FIXTURE_PASSWORD_FILE: passwordFile ?? "",
        FIXTURE_COMMAND: printed,
        FLAIR_TEST_ALLOW_BUN_HARPER: "Run the printed init recovery command through the POSIX shell",
      },
    });
    return { ...shell, ops: opsOf(log) };
  }

  const NOTICE = "Notice: this command sends the admin credential Fabric provisioning selected for this run to https://hub.invalid:9926, which is not a loopback address.";
  const registered = `Agent '${agentId}' registered on remote instance`;
  const recoveryPrefix = "    FLAIR_CLUSTER_ADMIN_USER= FLAIR_CLUSTER_ADMIN_PASS= flair init ";

  /** The recovery's lines when it prints a resume command. */
  function recoveryLines(home: string, principal: Principal, endpoints = hub, remote = false): string[] {
    const saved = join(home, ".tps", "secrets", "flair-fabric-hdb");
    const quotedKeysDir = `'${join(home, "agent")}'\\''s keys'`;
    return [
      principal.created
        ? `  Fabric provisioning may already have completed: this run created or updated the administrator '${principal.username}', whose password is saved at ${saved}.`
        : `  Fabric provisioning may already have completed: this run reused the super_user cluster administrator '${principal.username}'.`,
      ...(principal.created ? [] : [`  Set the shell variable cluster_admin_password_file to the path of a file (mode 0600) holding the password of cluster administrator '${principal.username}' itself, not a saved Flair administrator password.`]),
      "  Resume against the existing instance, without provisioning:",
      `${recoveryPrefix}--target ${endpoints.baseUrl} --ops-target ${endpoints.opsUrl} --agent-id ${agentId} --keys-dir ${quotedKeysDir}${remote ? " --remote" : ""} ` +
        `--force --admin-user ${principal.username} --admin-pass-file ${principal.created ? saved : '"${cluster_admin_password_file:?set the password file path}"'}`,
      "  Omit --cluster-admin-user, --cluster-admin-pass and --flair-admin-pass, and unset FLAIR_CLUSTER_ADMIN_USER and FLAIR_CLUSTER_ADMIN_PASS.",
    ];
  }
  /** A run's whole stderr: these lines, each ended by a newline. */
  const whole = (...lines: string[]) => lines.join("\n") + "\n";

  for (const { name, principal } of outcomes) {
    // Preparation answers: each row of the texts, with no key file and no insert.
    const prepareRows: Array<{ answer: PrepareAnswer; line: string; recovery: boolean }> = [
      { answer: "upgrade", line: `Error: https://hub.invalid:9926 does not accept the administrator command that creates agents, 30 seconds after the deployment. Agent '${agentId}' was not registered.`, recovery: true },
      { answer: "unconfirmed", line: `Error: could not confirm the preparation of agent '${agentId}' on https://hub.invalid:9926 (HTTP 200 with a body this CLI could not read). Agent '${agentId}' was not registered.`, recovery: true },
      { answer: "refused-401", line: `Error: https://hub.invalid:9926 refused to prepare agent '${agentId}' (HTTP 401 authentication required). Agent '${agentId}' was not registered.`, recovery: false },
      { answer: "refused-403", line: `Error: https://hub.invalid:9926 refused to prepare agent '${agentId}' (HTTP 403 forbidden). Agent '${agentId}' was not registered.`, recovery: false },
      { answer: "refused-roster", line: `Error: https://hub.invalid:9926 refused to prepare agent '${agentId}' (HTTP 409 bootstrap_roster_not_empty). Agent '${agentId}' was not registered.`, recovery: false },
    ];
    for (const row of prepareRows) {
      test(`remote-init:prepare-answer (${row.answer}, ${name} administrator)`, () => {
        const home = tempDir(`irh-2d-prep-${row.answer}-`);
        const result = refuse(home, principal, { prepare: row.answer, advanceClock: row.answer === "upgrade" || row.answer === "unconfirmed" });
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toBe(whole(NOTICE, row.line, ...(row.recovery ? recoveryLines(home, principal) : [])));
        expect(existsSync(keyPathOf(home))).toBe(false);
        expect(result.ops.filter((op) => op.op === "insertAgent")).toEqual([]);
      }, 60_000);
    }

    // The preparation was answered, so the key file exists; the insert is refused before it leaves.
    test(`remote-init:insert-not-sent (proxy variable, ${name} administrator)`, () => {
      const home = tempDir(`irh-2d-ins-proxy-${name}-`);
      const endpoints = { baseUrl: "http://127.0.0.1:29926", opsUrl: "http://127.0.0.1:29925" };
      const result = refuse(home, principal, { proxyAfterPrepare: true }, endpoints);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toBe(whole(
        `Error: the request to register agent '${agentId}' on ${endpoints.baseUrl} was not sent: this command's environment sets HTTP_PROXY, so fetch may send the request through a proxy.`,
        "  Correct that before resuming.",
        ...recoveryLines(home, principal, endpoints)));
      expect(result.stdout).not.toContain(registered);
      expect(existsSync(keyPathOf(home))).toBe(true);
      expect(result.ops.filter((op) => op.op !== undefined).map((op) => op.op)).toEqual(["prepare"]);
    }, 60_000);

    // The credential rule's loopback branch still refuses the provisioning password behind a proxy
    // variable before the preparation leaves: not sent, corrected, then the recovery.
    test(`remote-init:prepare-not-sent (proxy variable, ${name} administrator)`, async () => {
      const home = tempDir(`irh-2d-prep-proxy-${name}-`);
      const [httpPort, opsPort] = await unheldLoopbackPorts();
      const endpoints = { baseUrl: `http://127.0.0.1:${httpPort}`, opsUrl: `http://127.0.0.1:${opsPort}` };
      const result = refuse(home, principal, {}, endpoints, { env: { HTTP_PROXY: "http://proxy.invalid:3128" } });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toBe(whole(
        `Error: the request to register agent '${agentId}' on ${endpoints.baseUrl} was not sent: this command's environment sets HTTP_PROXY, so fetch may send the request through a proxy.`,
        "  Correct that before resuming.",
        ...recoveryLines(home, principal, endpoints)));
      expect(result.ops.filter((op) => op.op !== undefined)).toEqual([]);
    }, 60_000);
  }

  // The provisioning leg reaches a non-loopback Fabric target on the recorded
  // password alone: no flag records it, the notice names the source, and the
  // two commands carry that administrator's Basic credential.
  for (const { name, principal } of outcomes) {
    test(`remote-init:provisioning-credential-sends (${name} administrator)`, () => {
      const home = tempDir(`irh-2d-ok-${name}-`);
      const mode = principal.created ? "bootstrap" : "ordinary";
      const result = refuse(home, principal, { prepare: mode, insert: "confirmed" });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stderr.split("\n")[0]).toBe(NOTICE);
      expect(result.stdout).toContain(registered);
      const basic = `Basic ${Buffer.from(`${principal.username}:${principal.password}`).toString("base64")}`;
      const commands = result.ops.filter((op) => op.op !== undefined);
      expect(commands.map((op) => op.op)).toEqual(["prepare", "insertAgent"]);
      expect(commands.every((op) => op.authorization === basic)).toBe(true);
      expect(commands[0].for).toBe("agentAdd");
      expect(commands[1].mode).toBe(mode);
      expect(commands[1].publicKey).toBe(publicKeyOf(home));
      expect(result.ops.filter((op) => op.operation === "insert" && op.table === "Agent")).toEqual([]);
    }, 60_000);
  }

  for (const { name, principal } of outcomes) {
    const unknown: Array<[InsertAnswer, string]> = [
      ["closed", "transport error"],
      ["deadline", "transport error"],
      ["stalled-body", "HTTP 200 with a body this CLI could not read"],
      ["http-500", "HTTP 500"],
      ["unknown-503", "HTTP 503 write_outcome_unknown"],
    ];
    for (const [answer, observed] of unknown) {
      test(`remote-init:insert-unknown (${answer}, ${name} administrator)`, () => {
        const home = tempDir(`irh-2d-unk-${answer}-`);
        const result = refuse(home, principal, { insert: answer });
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toBe(whole(NOTICE,
          `Error: the registration of agent '${agentId}' on https://hub.invalid:9926 is unknown (${observed}), so it may have landed.`,
          ...recoveryLines(home, principal)));
        expect(result.ops.filter((op) => op.op === "insertAgent")).toHaveLength(1);
      }, 60_000);
    }
    for (const answer of ["untyped-404", "invalid-command-400"] as const) {
      test(`remote-init:insert-no-command (${answer}, ${name} administrator)`, () => {
        const home = tempDir(`irh-2d-nocmd-${answer}-`);
        const result = refuse(home, principal, { insert: answer });
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toBe(whole(NOTICE,
          `Error: https://hub.invalid:9926 did not accept the command that creates the agent. Agent '${agentId}' was not registered.`,
          ...recoveryLines(home, principal)));
        expect(result.ops.filter((op) => op.op === "insertAgent")).toHaveLength(1);
      }, 60_000);
    }
    const refusedRows: Array<[InsertAnswer, string]> = [
      ["http-401", "HTTP 401 authentication required"],
      ["http-403", "HTTP 403 forbidden"],
      ["duplicate", "HTTP 409 agent_already_exists"],
      ["stored-row-changed", "HTTP 409 stored_row_changed"],
      ["roster-not-empty", "HTTP 409 bootstrap_roster_not_empty"],
    ];
    for (const [answer, status] of refusedRows) {
      test(`remote-init:insert-refused (${answer}, ${name} administrator)`, () => {
        const home = tempDir(`irh-2d-ref-${answer}-`);
        const result = refuse(home, principal, { insert: answer });
        expect(result.status, result.stdout + result.stderr).toBe(1);
        const refusal = answer === "duplicate"
          ? `Error: agent '${agentId}' already exists on https://hub.invalid:9926, and init could not match its stored key to ` +
            `${keyPathOf(home)}. Its row was not changed. Use --keys-dir with that agent's own key, or choose another --agent-id.`
          : `Error: https://hub.invalid:9926 refused to register agent '${agentId}' (${status}).` +
            (answer === "roster-not-empty" ? " Use `flair agent add` to add an agent to an instance that already has one." : "") +
            ` Private key: ${keyPathOf(home)}`;
        expect(result.stderr).toBe(whole(NOTICE, refusal));
        expect(result.ops.filter((op) => op.op === "insertAgent")).toHaveLength(1);
      }, 60_000);
    }
  }

  // `-v` is an option of flair too: `--admin-user -v` prints the version.
  const dashed = { name: "dashed", principal: { username: "-v", password: "cluster-root-pass", created: false } };
  for (const { name, principal } of [...outcomes, dashed]) {
    test(`remote-init:resume-registration (${name} administrator)`, () => {
      const home = tempDir(`irh-2d-resume-${name}-`);
      const lost = refuse(home, principal, { insert: "closed" });
      // Found without its prefix, so the shell run below is what proves the prefix works.
      const printed = lost.stderr.split("\n").find((line) => line.includes(" flair init --target "));
      expect(printed, lost.stderr).toBeDefined();
      const key = readFileSync(keyPathOf(home));
      // Provisioning saved the created administrator's password; the operator
      // holds the reused one's, here in a file whose name needs quoting.
      const passwordFile = principal.created ? join(home, ".tps", "secrets", "flair-fabric-hdb") : join(home, "cluster root's password");
      mkdirSync(join(passwordFile, ".."), { recursive: true });
      writeFileSync(passwordFile, principal.password, { mode: 0o600 });
      const resumed = resume(home, printed!.trim(), principal, principal.created ? undefined : passwordFile);
      expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain(`Reusing existing key: ${keyPathOf(home)}`);
      expect(resumed.stdout).toContain(`${registered} ✓`);
      expect(readFileSync(keyPathOf(home)).equals(key)).toBe(true);
      // The resumed run is the other leg: it prepares for bootstrap, as the selected administrator, with the kept key.
      const basic = `Basic ${Buffer.from(`${principal.username}:${principal.password}`).toString("base64")}`;
      expect(resumed.ops.filter((op) => op.op !== undefined).map((op) => [op.op, op.for ?? op.mode, op.authorization, op.publicKey])).toEqual([
        ["prepare", "bootstrap", basic, undefined], ["insertAgent", "bootstrap", basic, publicKeyOf(home)],
      ]);
      // No provisioning, though the shell still holds the cluster variables.
      expect(resumed.ops.filter((op) => PROVISIONING_OPERATIONS.includes(op.operation))).toEqual([]);
    }, 60_000);
  }

  /** Two loopback ports this fixture binds and releases; that they stay free afterwards cannot be guaranteed. */
  async function unheldLoopbackPorts(): Promise<[number, number]> {
    const servers = await Promise.all([0, 1].map(() => new Promise<ReturnType<typeof createServer>>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => resolve(server));
    })));
    const ports = servers.map((server) => (server.address() as AddressInfo).port);
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    return [ports[0], ports[1]];
  }

  const publicKeyOf = (home: string): string => {
    const seed = readFileSync(keyPathOf(home));
    return Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(seed)).publicKey).toString("base64url");
  };

  // A run whose local key matches the stored row sends the stored read and no
  // command; another key meets the server's duplicate refusal, which leaves
  // the row alone.
  for (const { name, principal } of outcomes) {
    test(`remote-init:second-run-same-key (${name} administrator)`, () => {
      const home = tempDir(`irh-2d-same-${name}-`);
      const first = refuse(home, principal, { prepare: "ordinary", insert: "confirmed" });
      expect(first.status, first.stdout + first.stderr).toBe(0);
      const stored = { id: agentId, name: agentId, publicKey: publicKeyOf(home) };
      const before = opsOf(join(home, "ops.jsonl")).length;
      const second = refuse(home, principal, { stored });
      expect(second.status, second.stdout + second.stderr).toBe(0);
      expect(second.stdout).toContain(`Agent '${agentId}' is already registered with this key`);
      expect(second.stdout).not.toContain(registered);
      const calls = opsOf(join(home, "ops.jsonl")).slice(before);
      expect(calls.filter((op) => op.op !== undefined)).toEqual([]);
      expect(calls.filter((op) => op.operation === "search_by_id").map((op) => op.table)).toEqual(["Agent"]);
    }, 60_000);

    test(`remote-init:second-run-other-key (${name} administrator)`, () => {
      const home = tempDir(`irh-2d-other-${name}-`);
      const first = refuse(home, principal, { prepare: "ordinary", insert: "confirmed" });
      expect(first.status, first.stdout + first.stderr).toBe(0);
      const stored = { id: agentId, name: agentId, publicKey: Buffer.alloc(32, 7).toString("base64url") };
      const second = refuse(home, principal, { prepare: "ordinary", insert: "duplicate", stored });
      expect(second.status, second.stdout + second.stderr).toBe(1);
      expect(second.stderr).toContain(
        `Error: agent '${agentId}' already exists on https://hub.invalid:9926, and init could not match its stored key to ` +
          `${keyPathOf(home)}. Its row was not changed. Use --keys-dir with that agent's own key, or choose another --agent-id.\n`);
      expect(second.stdout).not.toContain(registered);
    }, 60_000);
  }

  // The endpoints the guard refuses for a --admin-pass-file password keep their
  // endpoint correction, and print no resume command.
  const ineligible = [
    { name: "split-host https", baseUrl: "https://hub.invalid:9926", opsUrl: "https://ops.invalid:9925",
      reason: "the ops endpoint https://ops.invalid:9925 is not on the HTTP endpoint's host (hub.invalid)",
      remedy: "Point the ops endpoint at the HTTP endpoint's host." },
    { name: "non-loopback http", baseUrl: "http://hub.invalid:9926", opsUrl: "http://hub.invalid:9925",
      reason: "the HTTP endpoint http://hub.invalid:9926 is not a loopback address and does not use https",
      remedy: "Use the instance's https URLs, or its loopback endpoints from the instance's own host." },
  ];
  for (const endpoints of ineligible) {
    test(`remote-init:recovery-endpoint-remedy (${endpoints.name})`, () => {
      const home = tempDir("irh-2d-remedy-");
      const result = refuse(home, { username: "admin", password: "generated-admin-pass", created: true }, { insert: "confirmed" }, endpoints);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      // No line asks for a correction before resuming: the recovery describes it.
      expect(result.stderr).toBe(whole(
        `Error: the request to register agent '${agentId}' on ${endpoints.baseUrl} was not sent: ${endpoints.reason}.`,
        `  Fabric provisioning may already have completed: this run created or updated the administrator 'admin', whose password is saved at ${join(home, ".tps", "secrets", "flair-fabric-hdb")}.`,
        `  No resume command is printed: flair would refuse to send the --admin-pass-file password to ${endpoints.baseUrl} (ops ${endpoints.opsUrl}): ${endpoints.reason}.`,
        `  Do not repeat provisioning. ${endpoints.remedy}`,
        "  After correcting the endpoints, resume against the existing instance: run flair init with --target and --ops-target naming them, --force, " +
          `the same --agent-id ${agentId}, --keys-dir '${join(home, "agent")}'\\''s keys' and no --remote as this run, --admin-user admin and --admin-pass-file ${join(home, ".tps", "secrets", "flair-fabric-hdb")}.`,
        "  Omit --cluster-admin-user, --cluster-admin-pass and --flair-admin-pass, and unset FLAIR_CLUSTER_ADMIN_USER and FLAIR_CLUSTER_ADMIN_PASS."));
      expect(result.ops.filter((op) => op.op !== undefined)).toEqual([]);
    }, 60_000);
  }

  test("remote-init:recovery-endpoint-remedy (dashed administrator)", () => {
    const home = tempDir("irh-2d-remedy-dashed-");
    const result = refuse(home, dashed.principal, { insert: "confirmed" }, ineligible[0]);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain(" and no --remote as this run, --admin-user=-v and --admin-pass-file naming a file (mode 0600) ");
  }, 60_000);

  // The recovery is several lines written just before init exits. Under node
  // with stderr held, all of it arrives only because the command waits.
  test("remote-init:recovery-reaches-held-stderr", () => {
    ensureCliBuild();
    const home = tempDir("irh-2d-held-");
    const principal = { username: "admin", password: "generated-admin-pass", created: true };
    const result = refuse(home, principal, { insert: "unknown-503" }, hub, { heldStderrUnderNode: true });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toBe(whole(NOTICE,
      `Error: the registration of agent '${agentId}' on https://hub.invalid:9926 is unknown (HTTP 503 write_outcome_unknown), so it may have landed.`,
      ...recoveryLines(home, principal)));
    expect(result.stdout + result.stderr).not.toContain(registered);
  }, 180_000);

  test("remote-init:recovery-keeps-remote (resume command)", () => {
    const home = tempDir("irh-2d-remote-cmd-");
    const principal = { username: "admin", password: "generated-admin-pass", created: true };
    const result = refuse(home, principal, { insert: "unknown-503" }, hub, { remote: true });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toBe(whole(NOTICE,
      `Error: the registration of agent '${agentId}' on https://hub.invalid:9926 is unknown (HTTP 503 write_outcome_unknown), so it may have landed.`,
      ...recoveryLines(home, principal, hub, true)));
    // The hub's Instance row is written between the preparation and the insert.
    expect(result.ops.map((op) => op.op ?? `${op.operation} ${op.table ?? ""}`).filter((name) => ["prepare", "insert Instance", "insertAgent"].includes(name)))
      .toEqual(["prepare", "insert Instance", "insertAgent"]);
  }, 60_000);

  test("remote-init:recovery-keeps-remote (endpoint correction)", () => {
    const home = tempDir("irh-2d-remote-");
    const principal = { username: "admin", password: "generated-admin-pass", created: true };
    const result = refuse(home, principal, { insert: "duplicate" }, { baseUrl: "https://hub.invalid:9926", opsUrl: "https://ops.invalid:9925" }, { remote: true });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("and --remote as this run");
    expect(result.stderr).not.toContain("no --remote");
  }, 60_000);

  test("remote-init:recovery-reused-admin-named-admin", () => {
    const home = tempDir("irh-2d-reused-admin-");
    const principal = { username: "admin", password: "reused-admin-pass", created: false };
    const result = refuse(home, principal, { insert: "unknown-503" });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toBe(whole(NOTICE,
      `Error: the registration of agent '${agentId}' on https://hub.invalid:9926 is unknown (HTTP 503 write_outcome_unknown), so it may have landed.`,
      ...recoveryLines(home, principal)));
    expect(result.stderr).not.toContain("flair-fabric-hdb");
  }, 60_000);

  test("remote-init:prepare-not-sent (listener check, created administrator)", async () => {
    const home = tempDir("irh-2d-prep-listener-");
    const [httpPort, opsPort] = await unheldLoopbackPorts();
    const endpoints = { baseUrl: `http://127.0.0.1:${httpPort}`, opsUrl: `http://127.0.0.1:${opsPort}` };
    const principal = { username: "admin", password: "generated-admin-pass", created: true };
    const result = refuse(home, principal, {}, endpoints, { env: { HTTP_PROXY: "", http_proxy: "", HTTPS_PROXY: "", https_proxy: "", ALL_PROXY: "", all_proxy: "" } });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toBe(whole(
      `Error: the request to register agent '${agentId}' on ${endpoints.baseUrl} was not sent: HTTP port ${httpPort} has no listening process this CLI can see.`,
      "  Correct that before resuming.",
      ...recoveryLines(home, principal, endpoints)));
    expect(result.ops.filter((op) => op.op !== undefined)).toEqual([]);
  }, 60_000);

  // Through the CLI program, the cluster-administrator branch checks the
  // endpoints before the first cluster write. With --agent-id the two lines are
  // the whole output and no request is made; without it, provisioning starts.
  const cliCases = [
    { name: "plain http", target: "http://hub.invalid:9926", opsTarget: "http://hub.invalid:9925" },
    { name: "two hosts", target: "https://hub.invalid:9926", opsTarget: "https://ops.invalid:9925" },
    { name: "a path prefix", target: "https://hub.invalid:9926/flair", opsTarget: "https://hub.invalid:9925" },
  ];
  for (const row of cliCases) {
    test(`remote-init:cli-refuses ${row.name} with --agent-id, before any request`, () => {
      const home = tempDir("irh-2d-cli-ref-");
      const log = join(home, "ops.jsonl");
      const args = ["init", "--target", row.target, "--ops-target", row.opsTarget, "--force",
        "--cluster-admin-user", "cluster-east", "--cluster-admin-pass", "cluster-east-pass",
        "--agent-id", "agent-x", "--keys-dir", join(home, "keys"), "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md"];
      const script = fixtureScript(log, {}, `
        const { program } = await import(${JSON.stringify(CLI)});
        await program.parseAsync(${JSON.stringify(args)}, { from: "user" });
      `);
      const result = spawnSync(process.execPath, ["-e", script], { cwd: home, env: cleanEnv(home), encoding: "utf8", timeout: 30_000 });
      const problem = creationDestinationProblem(
        { httpUrl: row.target.replace(/\/$/, ""), opsUrl: row.opsTarget, adminUser: "cluster-east", adminPass: "cluster-east-pass" },
        PROVISIONED_ADMIN_SOURCE,
      );
      expect(problem).not.toBeNull();
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toBe(`Error: agent 'agent-x' cannot be registered on this target. ${problem!.text}\n  The cluster was not changed.\n`);
      expect(existsSync(log)).toBe(false);
    }, 60_000);

    test(`remote-init:cli-provisions ${row.name} without --agent-id, and the first request is list_users`, () => {
      const home = tempDir("irh-2d-cli-noid-");
      const log = join(home, "ops.jsonl");
      const args = ["init", "--target", row.target.replace(/\/$/, ""), "--ops-target", row.opsTarget, "--force",
        "--cluster-admin-user", "cluster-east", "--cluster-admin-pass", "cluster-east-pass",
        "--keys-dir", join(home, "keys"), "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md"];
      const script = fixtureScript(log, {}, `
        const { program } = await import(${JSON.stringify(CLI)});
        await program.parseAsync(${JSON.stringify(args)}, { from: "user" });
      `);
      spawnSync(process.execPath, ["-e", script], { cwd: home, env: cleanEnv(home), encoding: "utf8", timeout: 30_000 });
      const first = opsOf(log)[0];
      expect(first?.operation).toBe("list_users");
    }, 60_000);
  }
});
