import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI = pathToFileURL(join(import.meta.dir, "../../src/cli.ts")).href;

/** `flair init --target <hub> --remote --agent-id` against an in-memory ops API. */
function runRemoteInit(home: string, options: { observeFirstWrite?: string; umaskZero?: boolean; operatorAgentRow?: boolean; stage?: string; failure?: string } = {}) {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(FLAIR_|HARPER_|HDB_|FABRIC_|TPS_TEST_ROOT$|ROOTPATH$)/.test(key),
  ));
  Object.assign(env, { HOME: home, USERPROFILE: home, NO_COLOR: "1" });
  const args = ["init", "--target", "https://hub.invalid:9926", "--ops-target", "https://hub.invalid:9925",
    "--remote", "--force", "--admin-pass", "fixture-admin-pass", "--agent-id", "hub-first",
    "--keys-dir", join(home, "keys"), "--no-mcp", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md"];
  const script = `
    ${options.umaskZero ? "process.umask(0);" : ""}
    const { appendFileSync, fstatSync } = await import("node:fs");
    ${options.observeFirstWrite
      ? `const keyFile = await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../src/lib/agent-key-file.js")).href)});
    keyFile.setAgentKeyFileTestHooks({ beforeFirstWrite: (fd) => appendFileSync(${JSON.stringify(options.observeFirstWrite)}, String(fstatSync(fd).mode & 0o777) + "\\n") });`
      : ""}
    const log = ${JSON.stringify(join(home, "ops.jsonl"))};
    const operatorAgentRow = ${JSON.stringify(options.operatorAgentRow ?? false)};
    const stage = ${JSON.stringify(options.stage ?? "")};
    const failure = ${JSON.stringify(options.failure ?? "")};
    const rows = new Map();
    let instances = [];
    const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (!init?.body) appendFileSync(log, JSON.stringify({ path: url.pathname, method: init?.method ?? "GET" }) + "\\n");
      if (init && typeof init.body === "string" && init.body.startsWith("{")) {
        const body = JSON.parse(init.body);
        appendFileSync(log, JSON.stringify({ ...body, path: url.pathname, method: init.method }) + "\\n");
        if (url.pathname === "/AgentAdminMutation" && init.method === "POST") {
          if (body.op === stage) {
            if (failure === "lost") throw new Error("connection lost");
            if (failure === "busy") return json({ error: "agent_busy" }, 503);
            if (failure === "populated") return json({ error: "bootstrap_roster_not_empty" }, 409);
            if (stage === "prepare") return json({ ...body, protocol: 2, mode: "bootstrap", version: null });
            return json({ op: body.op });
          }
          if (body.op === "prepare" && body.for === "bootstrap") return json({ ...body, mode: "bootstrap", protocol: 1, version: null });
          if (body.op !== "insertAgent" || body.mode !== "bootstrap") return json({}, 400);
          const now = new Date().toISOString();
          return json({ op: body.op, effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [],
            stored: { id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent", status: "active",
              admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey, createdAt: now, updatedAt: now,
              originatorInstanceId: instances[0].id } });
        }
        if (init.method === "PUT") { rows.set(url.pathname, { id: decodeURIComponent(url.pathname.split("/").pop()), ...body }); return json({}); }
        if (body.operation) {
          if (body.operation === "sql") return json(instances);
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
    expect(ops.indexOf(instanceInsert)).toBeGreaterThan(0);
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
