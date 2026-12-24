// agent-rotate-key-real-harper-3077.test.ts — flair#3077 slice B, against a
// REAL Harper: `flair agent rotate-key` stages the new private key before the
// update request, verifies the read-back row holds its public key, and replaces
// the key by rename. Afterwards the new key signs a request Flair accepts and
// the old key is refused. When the rename fails, the printed check command, `mv` and
// `chmod` are run as printed. The operations port is any free port, so the HTTP port
// does not tell it.
//
// Build prerequisite: dist/resources/*.js and dist/cli.js (`bun run build && bun run build:cli`).
import { describe, expect, test, beforeAll, afterAll, spyOn } from "bun:test";
import nacl from "tweetnacl";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime";
import { program } from "../../src/cli.js";
import { setAgentKeyFileTestHooks } from "../../src/lib/agent-key-file.js";

const AGENT_ID = "agent-rotate-3077b";

function assertOwnInstance(h: HarperInstance): void {
  const http = new URL(h.httpURL);
  const ops = new URL(h.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !h.process?.pid || !h.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${h.httpURL} / ${h.opsURL} is not an instance this test started`);
  }
}

function edHeader(agentId: string, seed: Uint8Array, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const keyPair = nacl.sign.keyPair.fromSeed(seed);
  const sig = nacl.sign.detached(new TextEncoder().encode(`${agentId}:${ts}:${nonce}:${method}:${path}`), keyPair.secretKey);
  return `TPS-Ed25519 ${agentId}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

let harper: HarperInstance;
let rootDir: string;
let keysDir: string;

async function ops(op: Record<string, unknown>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify({ database: "flair", ...op }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  expect(res.status, `${op.operation} returned ${res.status}: ${text.slice(0, 300)}`).toBeLessThan(300);
  return text.length ? JSON.parse(text) : null;
}

/** Run the real rotate-key command without letting it end the test process. */
async function runRotate(): Promise<{ code: number; stdout: string; stderr: string }> {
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
  let code = 0;
  process.exitCode = 0;
  try {
    await program.parseAsync([
      "node",
      "flair",
      "agent",
      "rotate-key",
      AGENT_ID,
      "--ops-port",
      new URL(harper.opsURL).port,
      "--port",
      new URL(harper.httpURL).port,
      "--admin-pass",
      harper.admin.password,
      "--admin-user",
      harper.admin.username,
      "--keys-dir",
      keysDir,
    ]);
    code = Number(process.exitCode ?? 0);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const match = message.match(/^process\.exit\((\d+)\)$/);
    if (!match) throw err;
    code = Number(match[1]);
  } finally {
    process.exitCode = 0;
    process.exit = origExit;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

beforeAll(async () => {
  harper = await startHarper({ opsPortLayout: "any-free-port" });
  assertOwnInstance(harper);
  keysDir = join(mkdtempSync(join(tmpdir(), "flair-3077b-")), "keys");
  rootDir = join(keysDir, "..");
  const kp = nacl.sign.keyPair();
  mkdirSync(keysDir, { recursive: true });
  const keyPath = join(keysDir, `${AGENT_ID}.key`);
  writeFileSync(keyPath, Buffer.from(kp.secretKey.slice(0, 32)));
  chmodSync(keyPath, 0o600);
  await ops({
    operation: "insert",
    table: "Agent",
    records: [{
      id: AGENT_ID,
      name: AGENT_ID,
      role: "agent",
      admin: false,
      status: "active",
      publicKey: Buffer.from(kp.publicKey).toString("base64url"),
      createdAt: new Date().toISOString(),
    }],
  });
}, 180_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#3077 slice B — rotate-key replaces the key Flair verified against", () => {
  test("(h) after success the new key signs a request Flair accepts and the old key is refused", async () => {
    const oldSeed = readFileSync(join(keysDir, `${AGENT_ID}.key`));
    const result = await runRotate();
    expect(result.code, `rotate-key exited ${result.code}: ${result.stderr.slice(0, 500)}`).toBe(0);

    const newSeed = readFileSync(join(keysDir, `${AGENT_ID}.key`));
    expect(newSeed.equals(oldSeed)).toBe(false);

    const path = `/Agent/${AGENT_ID}`;
    const fresh = await fetch(`${harper.httpURL}${path}`, {
      headers: { Authorization: edHeader(AGENT_ID, newSeed, "GET", path) },
      signal: AbortSignal.timeout(15_000),
    });
    expect(fresh.status, (await fresh.text()).slice(0, 200)).toBeLessThan(300);

    const stale = await fetch(`${harper.httpURL}${path}`, {
      headers: { Authorization: edHeader(AGENT_ID, oldSeed, "GET", path) },
      signal: AbortSignal.timeout(15_000),
    });
    expect(stale.status, (await stale.text()).slice(0, 200)).toBe(401);
  }, 60_000);

  test.skipIf(process.platform === "win32")("after a failed rename the printed commands read the stored key and put the new key into place", async () => {
    setAgentKeyFileTestHooks({ beforePublish: () => { throw new Error("rename stopped by the test"); } });
    let result: Awaited<ReturnType<typeof runRotate>>;
    try {
      result = await runRotate();
    } finally {
      setAgentKeyFileTestHooks(undefined);
    }
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("failed (rename stopped by the test)");

    const lines = result.stderr.split("\n");
    const command = (start: string): string => {
      const found = lines.filter((line) => line.startsWith(`  ${start}`));
      expect(found, `one printed line starts with ${start}`).toHaveLength(1);
      return found[0];
    };
    const printedKey = result.stderr.match(/^If it is (\S+), move the new private key into place:$/m)?.[1];
    expect(printedKey).toBeString();

    // `flair` on the PATH is the built CLI; the environment is the one the message asks for.
    const binDir = join(rootDir, "bin");
    const home = join(rootDir, "home");
    mkdirSync(binDir);
    mkdirSync(home);
    writeFileSync(join(binDir, "flair"), `#!/bin/sh\nexec '${nodeBin({ env: process.env })}' '${join(process.cwd(), "dist", "cli.js")}' "$@"\n`, { mode: 0o755 });
    const env: Record<string, string | undefined> = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FLAIR_")));
    Object.assign(env, { HOME: home, PATH: `${binDir}:${process.env.PATH}`, NO_COLOR: "1", FLAIR_ADMIN_USER: harper.admin.username, FLAIR_ADMIN_PASS: harper.admin.password });
    const sh = (line: string): string => {
      const run = spawnSync("sh", ["-c", 'eval "$FLAIR_TEST_PRINTED_COMMAND"'], {
        cwd: home, encoding: "utf8", timeout: 30_000,
        env: {
          ...env, FLAIR_TEST_PRINTED_COMMAND: line,
          FLAIR_TEST_ALLOW_BUN_HARPER: "Run the printed rotation commands through the POSIX shell",
        },
      });
      expect(run.status, `${line}\n${run.error ?? ""}${run.stderr}`).toBe(0);
      return run.stdout;
    };

    expect(sh(command("FLAIR_URL="))).toContain(printedKey!);
    sh(command("mv -- "));
    sh(command("chmod -- "));

    const path = `/Agent/${AGENT_ID}`;
    const fresh = await fetch(`${harper.httpURL}${path}`, {
      headers: { Authorization: edHeader(AGENT_ID, readFileSync(join(keysDir, `${AGENT_ID}.key`)), "GET", path) },
      signal: AbortSignal.timeout(15_000),
    });
    expect(fresh.status, (await fresh.text()).slice(0, 200)).toBeLessThan(300);
  }, 120_000);
});
