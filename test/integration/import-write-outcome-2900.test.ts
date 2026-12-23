/**
 * import-write-outcome-2900.test.ts — `flair import` counts a row as imported
 * only when its write returned 2xx, against a REAL Harper and the REAL built CLI.
 *
 * One accepted and one refused row (a Soul write the policy refuses and a Memory
 * write with an invalid durability) must give 1 imported / 1 failed, a per-row
 * line naming the id, HTTP status and server error name, and a non-zero exit.
 * An all-accepted file exits zero with the same counts as before the fix.
 *
 * Build prerequisite: `bun run build:cli` (this file exits in beforeAll if
 * dist/cli.js is absent).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";
import { nodeBin } from "../helpers/node-runtime";
import { tempDir } from "../helpers/temp-dir";
import { HARPER_START_BUDGET_MS, HARPER_STOP_BUDGET_MS, startHarper, stopHarper, type HarperInstance } from "../helpers/harper-lifecycle";
import { harperShapedFronts, startHarperShapedFront, type RecordedRequest } from "../helpers/harper-shaped-instance";

const CLI = join(process.cwd(), "dist", "cli.js");
const CREATED_AT = "2026-10-01T00:00:00.000Z";

let harper: HarperInstance;
let running: HarperInstance | undefined;

interface RunResult { code: number | null; stdout: string; stderr: string }

function assertOwnInstance(h: HarperInstance): void {
  for (const u of [new URL(h.httpURL), new URL(h.opsURL)]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (!h.process?.pid || !h.installDir.startsWith(tmpdir())) throw new Error("refusing to run: not an instance this test started");
}

/** Run the built CLI with a throwaway HOME and no ambient Flair settings. */
function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): Promise<RunResult> {
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key)));
  const env = { ...ambient, HOME: home, USERPROFILE: home, NO_COLOR: "1", ...extraEnv } as Record<string, string>;
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin({ env }), [CLI, ...args], { env, timeout: 90_000 });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal !== null) reject(new Error(`flair ${args[0]} ended by ${signal}: ${stdout}${stderr}`));
      else resolve({ code, stdout, stderr });
    });
  });
}

const adminAuth = () => `Basic ${btoa(`${harper.admin.username}:${harper.admin.password}`)}`;

interface FakeReply { status: number; body: string }

// flair#3232: import's admin-password requests go through the credential
// guard, which proves a local destination from the OS listener table. A test's
// own REST target sits behind a Harper-shaped front (HTTP and ops ports held
// by one Harper-shaped process) that relays its HTTP port to the target and its
// ops port to this test's Harper, unchanged.
const fronts = harperShapedFronts();
afterEach(async () => {
  await fronts.stopAll();
});

/** A Harper-shaped front for the local REST target on `port`: the base URL and ops URL to give import. */
const frontFor = (port: number) => fronts.pair(`http://127.0.0.1:${port}`, harper.opsURL);

function creationCommandAnswer(raw: string): FakeReply {
  const command = JSON.parse(raw) as Record<string, any>;
  const now = new Date().toISOString();
  if (command.op === "prepare" && command.for === "agentAdd") {
    return {
      status: 200,
      body: JSON.stringify({ op: "prepare", for: command.for, id: command.id, protocol: 1, mode: "ordinary", version: null }),
    };
  }
  if (command.op !== "insertAgent" || command.mode !== "ordinary") return { status: 400, body: "{}" };
  return {
    status: 200,
    body: JSON.stringify({
      op: "insertAgent", effect: "inserted", inserted_hashes: [command.id], skipped_hashes: [],
      stored: {
        id: command.id, name: command.id, displayName: command.id, type: "agent", kind: "agent",
        status: "active", admin: false, defaultTrustTier: "unverified", publicKey: command.publicKey,
        createdAt: now, updatedAt: now, originatorInstanceId: null,
      },
    }),
  };
}

async function withFakeRest(
  reply: (path: string) => FakeReply,
  run: (url: string, opsUrl: string) => Promise<RunResult>,
  create: (raw: string) => FakeReply | Promise<FakeReply> = creationCommandAnswer,
): Promise<RunResult> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk.toString(); });
    req.on("end", async () => {
      seen.push(req.url ?? "");
      const answer = req.url === "/AgentAdminMutation"
        ? await create(raw)
        : reply(req.url ?? "");
      res.writeHead(answer.status, { "Content-Type": "application/json" });
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  try {
    const { url, opsUrl } = await frontFor(address.port);
    return await run(url, opsUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(seen.length).toBeGreaterThan(0);
  }
}

async function op(body: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: adminAuth() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  expect(res.status, `ops ${body.operation}`).toBe(200);
  return res.json();
}

const soulRow = async (id: string): Promise<any> =>
  (await op({ operation: "search_by_id", database: "flair", table: "Soul", ids: [id], get_attributes: ["*"] }))[0];
const memoryRow = async (id: string): Promise<any> =>
  (await op({ operation: "search_by_id", database: "flair", table: "Memory", ids: [id], get_attributes: ["*"] }))[0];
const agentRow = async (id: string): Promise<any> =>
  (await op({ operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["*"] }))[0];

function writeExport(name: string, data: Record<string, unknown>): string {
  const path = join(tempDir("flair-2900-export-"), name);
  writeFileSync(path, JSON.stringify({
    version: 1,
    type: "agent-export",
    exportedAt: CREATED_AT,
    source: harper.httpURL,
    memories: [],
    souls: [],
    grants: [],
    ...data,
  }));
  return path;
}

function importFile(
  exportPath: string,
  home: string,
  extraEnv: Record<string, string> = {},
  restUrl: string = harper.httpURL,
  opsUrl: string = harper.opsURL,
): Promise<RunResult> {
  return runCli([
    "import", exportPath, "--url", restUrl, "--ops-target", opsUrl, "--keys-dir", join(home, "keys"),
  ], home, { FLAIR_ADMIN_PASS: harper.admin.password, ...extraEnv });
}

beforeAll(async () => {
  if (!existsSync(CLI)) {
    throw new Error("dist/cli.js is missing: run `bun run build:cli` before this file");
  }
  if (process.env.HARPER_HTTP_URL) throw new Error("requires an isolated Harper; unset HARPER_HTTP_URL");
  harper = await startHarper();
  running = harper;
  assertOwnInstance(harper);
}, HARPER_START_BUDGET_MS);

afterAll(async () => {
  if (running) await stopHarper(running);
}, HARPER_STOP_BUDGET_MS);

describe("flair import counts a row as imported only on a 2xx write (#2900)", () => {
  for (const mode of ["bootstrap", "ordinary"]) {
    test(`import retains ${mode} when the real roster changes after prepare`, async () => {
      const id = `import-transition-${mode}`;
      const owner = "transition-owner";
      const path = writeExport("transition.json", { agent: { id } });
      const home = tempDir("flair-2900-home-");
      const populate = () => op({ operation: "insert", database: "flair", table: "Agent", records: [{
        id: owner, name: owner, publicKey: Buffer.from(nacl.sign.keyPair().publicKey).toString("base64url"), createdAt: CREATED_AT,
      }] });
      const clear = () => op({ operation: "delete", database: "flair", table: "Agent", ids: [owner] });
      const sent: string[] = [];
      try {
        if (mode === "ordinary") await populate();
        const result = await withFakeRest(
          () => ({ status: 400, body: "{}" }),
          (url, opsUrl) => importFile(path, home, {}, url, opsUrl),
          async raw => {
            const command = JSON.parse(raw);
            sent.push(command.op, command.for ?? command.mode);
            const res = await fetch(`${harper.httpURL}/AgentAdminMutation`, {
              method: "POST", headers: { "Content-Type": "application/json", Authorization: adminAuth() },
              body: raw, signal: AbortSignal.timeout(15_000),
            });
            const body = await res.text();
            if (command.op === "prepare") await (mode === "bootstrap" ? populate() : clear());
            return { status: res.status, body };
          },
        );
        expect(sent, result.stderr).toEqual(["prepare", "agentAdd", "insertAgent", mode]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(mode === "bootstrap" ? "bootstrap_roster_not_empty" : "stored_row_changed");
        expect(result.stdout).not.toContain("Agent registered");
        expect(await agentRow(id)).toBeUndefined();
      } finally {
        if (await agentRow(owner)) await clear();
      }
    }, 180_000);
  }

  test("Soul: one accepted and one refused row -> 1 imported / 1 failed, named, exit 1", async () => {
    const agent = "import-outcome-soul-a";
    const home = tempDir("flair-2900-home-");
    const acceptedId = `${agent}:identity`;
    const refusedId = `${agent}:refused`;
    const exportPath = writeExport("soul-outcome.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [
        { id: acceptedId, agentId: agent, key: "identity", value: "accepted soul", durability: "permanent", createdAt: CREATED_AT },
        { id: refusedId, key: "refused", value: "a soul write the policy refuses", durability: "permanent", createdAt: CREATED_AT },
      ],
    });

    const result = await importFile(exportPath, home);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`Soul ${refusedId} failed: HTTP 403 soul_owner_required`);
    expect(result.stdout).toMatch(/Souls\s+1\/2/);
    expect(result.stdout).toMatch(/Failed\s+1/);
    expect(await soulRow(acceptedId)).toMatchObject({ agentId: agent, value: "accepted soul" });
    expect(await soulRow(refusedId)).toBeUndefined();
  }, 300_000);

  test("Memory: one accepted and one refused row -> 1 imported / 1 failed, named, exit 1", async () => {
    const agent = "import-outcome-memory-a";
    const home = tempDir("flair-2900-home-");
    const acceptedId = `${agent}:mem-ok`;
    const refusedId = `${agent}:mem-refused`;
    const exportPath = writeExport("memory-outcome.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      memories: [
        { id: acceptedId, agentId: agent, content: "an accepted memory", visibility: "private", durability: "standard", createdAt: CREATED_AT },
        { id: refusedId, agentId: agent, content: "a memory write the policy refuses", visibility: "private", durability: "bogus", createdAt: CREATED_AT },
      ],
    });

    const result = await importFile(exportPath, home);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`Memory ${refusedId} failed: HTTP 400 invalid_durability`);
    expect(result.stdout).toMatch(/Memories\s+1\/2/);
    expect(result.stdout).toMatch(/Failed\s+1/);
    expect(await memoryRow(acceptedId)).toMatchObject({ agentId: agent, content: "an accepted memory" });
    expect(await memoryRow(refusedId)).toBeUndefined();
  }, 300_000);

  test("an unknown write outcome is reported and exits 3", async () => {
    const agent = "import-outcome-unknown-a";
    const home = tempDir("flair-2900-home-");
    const soulId = `${agent}:identity`;
    const exportPath = writeExport("unknown-outcome.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "identity", value: "a soul write with no response", durability: "permanent", createdAt: CREATED_AT }],
    });

    // A REST target that accepts the PUT and never answers: the write may or
    // may not have taken effect, which is the unknown outcome, not a failure.
    const stalls = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk.toString(); });
      req.on("end", () => {
        if (req.url !== "/AgentAdminMutation") return; // the row write stalls
        const answer = creationCommandAnswer(raw);
        res.writeHead(answer.status, { "Content-Type": "application/json" });
        res.end(answer.body);
      });
    });
    await new Promise<void>((resolve) => stalls.listen(0, "127.0.0.1", () => resolve()));
    const address = stalls.address() as AddressInfo;
    let result: RunResult;
    try {
      const { url, opsUrl } = await frontFor(address.port);
      result = await importFile(exportPath, home, { FLAIR_REQUEST_TIMEOUT_MS: "1000" }, url, opsUrl);
    } finally {
      stalls.closeAllConnections();
      await new Promise<void>((resolve) => stalls.close(() => resolve()));
    }

    expect(result.code, `${result.stdout}${result.stderr}`).toBe(3);
    expect(result.stderr).toContain(`Soul ${soulId} unknown:`);
    expect(result.stderr).toContain("may or may not have taken effect");
    expect(result.stdout).toMatch(/Souls\s+0\/1/);
    expect(result.stdout).toMatch(/Unknown\s+1/);
    expect(result.stdout).not.toMatch(/Failed/);
  }, 300_000);

  test("an all-accepted file exits 0 and keeps the existing counts", async () => {
    const agent = "import-outcome-accepted-a";
    const home = tempDir("flair-2900-home-");
    const soulId = `${agent}:identity`;
    const memId = `${agent}:mem-ok`;
    const exportPath = writeExport("all-accepted.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "identity", value: "accepted soul", durability: "permanent", createdAt: CREATED_AT }],
      memories: [{ id: memId, agentId: agent, content: "an accepted memory", visibility: "private", durability: "standard", createdAt: CREATED_AT }],
    });

    const result = await importFile(exportPath, home);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/Souls\s+1\/1/);
    expect(result.stdout).toMatch(/Memories\s+1\/1/);
    expect(result.stdout).not.toMatch(/Failed/);
    expect(result.stderr).toBe("");
    expect(await soulRow(soulId)).toMatchObject({ agentId: agent, value: "accepted soul" });
    expect(await memoryRow(memId)).toMatchObject({ agentId: agent, content: "an accepted memory" });
  }, 300_000);

  test("with FLAIR_DEBUG set, a refusal body echoing the row value is not printed", async () => {
    const agent = "import-outcome-debug-a";
    const home = tempDir("flair-2900-home-");
    const soulId = `${agent}:refused-debug`;
    const rowValue = "row-value-debug-xyz";
    const credentialShape = "sk_live_debug123456";
    const exportPath = writeExport("debug-refusal.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "refused-debug", value: rowValue, durability: "permanent", createdAt: CREATED_AT }],
    });

    const result = await withFakeRest(
      () => ({ status: 403, body: JSON.stringify({ error: `refused for ${rowValue} with key ${credentialShape}` }) }),
      (url, opsUrl) => importFile(exportPath, home, { FLAIR_DEBUG: "1" }, url, opsUrl),
    );

    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`Soul ${soulId} failed: HTTP 403`);
    // The debug line still reports the status; only its body is withheld.
    expect(result.stderr).toContain(`[flair] PUT /Soul/`);
    expect(result.stderr).toContain("answered HTTP 403");
    expect(result.stdout + result.stderr).not.toContain(rowValue);
    expect(result.stdout + result.stderr).not.toContain(credentialShape);
  }, 300_000);

  test("an unrecognised refusal body is not displayed; a recognised name still is", async () => {
    const agent = "import-outcome-raw-a";
    const home = tempDir("flair-2900-home-");
    const soulId = `${agent}:refused-raw`;
    const memId = `${agent}:mem-named`;
    const rowValue = "row-value-xyz";
    const credentialShape = "sk_live_abcdef123456";
    const exportPath = writeExport("raw-refusal.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "refused-raw", value: "a soul write", durability: "permanent", createdAt: CREATED_AT }],
      memories: [{ id: memId, agentId: agent, content: "a memory write", visibility: "private", durability: "standard", createdAt: CREATED_AT }],
    });

    const result = await withFakeRest(
      (path) => path.includes("/Soul/")
        ? { status: 403, body: JSON.stringify({ error: `refused for ${rowValue} with key ${credentialShape}` }) }
        : { status: 400, body: JSON.stringify({ error: "invalid_durability" }) },
      (url, opsUrl) => importFile(exportPath, home, {}, url, opsUrl),
    );

    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`Soul ${soulId} failed: HTTP 403`);
    expect(result.stderr).toContain("Memory " + memId + " failed: HTTP 400 invalid_durability");
    expect(result.stdout + result.stderr).not.toContain(rowValue);
    expect(result.stdout + result.stderr).not.toContain(credentialShape);
  }, 300_000);

  test("a refusal with an empty body reports the status and no name", async () => {
    const agent = "import-outcome-empty-a";
    const home = tempDir("flair-2900-home-");
    const soulId = `${agent}:refused-empty`;
    const exportPath = writeExport("empty-refusal.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "refused-empty", value: "a soul write", durability: "permanent", createdAt: CREATED_AT }],
    });

    const result = await withFakeRest(
      () => ({ status: 403, body: "" }),
      (url, opsUrl) => importFile(exportPath, home, {}, url, opsUrl),
    );

    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr.split(/\r?\n/).some(line => line.endsWith(`Soul ${soulId} failed: HTTP 403`))).toBe(true);
  }, 300_000);

  test("a scope-field refusal name on a 500 is a failed row, exit 1", async () => {
    const agent = "import-outcome-500-a";
    const home = tempDir("flair-2900-home-");
    const soulId = `${agent}:refused-500`;
    const exportPath = writeExport("scope-500.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "refused-500", value: "a scoped soul write", scopeTag: "agent:other", durability: "permanent", createdAt: CREATED_AT }],
    });

    const result = await withFakeRest(
      () => ({ status: 500, body: JSON.stringify({ error: "soul_scope_fields_not_writable" }) }),
      (url, opsUrl) => importFile(exportPath, home, {}, url, opsUrl),
    );

    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`Soul ${soulId} failed: HTTP 500 soul_scope_fields_not_writable`);
    expect(result.stdout).not.toMatch(/refused/);
  }, 300_000);

  test("a scope-field refusal name on a 403 for a row without scope fields is a failed row, exit 1", async () => {
    const agent = "import-outcome-403-plain-a";
    const home = tempDir("flair-2900-home-");
    const soulId = `${agent}:refused-plain`;
    const exportPath = writeExport("scope-403-plain.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "refused-plain", value: "a plain soul write", durability: "permanent", createdAt: CREATED_AT }],
    });

    const result = await withFakeRest(
      () => ({ status: 403, body: JSON.stringify({ error: "soul_scope_fields_not_writable" }) }),
      (url, opsUrl) => importFile(exportPath, home, {}, url, opsUrl),
    );

    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(`Soul ${soulId} failed: HTTP 403 soul_scope_fields_not_writable`);
    expect(result.stdout).not.toMatch(/refused/);
  }, 300_000);

  test("the real scoped-row refusal still skips the row", async () => {
    const agent = "import-outcome-scoped-a";
    const home = tempDir("flair-2900-home-");
    const soulId = `${agent}:scoped`;
    const exportPath = writeExport("scoped-skip.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "scoped", value: "a scoped soul write", scopeTag: "agent:other", durability: "permanent", createdAt: CREATED_AT }],
    });

    const result = await importFile(exportPath, home);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`Soul ${soulId} refused: soul_scope_fields_not_writable`);
    expect(result.stdout).toMatch(/Souls\s+0\/1/);
    expect(result.stdout).not.toMatch(/Failed/);
    expect(result.stderr).toBe("");
    expect(await soulRow(soulId)).toBeUndefined();
  }, 300_000);

  test("round-trips a 32-byte seed with high bytes and trailing 0x0a across export and import", async () => {
    const agent = "import-roundtrip-key-a";
    const sourceHome = tempDir("flair-3138-src-home-");
    const sourceKeysDir = join(sourceHome, "keys");
    mkdirSync(sourceKeysDir, { recursive: true, mode: 0o700 });

    const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => (i === 31 ? 0x0a : 0x80 + i)));
    writeFileSync(join(sourceKeysDir, `${agent}.key`), seed, { mode: 0o600 });
    const expectedPubKey = Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(seed)).publicKey).toString("base64url");

    // Seed the agent via import first so it exists on Harper for export.
    const seedExportPath = writeExport("seed-roundtrip.json", {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
    });
    const seedResult = await importFile(seedExportPath, sourceHome, {}, harper.httpURL, harper.opsURL);
    expect(seedResult.code, `${seedResult.stdout}${seedResult.stderr}`).toBe(0);
    expect(await agentRow(agent)).toMatchObject({ id: agent, publicKey: expectedPubKey });

    const exportedPath = join(sourceHome, "roundtrip-export.json");
    const exportResult = await runCli(
      ["export", agent, "--url", harper.httpURL, "--admin-pass", harper.admin.password, "--output", exportedPath, "--include-key", "--keys-dir", sourceKeysDir],
      sourceHome,
    );
    expect(exportResult.code, `${exportResult.stdout}${exportResult.stderr}`).toBe(0);

    await op({ operation: "delete", database: "flair", table: "Agent", ids: [agent] });
    expect(await agentRow(agent)).toBeUndefined();

    const targetHome = tempDir("flair-3138-dst-home-");
    const targetKeysDir = join(targetHome, "keys");
    const restoreResult = await runCli(
      ["import", exportedPath, "--url", harper.httpURL, "--ops-target", harper.opsURL, "--admin-pass", harper.admin.password, "--keys-dir", targetKeysDir],
      targetHome,
    );
    expect(restoreResult.code, `${restoreResult.stdout}${restoreResult.stderr}`).toBe(0);

    const restoredPath = join(targetKeysDir, `${agent}.key`);
    expect(readFileSync(restoredPath)).toEqual(seed);
    expect(statSync(restoredPath).mode & 0o777).toBe(0o600);
    expect(await agentRow(agent)).toMatchObject({ id: agent, publicKey: expectedPubKey });
  }, 300_000);

  test("import accepts existing base64 seed, base64 PKCS8 DER, and PEM key files and refuses a corrupt existing key file", async () => {
    const home = tempDir("flair-3138-existing-home-");
    const keysDir = join(home, "keys");
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });

    const b64Seed = Buffer.alloc(32, 0x7f);
    const pkcs8Pair = generateKeyPairSync("ed25519");
    const pemPair = generateKeyPairSync("ed25519");

    const fixtures: Array<{ label: string; agent: string; contents: string; expectedPubKey: string }> = [
      {
        label: "b64-seed",
        agent: "import-existing-b64-a",
        contents: `${b64Seed.toString("base64")}\n`,
        expectedPubKey: Buffer.from(nacl.sign.keyPair.fromSeed(new Uint8Array(b64Seed)).publicKey).toString("base64url"),
      },
      {
        label: "pkcs8-b64",
        agent: "import-existing-pkcs8-b64-a",
        contents: `${pkcs8Pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")}\n`,
        expectedPubKey: pkcs8Pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64url"),
      },
      {
        label: "pem",
        agent: "import-existing-pem-a",
        contents: pemPair.privateKey.export({ format: "pem", type: "pkcs8" }) as string,
        expectedPubKey: pemPair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64url"),
      },
    ];

    for (const fixture of fixtures) {
      const keyPath = join(keysDir, `${fixture.agent}.key`);
      writeFileSync(keyPath, fixture.contents, { mode: 0o600 });
      const exportPath = writeExport(`existing-${fixture.label}.json`, {
        agent: { id: fixture.agent, name: fixture.agent, role: "agent", createdAt: CREATED_AT },
      });
      const okResult = await runCli(
        ["import", exportPath, "--url", harper.httpURL, "--ops-target", harper.opsURL, "--admin-pass", harper.admin.password, "--keys-dir", keysDir],
        home,
      );
      expect(okResult.code, `${okResult.stdout}${okResult.stderr}`).toBe(0);
      expect(okResult.stdout).toContain(`Using existing key: ${keyPath}`);
      expect((await agentRow(fixture.agent))?.publicKey).toBe(fixture.expectedPubKey);
      expect(readFileSync(keyPath, "utf8")).toBe(fixture.contents);
    }

    const badAgent = "import-existing-bad-a";
    const badKeyPath = join(keysDir, `${badAgent}.key`);
    writeFileSync(badKeyPath, "not-a-valid-key\n", { mode: 0o600 });
    const badExportPath = writeExport("existing-bad.json", {
      agent: { id: badAgent, name: badAgent, role: "agent", createdAt: CREATED_AT },
    });
    const badResult = await runCli(
      ["import", badExportPath, "--url", harper.httpURL, "--ops-target", harper.opsURL, "--admin-pass", harper.admin.password, "--keys-dir", keysDir],
      home,
    );
    expect(badResult.code, `${badResult.stdout}${badResult.stderr}`).toBe(1);
    expect(badResult.stderr).toContain(`Error: existing private key file ${badKeyPath} is not a valid Ed25519 key`);
    expect(readFileSync(badKeyPath, "utf8")).toBe("not-a-valid-key\n");
    expect(await agentRow(badAgent)).toBeUndefined();
  }, 300_000);
});
// flair#2084: import registers an agent principal, so an exported kind
// other than absent or "agent" is refused with exit 1 before any key file is
// prepared and before the command action sends any request; an absent or
// "agent" exported kind registers.
describe("flair#2084 — import accepts only an absent or \"agent\" exported kind", () => {
  const agentRow = async (id: string): Promise<any> =>
    (await op({ operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["*"] }))[0];
  const exportWith = (agent: string, kind?: string) => writeExport(`${agent}.json`, {
    agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT, ...(kind === undefined ? {} : { kind }) },
  });
  /** Import through a front that relays to this Harper and records every REST and operations request. */
  async function importRecorded(path: string, home: string): Promise<{ result: RunResult; requests: RecordedRequest[] }> {
    const front = await startHarperShapedFront(tempDir("flair-2084-import-front-"), harper.httpURL, harper.opsURL);
    try {
      const result = await importFile(path, home, {}, front.url, front.opsUrl);
      return { result, requests: front.requests() };
    } finally {
      await front.stop();
    }
  }

  for (const [name, kind] of [["import:reject-surface-before-keys", "surface"], ["import:reject-human-export", "human"]] as const) {
    test(name, async () => {
      const agent = `import-kind-${kind}-r`;
      const home = tempDir("flair-2084-import-home-");
      const { result, requests } = await importRecorded(exportWith(agent, kind), home);
      expect(requests, "the refused import sent a request").toEqual([]);
      expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
      expect(result.stderr).toContain(`agent '${agent}' was exported with kind "${kind}"`);
      expect(result.stderr).toContain(`importing a human principal's export is not supported. Nothing was imported. \`flair principal add --kind human -- ${agent}\``);
      expect(result.stdout).not.toContain("Importing agent");
      expect(existsSync(join(home, "keys")), "a keys directory was prepared").toBe(false);
      expect(await agentRow(agent), "a refused import registered the agent").toBeUndefined();
    }, 300_000);
  }

  // The printed registration command, run as printed after the connection
  // options, reaches principal add for an id with a leading hyphen.
  test("import:human-advice-registers-leading-hyphen-id", async () => {
    const agent = "-import-human-advice";
    const home = tempDir("flair-2084-import-home-");
    const refused = await importFile(exportWith(agent, "human"), home);
    expect(refused.code, `${refused.stdout}${refused.stderr}`).toBe(1);
    const printed = refused.stderr.match(/`(flair principal add [^`]+)`/)?.[1] ?? "";
    const words = printed.split(" ");
    expect(words.slice(0, 3)).toEqual(["flair", "principal", "add"]);
    const connection = ["--port", new URL(harper.httpURL).port, "--ops-port", new URL(harper.opsURL).port, "--keys-dir", join(home, "keys")];
    const added = await runCli(["principal", "add", ...connection, ...words.slice(3)], home, { FLAIR_ADMIN_PASS: harper.admin.password });
    expect(added.code, `${printed}\n${added.stdout}${added.stderr}`).toBe(0);
    expect((await agentRow(agent))?.kind).toBe("human");
  }, 300_000);

  // A structured exported kind is described without its own coercion: an
  // array is not an empty string, and an object whose toString is not a
  // function does not throw before the guidance is printed.
  test("import:reject-malformed-kind-before-keys", async () => {
    for (const [suffix, kind, shown] of [["array", [], "an array"], ["object", { toString: "x" }, "an object"]] as const) {
      const agent = `import-kind-${suffix}-r`;
      const home = tempDir("flair-2084-import-home-");
      const path = writeExport(`${agent}.json`, { agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT, kind } });
      const { result, requests } = await importRecorded(path, home);
      expect(requests, "the refused import sent a request").toEqual([]);
      expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
      expect(result.stderr).toContain(`agent '${agent}' was exported with kind ${shown};`);
      expect(result.stderr).toContain(`importing a human principal's export is not supported. Nothing was imported. \`flair principal add --kind human -- ${agent}\``);
      expect(result.stdout).not.toContain("Importing agent");
      expect(existsSync(join(home, "keys")), "a keys directory was prepared").toBe(false);
      expect(await agentRow(agent), "a refused import registered the agent").toBeUndefined();
    }
  }, 300_000);

  // An existing Agent row whose stored kind may not act: the insert is
  // skipped, the stored-row read refuses it, and no Soul or Memory is
  // imported after the refusal.
  test("import:refuse-existing-surface-row", async () => {
    const agent = "import-stored-surface-r";
    await op({ operation: "insert", database: "flair", table: "Agent", records: [{
      id: agent, name: agent, role: "agent", admin: false, status: "active", displayName: "stored", kind: "surface", publicKey: "stored-key", createdAt: CREATED_AT,
    }] });
    const home = tempDir("flair-2084-import-home-");
    const soulId = `${agent}:identity`;
    const memId = `${agent}:mem-refused`;
    const path = writeExport(`${agent}.json`, {
      agent: { id: agent, name: agent, role: "agent", createdAt: CREATED_AT },
      souls: [{ id: soulId, agentId: agent, key: "identity", value: "a soul after the refusal", durability: "permanent", createdAt: CREATED_AT }],
      memories: [{ id: memId, agentId: agent, content: "a memory after the refusal", visibility: "private", durability: "standard", createdAt: CREATED_AT }],
    });
    const { result, requests } = await importRecorded(path, home);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("Creation was refused because the agent ID already exists (HTTP 409 agent_already_exists).");
    expect(result.stderr).toContain("A subsequent lookup returned surface_principal_dormant.");
    expect(result.stderr).toContain("New private key retained at");
    expect(requests.filter((r) => r.path.startsWith("/Soul") || r.path.startsWith("/Memory"))).toEqual([]);
    expect(result.stdout).not.toContain("Souls");
    expect(result.stdout).not.toContain("Memories");
    expect(await soulRow(soulId), "a Soul was imported after the refusal").toBeUndefined();
    expect(await memoryRow(memId), "a Memory was imported after the refusal").toBeUndefined();
    expect(await agentRow(agent)).toMatchObject({ id: agent, kind: "surface", publicKey: "stored-key" });
  }, 300_000);

  test("import:register-legacy-agent", async () => {
    const agent = "import-kind-absent-c";
    const home = tempDir("flair-2084-import-home-");
    const result = await importFile(exportWith(agent), home);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`Importing agent '${agent}'`);
    expect(existsSync(join(home, "keys")), "the keys directory was prepared").toBe(true);
    expect(await agentRow(agent)).toMatchObject({ id: agent });
  }, 300_000);

  test("import:register-explicit-agent-kind", async () => {
    const agent = "import-kind-agent-c";
    const home = tempDir("flair-2084-import-home-");
    const result = await importFile(exportWith(agent, "agent"), home);
    expect(result.code, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("New key generated:");
    expect(existsSync(join(home, "keys")), "the keys directory was prepared").toBe(true);
    expect(await agentRow(agent)).toMatchObject({ id: agent, kind: "agent" });
  }, 300_000);
});
