import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "../helpers/temp-dir.ts";
import { ensureCliBuild } from "../helpers/build-cli-once.ts";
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
    ["http://hub.invalid:9926", "is not a loopback address and does not use https"],
    ["https://hub.invalid:9926/space", "without a path prefix"],
    ["http://[::1]:29926", "local recovery requires 127.0.0.1", "http://[::1]:29925"],
    ["http://127.0.0.2:29926", "local recovery requires 127.0.0.1", local.opsTarget],
    [local.target, "local recovery requires 127.0.0.1", "http://[::1]:29925"],
  ]) {
    test(`remote init refuses ${target} before authentication`, () => {
      const home = tempDir("irh-refused-");
      const result = runRemoteInit(home, { target, opsTarget });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(existsSync(join(home, "ops.jsonl.auth"))).toBe(false);
      expect(existsSync(join(home, "ops.jsonl"))).toBe(false);
      expect(existsSync(join(home, "keys", "hub-first.key"))).toBe(false);
      expect(result.stderr).toContain(message);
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
      const replay = hint!.replace("'<password>'", "fixture-admin-pass").split(" ");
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
      else expect(out).toContain("--admin-pass is required with --target/--ops-target");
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

// flair#2084: on the provisioning leg, an agent registration init could neither
// confirm nor read back (the insert is skipped or its success body stalls, and
// the guard refuses the provisioning credential's read of a remote instance),
// or whose insert outcome is unknown (no answer, or a failed retry after an
// attempt that may have landed), is refused with a recovery for the
// administrator provisioning selected. Running the printed recovery through a
// shell, with the cluster variables still set, resumes against the existing
// instance without provisioning and resubmits the same public key.
describe("flair#2084 — remote init refuses an unverified registration with a recovery for the selected administrator", () => {
  const INIT = pathToFileURL(join(import.meta.dir, "../../src/commands/init.ts")).href;
  const AUTH = pathToFileURL(join(import.meta.dir, "../../src/lib/auth-resolve.ts")).href;
  /** The built modules, for a run under node. */
  const BUILT = {
    cli: pathToFileURL(join(import.meta.dir, "../../dist/cli.js")).href,
    init: pathToFileURL(join(import.meta.dir, "../../dist/commands/init.js")).href,
    auth: pathToFileURL(join(import.meta.dir, "../../dist/lib/auth-resolve.js")).href,
  };
  /**
   * A node preload that holds each synchronous burst of stderr writes until
   * the next turn of the event loop. Node drops writes still held when
   * process.exit runs, so a message arrives only if the command waits for
   * stderr before exiting.
   */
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
  /** How the instance answers the provisioning run's Agent insert. */
  const answers = ["duplicate", "stalled-body", "exhausted-timeout", "lost-transport"] as const;
  type Answer = (typeof answers)[number] | "http-refusal" | "http-401" | "http-500" | "confirmed";
  /**
   * How the instance answers the stored-row read: its row, a stored surface
   * kind, or a failure (HTTP 500, no rows, a body that is not JSON, another
   * id's row, a request that fails before any response, a body that breaks
   * off while it is read).
   */
  type Read = "row" | "http-500" | "surface" | "empty" | "malformed" | "wrong-id" | "transport" | "unreadable";
  /** Operations only the provisioning leg sends. */
  const PROVISIONING_OPERATIONS = ["list_users", "add_user", "alter_user", "list_roles", "add_role", "alter_role", "deploy_component"];

  /**
   * A child script whose fetch is an in-memory instance at any URL; it logs
   * each operation to `log`. `answer` is every Agent insert's answer, or one
   * per attempt in order; `read` is the stored-row read's.
   */
  function fixtureScript(log: string, answer: Answer | readonly Answer[], body: string, read: Read = "row", cli = CLI): string {
    const plan = typeof answer === "string" ? [answer] : answer;
    return `
      const { appendFileSync } = await import("node:fs");
      const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      const plan = ${JSON.stringify(plan)};
      let agentInserts = 0;
      // A stalled answer outlasts the seed's 10 s attempt deadline, shortened here.
      if (plan.includes("stalled-body") || plan.includes("exhausted-timeout")) {
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        AbortSignal.timeout = (ms) => realTimeout(ms === 10000 ? 200 : ms);
      }
      let instances = [];
      const rest = new Map();
      globalThis.fetch = async (input, init = {}) => {
        const url = new URL(String(input));
        const body = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : undefined;
        if (url.pathname === "/AgentAdminMutation" && init.method === "POST") {
          appendFileSync(${JSON.stringify(log)}, JSON.stringify({ operation: body.op, authorization: new Headers(init.headers).get("authorization"), publicKey: body.publicKey }) + "\\n");
          if (body.op === "prepare" && body.for === "bootstrap") return json({ ...body, protocol: 1, mode: "bootstrap", version: null });
          if (body.op !== "insertAgent" || body.mode !== "bootstrap") return json({}, 400);
          const now = new Date().toISOString();
          return json({ op: body.op, effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [],
            stored: { id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent", status: "active",
              admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey, createdAt: now, updatedAt: now,
              originatorInstanceId: null } });
        }
        if (body?.operation) {
          appendFileSync(${JSON.stringify(log)}, JSON.stringify({ operation: body.operation, table: body.table, authorization: new Headers(init.headers).get("authorization"), publicKey: body.records?.[0]?.publicKey }) + "\\n");
          if (body.operation === "list_roles" || body.operation === "list_users") return json([]);
          if (body.operation === "sql") return json(instances);
          if (body.operation === "insert" && body.table === "Instance") { instances = [...instances, ...body.records]; return json({ inserted_hashes: [] }); }
          if (body.operation === "insert") {
            const signal = init.signal;
            const answer = plan[Math.min(agentInserts++, plan.length - 1)];
            if (answer === "stalled-body") {
              return new Response(new ReadableStream({ start(c) { signal.addEventListener("abort", () => c.error(signal.reason), { once: true }); } }), { status: 200 });
            }
            if (answer === "exhausted-timeout") return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
            if (answer === "lost-transport") throw new TypeError("fetch failed");
            if (answer === "http-refusal") return json({ error: "invalid record" }, 400);
            if (answer === "http-401") return json({ error: "login failed" }, 401);
            if (answer === "http-500") return json({ error: "storage failed" }, 500);
            if (answer === "confirmed") return json({ message: "inserted 1 of 1 records", inserted_hashes: [${JSON.stringify(agentId)}], skipped_hashes: [] });
            // The Agent insert is skipped: an earlier attempt may have landed.
            return json({ message: "inserted 0 of 1 records", inserted_hashes: [], skipped_hashes: [${JSON.stringify(agentId)}] });
          }
          if (body.operation === "search_by_id") {
            const read = ${JSON.stringify(read)};
            if (read === "http-500") return json({ error: "storage failed" }, 500);
            if (read === "empty") return json([]);
            if (read === "malformed") return new Response("[{not json", { status: 200, headers: { "content-type": "application/json" } });
            if (read === "wrong-id") return json([{ id: ${JSON.stringify(`${agentId}-other`)}, name: ${JSON.stringify(`${agentId}-other`)} }]);
            if (read === "transport") throw new TypeError("fetch failed");
            if (read === "unreadable") {
              return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("[")); c.error(new TypeError("body stream broke off")); } }), { status: 200 });
            }
            return json([{ id: ${JSON.stringify(agentId)}, name: ${JSON.stringify(agentId)}, ...(read === "surface" ? { kind: "surface" } : {}) }]);
          }
          return json({});
        }
        if (url.pathname === "/Health") return json({ ok: true });
        // The provisioning leg's closing connectivity check.
        if (url.pathname === "/FederationInstance") return json(instances);
        const method = init.method ?? "GET";
        if (method === "PUT") {
          // The resource stores the id the URL binds (resources/OrgSkillAssignment.ts).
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

  /** The environment without the operator's Flair, Harper or Fabric variables. */
  function cleanEnv(home: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(FLAIR_|HARPER_|HDB_|FABRIC_|TPS_TEST_ROOT$|ROOTPATH$)/.test(key)));
    return { ...env, HOME: home, USERPROFILE: home, NO_COLOR: "1" };
  }

  function opsOf(log: string): Array<{ operation: string; table?: string; authorization: string | null; publicKey?: string }> {
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  }

  // A keys directory whose name holds a space and a single quote, so the
  // printed command is runnable only if it quotes its arguments.
  const keysDirOf = (home: string) => join(home, "agent's keys");

  type Principal = { readonly username: string; readonly password: string; readonly created: boolean };

  /** The provisioning leg's registration as finishRemoteInit runs it; its operations go to ops-provisioning.jsonl. */
  function refuse(home: string, principal: Principal, answer: Answer | readonly Answer[],
    endpoints: { baseUrl: string; opsUrl: string } = { baseUrl: "https://hub.invalid:9926", opsUrl: "https://hub.invalid:9925" },
    explicit?: "--admin-pass-file" | "--admin-pass",
    more: { read?: Read; remote?: boolean; env?: Record<string, string>; heldStderrUnderNode?: boolean } = {}) {
    const log = join(home, "ops-provisioning.jsonl");
    // The run's own flag also gave the password provisioning selected, as the
    // CLI's --admin-pass-file / --admin-pass registration records it.
    let applyFlag = "";
    if (explicit === "--admin-pass-file") {
      const file = join(home, "selected-admin.pass");
      writeFileSync(file, principal.password, { mode: 0o600 });
      applyFlag = `(await import(${JSON.stringify(AUTH)})).applyAdminPassFile({ adminPassFile: ${JSON.stringify(file)} });`;
    } else if (explicit === "--admin-pass") {
      applyFlag = `(await import(${JSON.stringify(AUTH)})).applyAdminPassFile({ adminPass: ${JSON.stringify(principal.password)} });`;
    }
    const node = more.heldStderrUnderNode === true;
    const script = fixtureScript(log, answer, `
      const init = await import(${JSON.stringify(node ? BUILT.init : INIT)});
      ${node ? applyFlag.replace(AUTH, BUILT.auth) : applyFlag}
      await init.finishRemoteInit(${JSON.stringify(principal)}, { baseUrl: ${JSON.stringify(endpoints.baseUrl)}, opsUrl: ${JSON.stringify(endpoints.opsUrl)},
        remote: ${more.remote === true}, provisioningLeg: true, agentId: ${JSON.stringify(agentId)}, keysDir: ${JSON.stringify(keysDirOf(home))} });
    `, more.read, node ? BUILT.cli : CLI);
    let runtime = process.execPath;
    let args = ["-e", script];
    if (node) {
      // The built CLI under node with stderr held (HOLD_STDERR): bun flushes a
      // held write at process.exit, node does not.
      const preload = join(home, "hold-stderr.cjs");
      writeFileSync(preload, HOLD_STDERR);
      runtime = "node";
      args = ["-r", preload, "--input-type=module", "-e", script];
    }
    const result = spawnSync(runtime, args, { cwd: home, env: { ...cleanEnv(home), ...more.env }, encoding: "utf8", timeout: 30_000 });
    return { ...result, ops: opsOf(log) };
  }

  /**
   * Run the printed recovery line through a POSIX shell that still holds the
   * cluster variables. `flair` on the shell's PATH runs the CLI against an
   * in-memory instance accepting bootstrap. Its operations go to
   * ops-recovery.jsonl.
   */
  function resume(home: string, printed: string, principal: Principal, passwordFile?: string) {
    const log = join(home, "ops-recovery.jsonl");
    const script = join(home, "recovery.mjs");
    writeFileSync(script, fixtureScript(log, "duplicate", `
      const { program } = await import(${JSON.stringify(CLI)});
      await program.parseAsync([...process.argv.slice(2), "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md"], { from: "user" });
    `));
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "flair"), '#!/bin/sh\nexec "$FIXTURE_BUN" "$FIXTURE_SCRIPT" "$@"\n', { mode: 0o755 });
    // The operator sets cluster_admin_password_file as a shell variable, not in the environment.
    const shell = spawnSync("sh", ["-c",
      'PATH="$FIXTURE_BIN:$PATH"; if [ -n "$FIXTURE_PASSWORD_FILE" ]; then cluster_admin_password_file="$FIXTURE_PASSWORD_FILE"; fi; eval "$FLAIR_RECOVERY_COMMAND_2084"'], {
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
        FLAIR_RECOVERY_COMMAND_2084: printed,
        FLAIR_TEST_ALLOW_BUN_HARPER: "Run the printed init recovery command through the POSIX shell",
      },
    });
    return { ...shell, ops: opsOf(log) };
  }

  const RECOVERY_PREFIX = "    FLAIR_CLUSTER_ADMIN_USER= FLAIR_CLUSTER_ADMIN_PASS= flair init ";

  for (const { name, principal } of outcomes) {
    for (const answer of answers) {
      const outcomeUnknown = answer === "exhausted-timeout" || answer === "lost-transport";

      test(`remote-init:refuse-unverified-registration (${name} administrator, ${answer} insert)`, () => {
        const home = tempDir(`irh-refuse-${name}-`);
        const result = refuse(home, principal, answer);
        const err = result.stderr;
        expect(result.status, result.stdout + err).toBe(1);
        expect(err).toContain(outcomeUnknown
          ? `Error: the registration of agent '${agentId}' is unknown: its operations API insert got no answer, so it may have landed.`
          : `agent '${agentId}' was not confirmed as inserted, and its stored row could not be read`);
        expect(err).not.toContain("rerun the same init command");
        expect(err).toContain("Fabric provisioning may already have completed");
        const quotedKeysDir = `'${join(home, "agent")}'\\''s keys'`;
        expect(err).toContain(`${RECOVERY_PREFIX}--target https://hub.invalid:9926 --ops-target https://hub.invalid:9925 --agent-id ${agentId} --keys-dir ${quotedKeysDir} --force --admin-user ${principal.username} --admin-pass-file `);
        expect(err).toContain("Omit --cluster-admin-user, --cluster-admin-pass and --flair-admin-pass, and unset FLAIR_CLUSTER_ADMIN_USER and FLAIR_CLUSTER_ADMIN_PASS.");
        if (!outcomeUnknown) {
          // The guard's refusal names the credential the recovery selects, not
          // the local admin-pass file: provisioning selected it, and neither
          // --admin-pass nor --admin-pass-file supplied it for this read.
          expect(err).toContain(principal.created
            ? `the admin credential from administrator '${principal.username}' (~/.tps/secrets/flair-fabric-hdb) was not supplied through --admin-pass or --admin-pass-file`
            : `the admin credential from cluster administrator '${principal.username}' (a file holding its own password) was not supplied through --admin-pass or --admin-pass-file`);
        }
        expect(err).not.toContain("~/.flair/admin-pass");
        if (principal.created) {
          expect(err).toContain(`--admin-pass-file ${join(home, ".tps", "secrets", "flair-fabric-hdb")}`);
        } else {
          expect(err).toContain('--admin-pass-file "${cluster_admin_password_file:?set the password file path}"');
          expect(err).toContain(`Set the shell variable cluster_admin_password_file to the path of a file (mode 0600) holding the password of cluster administrator '${principal.username}' itself`);
          expect(err).not.toContain("flair-fabric-hdb");
        }
        // A timed-out first attempt is retried once; a duplicate or a lost answer is not.
        const inserts = answer === "stalled-body" || answer === "exhausted-timeout" ? 2 : 1;
        expect(result.ops.filter((op) => op.operation === "insert" && op.table === "Agent")).toHaveLength(inserts);
        // No stored-row request was sent. For an unknown insert outcome,
        // verification was never attempted. For an unconfirmed success, the
        // guard refused the read.
        expect(result.ops.some((op) => op.operation === "search_by_id")).toBe(false);
      }, 60_000);

      test(`remote-init:resume-registration (${name} administrator, ${answer} insert)`, () => {
        const home = tempDir(`irh-resume-${name}-`);
        const refused = refuse(home, principal, answer);
        // Found without its prefix, so the shell run below is what proves the prefix works.
        const printed = refused.stderr.split("\n").find((line) => line.includes(" flair init --target "));
        expect(printed, refused.stderr).toBeDefined();
        const keyPath = join(keysDirOf(home), `${agentId}.key`);
        const key = readFileSync(keyPath);
        // Provisioning saved the created administrator's password; the operator
        // holds the reused one's, here in a file whose name needs quoting.
        const passwordFile = principal.created ? join(home, ".tps", "secrets", "flair-fabric-hdb") : join(home, "cluster root's password");
        mkdirSync(join(passwordFile, ".."), { recursive: true });
        writeFileSync(passwordFile, principal.password, { mode: 0o600 });
        const resumed = resume(home, printed!.trim(), principal, principal.created ? undefined : passwordFile);
        expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
        expect(resumed.stdout).toContain(`Reusing existing key: ${keyPath}`);
        expect(resumed.stdout).toContain(`Agent '${agentId}' registered on remote instance ✓`);
        expect(resumed.stdout).toContain("✅ Remote Flair initialized");
        expect(resumed.stdout).toContain(`Private key: ${keyPath}`);
        expect(readFileSync(keyPath).equals(key)).toBe(true);
        const agentKey = refused.ops.find((op) => op.operation === "insert" && op.table === "Agent")?.publicKey;
        expect(typeof agentKey).toBe("string");
        expect(resumed.ops.find((op) => op.operation === "insertAgent")?.publicKey).toBe(agentKey);
        // No provisioning, though the shell still holds the cluster variables.
        expect(resumed.ops.filter((op) => PROVISIONING_OPERATIONS.includes(op.operation))).toEqual([]);
        const insert = resumed.ops.find((op) => op.operation === "insertAgent");
        expect(insert?.authorization).toBe(`Basic ${Buffer.from(`${principal.username}:${principal.password}`).toString("base64")}`);
      }, 60_000);
    }

    test(`remote-init:refused-insert-prints-no-recovery (${name} administrator)`, () => {
      const home = tempDir(`irh-refused-${name}-`);
      const result = refuse(home, principal, "http-refusal");
      const out = result.stdout + result.stderr;
      expect(result.status, out).toBe(1);
      expect(out).toContain("Operations API insert failed (400)");
      expect(out).not.toContain("Fabric provisioning may already have completed");
      expect(out).not.toContain(RECOVERY_PREFIX.trim());
    }, 60_000);
  }

  // An insert attempt that timed out, before an answer or while its success
  // body was read, may have landed, so a failed retry leaves the registration
  // unknown and init prints the recovery. Init lists the individual attempts
  // when at least one received a response; otherwise it reports that the
  // insert got no answer. A confirmed retry registers.
  const attemptOutcome: Record<string, string> = {
    "exhausted-timeout": "timed out before an answer",
    "stalled-body": "returned HTTP 200, whose body did not arrive in time",
    "http-refusal": "was refused with HTTP 400",
    "http-401": "was refused with HTTP 401",
    "http-500": "was refused with HTTP 500",
    "lost-transport": "failed before an answer",
  };
  const retryPlans: Array<readonly [Answer, Answer]> = [
    ...(["http-refusal", "http-401", "http-500", "lost-transport", "confirmed"] as const).map((r) => ["exhausted-timeout", r] as const),
    ...(["http-refusal", "http-401", "http-500", "lost-transport", "exhausted-timeout", "confirmed"] as const).map((r) => ["stalled-body", r] as const),
  ];
  for (const { name, principal } of outcomes) {
    for (const plan of retryPlans) {
      test(`remote-init:retry-outcome (${name} administrator, ${plan[0]} then ${plan[1]})`, () => {
        const home = tempDir(`irh-retry-${name}-`);
        const result = refuse(home, principal, plan);
        const out = result.stdout + result.stderr;
        expect(result.ops.filter((op) => op.operation === "insert" && op.table === "Agent")).toHaveLength(2);
        if (plan[1] === "confirmed") {
          expect(result.status, out).toBe(0);
          expect(result.stdout).toContain(`Agent '${agentId}' registered on remote instance ✓`);
          expect(out).not.toContain("Fabric provisioning may already have completed");
          return;
        }
        expect(result.status, out).toBe(1);
        const answered = plan[0] === "stalled-body" || plan[1].startsWith("http-");
        expect(result.stderr).toContain(answered
          ? `Error: the registration of agent '${agentId}' is unknown: its operations API insert was inconclusive ` +
            `(attempt 1 ${attemptOutcome[plan[0]]}; attempt 2 ${attemptOutcome[plan[1]]}), so it may have landed.\n`
          : `Error: the registration of agent '${agentId}' is unknown: its operations API insert got no answer, so it may have landed.\n`);
        expect(result.stderr).toContain("  Fabric provisioning may already have completed");
        expect(result.stderr).toContain(`${RECOVERY_PREFIX}--target https://hub.invalid:9926 --ops-target https://hub.invalid:9925 --agent-id ${agentId} `);
        expect(out).not.toContain("registered on remote instance");
        expect(result.ops.some((op) => op.operation === "search_by_id")).toBe(false);
      }, 60_000);
    }
  }

  // Endpoints the guard refuses for --admin-pass-file, with the endpoint
  // correction init prints for them.
  const ineligible = [
    { name: "split-host https", baseUrl: "https://hub.invalid:9926", opsUrl: "https://ops.invalid:9925",
      remedy: "Point the ops endpoint at the HTTP endpoint's host." },
    { name: "non-loopback http", baseUrl: "http://hub.invalid:9926", opsUrl: "http://hub.invalid:9925",
      remedy: "Use the instance's https URLs, or its loopback endpoints from the instance's own host." },
  ];
  for (const endpoints of ineligible) {
    for (const { name, principal } of outcomes) {
      for (const answer of answers) {
        test(`remote-init:recovery-endpoint-remedy (${endpoints.name}, ${name} administrator, ${answer} insert)`, () => {
          const home = tempDir(`irh-remedy-${name}-`);
          const result = refuse(home, principal, answer, endpoints);
          const err = result.stderr;
          expect(result.status, result.stdout + err).toBe(1);
          expect(err).toContain("Fabric provisioning may already have completed");
          expect(err).toContain(`  No resume command is printed: flair would refuse to send the --admin-pass-file password to ${endpoints.baseUrl} (ops ${endpoints.opsUrl}): `);
          expect(err).toContain(`  Do not repeat provisioning. ${endpoints.remedy}\n`);
          // The resume it describes: the existing instance, --force, this run's
          // agent, keys and --remote setting, and the selected administrator's
          // own password file.
          const quotedKeysDir = `'${join(home, "agent")}'\\''s keys'`;
          const passwordFile = principal.created
            ? join(home, ".tps", "secrets", "flair-fabric-hdb")
            : `naming a file (mode 0600) holding the password of cluster administrator '${principal.username}' itself, not a saved Flair administrator password`;
          expect(err).toContain(`  After correcting the endpoints, resume against the existing instance: run flair init with --target and --ops-target naming them, --force, ` +
            `the same --agent-id ${agentId}, --keys-dir ${quotedKeysDir} and no --remote as this run, --admin-user ${principal.username} and --admin-pass-file ${passwordFile}.\n`);
          expect(err).toContain("  Omit --cluster-admin-user, --cluster-admin-pass and --flair-admin-pass, and unset FLAIR_CLUSTER_ADMIN_USER and FLAIR_CLUSTER_ADMIN_PASS.");
          // No instruction to run the provisioning command again, and no runnable command.
          expect(err).not.toContain("run this command");
          expect(err).not.toContain("rerun the same init command");
          expect(err).not.toContain(RECOVERY_PREFIX.trim());
          expect(err).not.toContain("flair init --");
          expect(err).not.toContain("cluster_admin_password_file");
        }, 60_000);
      }
    }
  }

  // A run whose own --admin-pass-file or --admin-pass gave the password
  // provisioning selected: the stored read is refused for these endpoints
  // with the guard's generic remedy, which init leaves out of its first error.
  for (const explicit of ["--admin-pass-file", "--admin-pass"] as const) {
    for (const endpoints of ineligible) {
      for (const { name, principal } of outcomes) {
        for (const answer of ["duplicate", "stalled-body"] as const) {
          test(`remote-init:recovery-endpoint-remedy-explicit-flag (${explicit}, ${endpoints.name}, ${name} administrator, ${answer} insert)`, () => {
            const home = tempDir(`irh-flag-${name}-`);
            const result = refuse(home, principal, answer, endpoints, explicit);
            const err = result.stderr;
            expect(result.status, result.stdout + err).toBe(1);
            expect(err).toContain(`Error: agent '${agentId}' was not confirmed as inserted, and its stored row could not be read; the seed was refused.\n`);
            expect(err).not.toContain("re-run this command");
            expect(err).not.toContain("run this command");
            expect(err).toContain(`  Do not repeat provisioning. ${endpoints.remedy}\n`);
            expect(err).not.toContain(RECOVERY_PREFIX.trim());
          }, 60_000);
        }
      }
    }
  }

  /** The recovery lines when a resume command is printed, as unverifiedRegistrationRecovery words them. */
  function resumeLines(home: string, principal: Principal, endpoints: { baseUrl: string; opsUrl: string }, remote = false): string[] {
    const saved = join(home, ".tps", "secrets", "flair-fabric-hdb");
    const quotedKeysDir = `'${join(home, "agent")}'\\''s keys'`;
    return [
      principal.created
        ? `  Fabric provisioning may already have completed: this run created or updated the administrator '${principal.username}', whose password is saved at ${saved}.`
        : `  Fabric provisioning may already have completed: this run reused the super_user cluster administrator '${principal.username}'.`,
      ...(principal.created ? [] : [`  Set the shell variable cluster_admin_password_file to the path of a file (mode 0600) holding the password of cluster administrator '${principal.username}' itself, not a saved Flair administrator password.`]),
      "  Resume against the existing instance, without provisioning:",
      `${RECOVERY_PREFIX}--target ${endpoints.baseUrl} --ops-target ${endpoints.opsUrl} --agent-id ${agentId} --keys-dir ${quotedKeysDir}${remote ? " --remote" : ""} ` +
        `--force --admin-user ${principal.username} --admin-pass-file ${principal.created ? saved : '"${cluster_admin_password_file:?set the password file path}"'}`,
      "  Omit --cluster-admin-user, --cluster-admin-pass and --flair-admin-pass, and unset FLAIR_CLUSTER_ADMIN_USER and FLAIR_CLUSTER_ADMIN_PASS.",
    ];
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

  const NO_PROXY_ENV = { HTTP_PROXY: "", http_proxy: "", HTTPS_PROXY: "", https_proxy: "", ALL_PROXY: "", all_proxy: "" };
  const unconfirmedLine = `Error: agent '${agentId}' was not confirmed as inserted, and its stored row could not be read; the seed was refused.`;
  const correctFirst = "  Correct that before resuming: if verification is needed again, the same check applies.";

  // The guard refuses the provisioning run's stored-row read: init names the
  // refusal's reason, never its remedy (which would run init again), and when
  // the refusal came while sending, what to correct before resuming. The
  // whole stderr is checked, and the refused read is never sent.
  for (const { name, principal } of outcomes) {
    test(`remote-init:refused-read-stderr (provisioned credential, ${name} administrator)`, () => {
      const home = tempDir(`irh-read-prov-${name}-`);
      const endpoints = { baseUrl: "https://hub.invalid:9926", opsUrl: "https://hub.invalid:9925" };
      const result = refuse(home, principal, "duplicate", endpoints);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      const source = principal.created
        ? `administrator '${principal.username}' (~/.tps/secrets/flair-fabric-hdb)`
        : `cluster administrator '${principal.username}' (a file holding its own password)`;
      expect(result.stderr).toBe([
        unconfirmedLine,
        `  That read was refused before it was sent: the admin credential from ${source} was not supplied through --admin-pass or --admin-pass-file, and https://hub.invalid:9926 is not a loopback address.`,
        ...resumeLines(home, principal, endpoints),
      ].join("\n") + "\n");
      expect(result.ops.some((op) => op.operation === "search_by_id")).toBe(false);
    }, 60_000);

    test(`remote-init:refused-read-stderr (proxy variable, ${name} administrator)`, async () => {
      const home = tempDir(`irh-read-proxy-${name}-`);
      const [httpPort, opsPort] = await unheldLoopbackPorts();
      const endpoints = { baseUrl: `http://127.0.0.1:${httpPort}`, opsUrl: `http://127.0.0.1:${opsPort}` };
      const result = refuse(home, principal, "duplicate", endpoints, undefined, { env: { ...NO_PROXY_ENV, HTTP_PROXY: "http://proxy.invalid:3128" } });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toBe([
        unconfirmedLine,
        "  That read was refused before it was sent: this command's environment sets HTTP_PROXY, so fetch may send the request through a proxy.",
        correctFirst,
        ...resumeLines(home, principal, endpoints),
      ].join("\n") + "\n");
      expect(result.ops.some((op) => op.operation === "search_by_id")).toBe(false);
    }, 60_000);

    test(`remote-init:refused-read-stderr (listener check, ${name} administrator)`, async () => {
      const home = tempDir(`irh-read-listener-${name}-`);
      const [httpPort, opsPort] = await unheldLoopbackPorts();
      const endpoints = { baseUrl: `http://127.0.0.1:${httpPort}`, opsUrl: `http://127.0.0.1:${opsPort}` };
      const result = refuse(home, principal, "duplicate", endpoints, undefined, { env: NO_PROXY_ENV });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toBe([
        unconfirmedLine,
        `  That read was refused before it was sent: HTTP port ${httpPort} has no listening process this CLI can see.`,
        correctFirst,
        ...resumeLines(home, principal, endpoints),
      ].join("\n") + "\n");
      expect(result.ops.some((op) => op.operation === "search_by_id")).toBe(false);
    }, 60_000);
  }

  const hub = { baseUrl: "https://hub.invalid:9926", opsUrl: "https://hub.invalid:9925" };
  const registered = `Agent '${agentId}' registered on remote instance`;
  const sourceOf = (principal: Principal) => principal.created
    ? `administrator '${principal.username}' (~/.tps/secrets/flair-fabric-hdb)`
    : `cluster administrator '${principal.username}' (a file holding its own password)`;
  const provisionedRefusal = (principal: Principal) =>
    `  That read was refused before it was sent: the admin credential from ${sourceOf(principal)} was not supplied through --admin-pass or --admin-pass-file, and https://hub.invalid:9926 is not a loopback address.`;

  // A hub run (--remote): the printed resume command keeps --remote, and the
  // endpoint correction names it as this run's setting.
  for (const { name, principal } of outcomes) {
    test(`remote-init:recovery-keeps-remote (resume command, ${name} administrator)`, () => {
      const home = tempDir(`irh-remote-${name}-`);
      const result = refuse(home, principal, "duplicate", hub, undefined, { remote: true });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toBe([unconfirmedLine, provisionedRefusal(principal), ...resumeLines(home, principal, hub, true)].join("\n") + "\n");
      expect(result.stdout + result.stderr).not.toContain(registered);
    }, 60_000);

    test(`remote-init:recovery-keeps-remote (endpoint correction, ${name} administrator)`, () => {
      const home = tempDir(`irh-remote-fix-${name}-`);
      const result = refuse(home, principal, "duplicate", { baseUrl: "https://hub.invalid:9926", opsUrl: "https://ops.invalid:9925" }, undefined, { remote: true });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      const quotedKeysDir = `'${join(home, "agent")}'\\''s keys'`;
      expect(result.stderr).toContain(`the same --agent-id ${agentId}, --keys-dir ${quotedKeysDir} and --remote as this run, --admin-user ${principal.username} and --admin-pass-file `);
      expect(result.stderr).not.toContain("no --remote");
      expect(result.stdout + result.stderr).not.toContain(registered);
    }, 60_000);
  }

  // A reused super_user that happens to be named admin keeps its own password
  // file: the saved Flair password is only for an administrator this run
  // created or updated. The printed command resumes as it.
  test("remote-init:recovery-reused-admin-named-admin", () => {
    const principal = { username: "admin", password: "reused-admin-pass", created: false };
    const home = tempDir("irh-reused-admin-");
    const refused = refuse(home, principal, "duplicate");
    expect(refused.status, refused.stdout + refused.stderr).toBe(1);
    expect(refused.stderr).toBe([unconfirmedLine, provisionedRefusal(principal), ...resumeLines(home, principal, hub)].join("\n") + "\n");
    expect(refused.stdout + refused.stderr).not.toContain(registered);
    const passwordFile = join(home, "admin's own password");
    writeFileSync(passwordFile, principal.password, { mode: 0o600 });
    const printed = refused.stderr.split("\n").find((line) => line.includes(" flair init --target "))!.trim();
    const resumed = resume(home, printed, principal, passwordFile);
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    expect(resumed.ops.filter((op) => PROVISIONING_OPERATIONS.includes(op.operation))).toEqual([]);
    expect(resumed.ops.find((op) => op.operation === "insertAgent")?.authorization).toBe(`Basic ${Buffer.from("admin:reused-admin-pass").toString("base64")}`);
  }, 60_000);

  // The recovery is several lines written just before init exits. Under node
  // with stderr held until the next turn of the event loop, all of it arrives
  // only because init waits for stderr before exiting.
  for (const { name, principal } of outcomes) {
    test(`remote-init:recovery-reaches-held-stderr (${name} administrator)`, () => {
      ensureCliBuild();
      const home = tempDir(`irh-held-${name}-`);
      const result = refuse(home, principal, "duplicate", hub, undefined, { heldStderrUnderNode: true });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toBe([unconfirmedLine, provisionedRefusal(principal), ...resumeLines(home, principal, hub)].join("\n") + "\n");
      expect(result.stdout + result.stderr).not.toContain(registered);
    }, 180_000);
  }

  // With the run's own --admin-pass-file or --admin-pass giving the password
  // provisioning selected, the flag names it, so the guard sends the read
  // with that credential; a 500 answer leaves the registration unverified,
  // so the recovery follows. A stored kind that may not act is a definite
  // answer: no recovery.
  const basicOf = (principal: Principal) => `Basic ${Buffer.from(`${principal.username}:${principal.password}`).toString("base64")}`;
  for (const { name, principal } of outcomes) {
    for (const flag of ["--admin-pass-file", "--admin-pass"] as const) {
      test(`remote-init:recovery-after-failed-read (${flag}, ${name} administrator)`, () => {
        const home = tempDir(`irh-read500-${name}-`);
        const result = refuse(home, principal, "duplicate", hub, flag, { read: "http-500" });
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toBe([
          `Notice: this command sends the admin credential given with ${flag} to https://hub.invalid:9925, which is not a loopback address.`,
          `Error: agent '${agentId}' was not confirmed as inserted, and reading its stored row failed (500); the seed was refused.`,
          ...resumeLines(home, principal, hub),
        ].join("\n") + "\n");
        expect(result.ops.filter((op) => op.operation === "search_by_id").map((op) => op.authorization)).toEqual([basicOf(principal)]);
        expect(result.stdout + result.stderr).not.toContain(registered);
      }, 60_000);
    }

    // A stored-row read that answers no rows, a body that is not JSON or
    // another id's row, or that fails before a response or while its body is
    // read, is not a definite answer: the registration is unverified and the
    // recovery follows, after one authenticated read.
    const notOneRow = `agent '${agentId}' was not confirmed as inserted, and the stored-row read did not answer exactly one row for it; the seed was refused.`;
    const unanswered = {
      empty: notOneRow,
      malformed: notOneRow,
      "wrong-id": notOneRow,
      transport: `agent '${agentId}' was not confirmed as inserted, and its stored row could not be read (fetch failed); the seed was refused.`,
      unreadable: `agent '${agentId}' was not confirmed as inserted, and its stored row could not be read (body stream broke off); the seed was refused.`,
    } as const;
    for (const read of Object.keys(unanswered) as Array<keyof typeof unanswered>) {
      test(`remote-init:recovery-after-unanswered-read (${read}, ${name} administrator)`, () => {
        const home = tempDir(`irh-read-${read}-${name}-`);
        const result = refuse(home, principal, "duplicate", hub, "--admin-pass-file", { read });
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toBe([
          "Notice: this command sends the admin credential given with --admin-pass-file to https://hub.invalid:9925, which is not a loopback address.",
          `Error: ${unanswered[read]}`,
          ...resumeLines(home, principal, hub),
        ].join("\n") + "\n");
        expect(result.ops.filter((op) => op.operation === "search_by_id").map((op) => op.authorization)).toEqual([basicOf(principal)]);
        expect(result.stdout + result.stderr).not.toContain(registered);
      }, 60_000);
    }

    test(`remote-init:stored-kind-refusal-prints-no-recovery (${name} administrator)`, () => {
      const home = tempDir(`irh-surface-${name}-`);
      const result = refuse(home, principal, "duplicate", hub, "--admin-pass-file", { read: "surface" });
      const out = result.stdout + result.stderr;
      expect(result.status, out).toBe(1);
      expect(result.stderr).toContain(`agent '${agentId}' already exists with a stored kind that may not act (surface_principal_dormant), so the seed was refused.`);
      expect(out).not.toContain("Fabric provisioning may already have completed");
      expect(out).not.toContain(RECOVERY_PREFIX.trim());
      expect(out).not.toContain(registered);
    }, 60_000);
  }
});
