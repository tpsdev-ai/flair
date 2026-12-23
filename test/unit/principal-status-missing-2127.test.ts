/**
 * flair#2127 — `flair principal disable|enable` must read the principal before
 * it writes. A missing id refuses by name with no update sent; an unreadable
 * read refuses as unverified; a success prints the status read back.
 *
 * Local path only: an explicit ephemeral `--ops-port` points at this file's
 * stub on 127.0.0.1, and the child HOME is a scratch dir, so no request can
 * reach a real instance.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { childOverranDeadline, cliLeg } from "../helpers/child-deadline.js";
import { nodeBin } from "../helpers/node-runtime.js";

const CHILD_DEADLINE_MS = 20_000;
const CLI_PATH = join(import.meta.dirname ?? __dirname, "..", "..", "dist", "cli.js");

interface Observed { operation: string; body: any }
type Mode = "ok" | "missing" | "unreadable" | "envelope-empty" | "envelope-row" | "skip-insert-bad-reread";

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

async function startStub() {
  const seen: Observed[] = [];
  let mode: Mode = "ok";
  let readStatus = "deactivated";
  let searchByIdReads = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push({ operation: body.operation, body });
      res.setHeader("Content-Type", "application/json");
      if (body.operation === "update") {
        // Harper answers an update for an id with no row; the guard must not
        // depend on this being false.
        res.writeHead(200);
        res.end(JSON.stringify({ update_hashes: [body.records[0].id], skipped_hashes: [] }));
        return;
      }
      if (mode === "skip-insert-bad-reread") {
        if (body.operation === "sql") {
          res.writeHead(200);
          res.end("[]");
          return;
        }
        if (body.operation === "search_by_id") {
          searchByIdReads += 1;
          res.writeHead(200);
          res.end(searchByIdReads === 1 ? "[]" : '{"error":"read failed","results":[]}');
          return;
        }
        if (body.operation === "insert") {
          res.writeHead(200);
          res.end(JSON.stringify({ inserted_hashes: [], skipped_hashes: [body.records[0].id] }));
          return;
        }
      }
      if (mode === "envelope-empty") {
        res.writeHead(200);
        res.end('{"error":"read failed","results":[]}');
        return;
      }
      if (mode === "envelope-row") {
        res.writeHead(200);
        res.end(JSON.stringify({ error: "read failed", results: [{ id: "carol", kind: "agent" }] }));
        return;
      }
      if (mode === "missing") {
        res.writeHead(200);
        res.end("[]");
        return;
      }
      if (mode === "unreadable") {
        res.writeHead(200);
        res.end('{"error":"secret-response-token"}');
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify([{ id: body.search_value, status: readStatus }]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    seen,
    port,
    setMode: (m: Mode) => { mode = m; searchByIdReads = 0; },
    setReadStatus: (s: string) => { readStatus = s; },
  };
}

let stub: Awaited<ReturnType<typeof startStub>>;
let scratch: string;
const args = (verb: "disable" | "enable", id: string) =>
  ["principal", verb, id, "--ops-port", String(stub.port), "--admin-pass", "local-pass-2127"];

describe("principal disable/enable read the principal first (#2127)", () => {
  beforeAll(async () => {
    ensureCliBuild();
    scratch = mkdtempSync(join(tmpdir(), "flair-2127-home-"));
    stub = await startStub();
  }, 120_000);
  afterAll(async () => {
    stub.server.closeAllConnections();
    await new Promise<void>((resolve) => stub.server.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  });

  for (const [verb, id] of [["disable", "alice"], ["enable", "bob"]] as const) {
    test(`${verb}: a missing id refuses by name and sends no update`, async () => {
      stub.seen.length = 0;
      stub.setMode("missing");
      const result = await runCli(args(verb, id), { HOME: scratch });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`no principal ${id}`);
      expect(result.stdout).not.toContain("Principal");
      expect(stub.seen.map((x) => x.operation)).toEqual(["search_by_value"]);
    }, 25_000);
  }

  for (const [verb, id, status, word] of [
    ["disable", "alice", "deactivated", "deactivated"],
    ["enable", "bob", "active", "activated"],
  ] as const) {
    test(`${verb}: an existing principal prints the stored status read back`, async () => {
      stub.seen.length = 0;
      stub.setMode("ok");
      stub.setReadStatus(status);
      const result = await runCli(args(verb, id), { HOME: scratch });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(`Principal '${id}' ${word} (stored status: ${status})`);
      expect(stub.seen.map((x) => x.operation)).toEqual(["search_by_value", "update", "search_by_value"]);
      expect(stub.seen[1].body.records[0]).toMatchObject({ id, status });
    }, 25_000);
  }

  test("a read-back that does not show the requested status refuses by name", async () => {
    stub.seen.length = 0;
    stub.setMode("ok");
    stub.setReadStatus("active");
    const result = await runCli(args("disable", "alice"), { HOME: scratch });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("did not confirm principal 'alice' is deactivated");
    expect(result.stderr).toContain("the stored status is not deactivated");
    expect(result.stdout).not.toContain("deactivated");
  }, 25_000);

  test("an unreadable read is refused as unverified — never as a missing principal — and sends no update", async () => {
    stub.seen.length = 0;
    stub.setMode("unreadable");
    const result = await runCli(args("disable", "alice"), { HOME: scratch });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("could not read principal alice");
    expect(result.stderr).not.toContain("no principal");
    expect(result.stderr).not.toContain("secret-response-token");
    expect(stub.seen.map((x) => x.operation)).toEqual(["search_by_value"]);
  }, 25_000);

  test("promote: an absent target refuses by name before reporting success or sending an update", async () => {
    stub.seen.length = 0;
    stub.setMode("missing");
    const result = await runCli(
      ["principal", "promote", "carol", "endorsed", "--ops-port", String(stub.port), "--admin-pass", "local-pass-2127"],
      { HOME: scratch },
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("no principal 'carol' exists");
    expect(result.stdout).not.toContain("trust tier set");
    expect(stub.seen.map((x) => x.operation)).toEqual(["search_by_id"]);
  }, 25_000);

  for (const [label, mode] of [
    ["an error envelope with an empty results array", "envelope-empty"],
    ["an error envelope with a matching row", "envelope-row"],
  ] as const) {
    test(`promote: ${label} refuses before reporting success or sending an update`, async () => {
      stub.seen.length = 0;
      stub.setMode(mode);
      const result = await runCli(
        ["principal", "promote", "carol", "endorsed", "--ops-port", String(stub.port), "--admin-pass", "local-pass-2127"],
        { HOME: scratch },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("could not read principal 'carol'");
      expect(result.stdout).not.toContain("trust tier set");
      expect(stub.seen.map((x) => x.operation)).toEqual(["search_by_id"]);
    }, 25_000);

    test(`add: ${label} refuses before a key or row is written`, async () => {
      stub.seen.length = 0;
      stub.setMode(mode);
      const keysDir = join(scratch, `keys-${mode}`);
      const result = await runCli(
        [
          "principal", "add", "carol",
          "--ops-port", String(stub.port),
          "--port", "2",
          "--admin-pass", "local-pass-2127",
          "--admin-user", "admin",
          "--keys-dir", keysDir,
        ],
        { HOME: scratch },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("could not read agent 'carol'");
      expect(existsSync(keysDir) ? readdirSync(keysDir).filter((name) => name.startsWith("carol")) : []).toEqual([]);
      expect(stub.seen.map((x) => x.operation)).not.toContain("insert");
      expect(stub.seen.map((x) => x.operation)).not.toContain("update");
    }, 25_000);
  }

  test("add: a skipped insert whose re-read is an error envelope refuses before any write-back", async () => {
    stub.seen.length = 0;
    stub.setMode("skip-insert-bad-reread");
    const patches: string[] = [];
    const listener = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        patches.push(`${req.method} ${req.url}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "carol" }));
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const listenerAddress = listener.address();
    const httpPort = typeof listenerAddress === "object" && listenerAddress ? listenerAddress.port : 0;
    try {
      const result = await runCli(
        [
          "principal", "add", "carol",
          "--ops-port", String(stub.port),
          "--port", String(httpPort),
          "--admin-pass", "local-pass-2127",
          "--admin-user", "admin",
          "--keys-dir", join(scratch, "keys-skip"),
        ],
        { HOME: scratch },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("could not read agent 'carol'");
      expect(patches).toEqual([]);
      expect(stub.seen.map((x) => x.operation)).toEqual(["sql", "search_by_id", "insert", "search_by_id"]);
    } finally {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  }, 25_000);
});
