/**
 * flair#3452 — `flair principal add` over an EXISTING row that then refuses
 * must leave no keypair behind: the add creates the local keypair before the
 * create-only insert, the insert is SKIPPED because the row exists, and the
 * new public key is never stored. Every refusal on that skipped-insert branch
 * removes the files THIS run created and says so; a key the run REUSED stays
 * byte-identical.
 *
 * Local path only: explicit ephemeral `--ops-port` / `--port` point at this
 * file's stubs on 127.0.0.1, and the child HOME is a scratch dir.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

type FailMode = "differing-home-reread" | "home-immutable" | "dormant" | "no-row" | "other";
const FAIL_MODES: FailMode[] = ["differing-home-reread", "home-immutable", "dormant", "no-row", "other"];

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

/** Ops API stub: one Instance row (the home this run would stamp), an existing Agent row, and a skipped insert. */
async function startOpsStub() {
  let mode: FailMode = "home-immutable";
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
        const home = searches === 1 ? HOME_ID : mode === "differing-home-reread" ? OTHER_HOME_ID : HOME_ID;
        res.writeHead(200);
        res.end(JSON.stringify([{ id: ID, kind: "agent", originatorInstanceId: home }]));
        return;
      }
      if (body.operation === "insert") {
        res.writeHead(200);
        res.end(JSON.stringify({ inserted_hashes: [], skipped_hashes: [ID] }));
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
    setMode: (m: FailMode) => { mode = m; searches = 0; operations.length = 0; },
  };
}

/** The Agent resource PATCH stub: fails the write-back according to `mode`, recording each target. */
async function startWriteBackStub() {
  let mode: FailMode = "home-immutable";
  const targets: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      targets.push(`${req.method} ${req.url}`);
      res.setHeader("Content-Type", "application/json");
      if (mode === "home-immutable") {
        res.writeHead(409);
        res.end(JSON.stringify({ error: "originator_instance_immutable", message: `agent '${ID}' already has a home instance (${OTHER_HOME_ID})` }));
        return;
      }
      if (mode === "dormant") {
        res.writeHead(409);
        res.end(JSON.stringify({ error: "surface_principal_dormant", message: "the stored principal's kind may not act" }));
        return;
      }
      if (mode === "no-row") {
        res.writeHead(409);
        res.end(JSON.stringify({ error: "agent_principal_write_back_no_row", message: "no stored row" }));
        return;
      }
      res.writeHead(500);
      res.end(JSON.stringify({ error: "internal_error", message: "the stored row write failed" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, port, targets, setMode: (m: FailMode) => { mode = m; targets.length = 0; } };
}

/** The key files this command would create for `id`, present now (never a stat before a later read). */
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

  for (const mode of FAIL_MODES) {
    test(`${mode}: a fresh key is removed when the skipped-insert add refuses`, async () => {
      ops.setMode(mode);
      writeBack.setMode(mode);
      const keysDir = join(scratch, `keys-${mode}-fresh`);
      const result = await runCli(addArgs(keysDir), { HOME: scratch });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("No keypair was kept.");
      expect(keyFilesIn(keysDir)).toEqual([]);
      expect(writeBack.targets.length).toBe(mode === "differing-home-reread" ? 0 : 1);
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
      expect(result.code).not.toBe(0);
      expect(keyFilesIn(keysDir)).toEqual([`${ID}.key`, `${ID}.pub`]);
      expect(readFileSync(join(keysDir, `${ID}.key`))).toEqual(privateKey);
      expect(readFileSync(join(keysDir, `${ID}.pub`))).toEqual(publicKey);
      expect(writeBack.targets.length).toBe(mode === "differing-home-reread" ? 0 : 1);
    }, 25_000);
  }
});
