/**
 * federation-peers-read-failure-2921.test.ts — a failed `flair.Peer` read on
 * `GET /FederationPeers` is an error, never an empty peer list (flair#2921).
 *
 * Runs REAL Harper with the repo's fault-injection opt-in
 * (`FLAIR_ENABLE_TEST_FAULT_INJECTION=1` + `FLAIR_TEST_PAUSE_DIR`, resolved by
 * resources/txn-pause-point.ts). Arming `fail.federation-peers-read` injects a
 * failure before `FederationPeers.get()` calls its Peer search; the arm file is
 * one-shot.
 *
 * Covered here: the route's error status and named error code, a genuinely
 * empty Peer table still answering `{ peers: [] }`, `federation prune` failing
 * instead of printing its nothing-to-do line, `federation sync status`
 * reporting the peer read as unknown, and `flair doctor` reporting the failed
 * peer read.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { installFakeServiceManager } from "../helpers/fake-launchctl.ts";
import { nodeBin } from "../helpers/node-runtime.js";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle.js";

const ROOT = join(import.meta.dirname ?? __dirname, "..", "..");
const CLI_PATH = join(ROOT, "dist", "cli.js");
const ARM_FILE = "fail.federation-peers-read";

let harper: HarperInstance;
let pauseDir: string;
let home: string;

function adminAuth(): string {
  return "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");
}

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    expect(["127.0.0.1", "localhost"], url).toContain(u.hostname);
    expect(["9925", "9926"], `${url} must be this test's own Harper`).not.toContain(u.port);
  }
  if (!h.installDir.startsWith(tmpdir())) throw new Error(`refusing to run: ${h.installDir} is not a temp tree`);
}

/** Arm the one-shot injected read failure (before the peer search; resources/txn-pause-point.ts). */
function armPeerReadFailure(): void {
  writeFileSync(join(pauseDir, ARM_FILE), "");
}

function cliEnv(extra: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("FLAIR_") && !key.startsWith("HDB_")) env[key] = value;
  }
  env.HOME = home;
  // `federation sync status` asks the service manager about the sync driver (flair#3618).
  env.PATH = `${installFakeServiceManager().pathEntry}:${env.PATH ?? ""}`;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runCli(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin({ env, cwd: home }), [CLI_PATH, ...args], {
      cwd: home,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal !== null) {
        reject(new Error(`CLI overran its 120s deadline: ${args.join(" ")}`));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

beforeAll(async () => {
  ensureCliBuild();
  pauseDir = mkdtempSync(join(tmpdir(), "flair-2921-pause-"));
  harper = await startHarper({
    serverEnv: {
      FLAIR_ENABLE_TEST_FAULT_INJECTION: "1",
      FLAIR_TEST_PAUSE_DIR: pauseDir,
    },
  });
  assertOwnInstance(harper);
  home = mkdtempSync(join(tmpdir(), "flair-2921-home-"));
  mkdirSync(join(home, ".flair"), { recursive: true });
}, 240_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
  if (home) rmSync(home, { recursive: true, force: true });
  if (pauseDir) rmSync(pauseDir, { recursive: true, force: true });
}, HARPER_STOP_BUDGET_MS);

describe("flair#2921 — a failed Peer read is an error, not an empty list", () => {
  test("GET /FederationPeers answers the error status and named code when an injected failure precedes the peer search", async () => {
    armPeerReadFailure();
    const res = await fetch(`${harper.httpURL}/FederationPeers`, {
      headers: { Authorization: adminAuth() },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    expect(res.status, `body: ${text}`).toBe(503);
    const body = JSON.parse(text) as { error?: unknown; detail?: unknown };
    expect(body.error).toBe("peers_unreadable");
    expect(String(body.detail ?? "")).not.toContain("forced peer search failure");
  }, 60_000);

  test("GET /FederationPeers answers 200 { peers: [] } for an empty Peer table", async () => {
    const res = await fetch(`${harper.httpURL}/FederationPeers`, {
      headers: { Authorization: adminAuth() },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    expect(res.status, `body: ${text}`).toBe(200);
    expect(JSON.parse(text)).toEqual({ peers: [] });
  }, 60_000);

  test("federation prune exits non-zero and prints no nothing-to-prune line when the peer read fails", async () => {
    armPeerReadFailure();
    const res = await runCli(
      ["federation", "prune", "--older-than", "1h", "--target", harper.httpURL],
      cliEnv({ FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "human" }),
    );
    expect(res.code, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).not.toBe(0);
    expect(res.stderr.split(/\r?\n/).map((line) => line.trim())).toContain("Error fetching peers: HTTP 503");
    expect(res.stderr).not.toContain("peers_unreadable");
    expect(res.stdout).not.toContain("peers_unreadable");
    expect(res.stdout).not.toContain("nothing to do");
    expect(res.stdout).not.toContain("no peers older than");
  }, 150_000);

  test("federation reachability fails with exact HTTP 503 detail and exit 1 when the peer read fails", async () => {
    armPeerReadFailure();
    const human = await runCli(
      ["federation", "reachability", "--target", harper.httpURL],
      cliEnv({ FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "human" }),
    );
    expect(human.code, `stdout: ${human.stdout}\nstderr: ${human.stderr}`).toBe(1);
    const peerLine = human.stdout.split(/\r?\n/).find((line) => line.includes("/FederationPeers")) ?? "";
    expect(peerLine.trim()).toMatch(/^FAIL\s+\/FederationPeers\s+HTTP 503$/);
    expect(`${human.stdout}\n${human.stderr}`).not.toContain("peers_unreadable");

    armPeerReadFailure();
    const jsonRes = await runCli(
      ["federation", "reachability", "--json", "--target", harper.httpURL],
      cliEnv({ FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "json" }),
    );
    expect(jsonRes.code, `stdout: ${jsonRes.stdout}\nstderr: ${jsonRes.stderr}`).toBe(1);
    const parsed = JSON.parse(jsonRes.stdout) as {
      failures?: number;
      results?: Array<{ host?: string; status?: string; detail?: string }>;
    };
    const peerResult = parsed.results?.find((r) => r.host === "/FederationPeers");
    expect(peerResult).toBeDefined();
    expect(peerResult?.status).toBe("fail");
    expect(peerResult?.detail).toBe("HTTP 503");
    expect(`${jsonRes.stdout}\n${jsonRes.stderr}`).not.toContain("peers_unreadable");
  }, 150_000);

  test("federation prune reports nothing to do for a genuinely empty Peer table", async () => {
    const res = await runCli(
      ["federation", "prune", "--older-than", "1h", "--target", harper.httpURL],
      cliEnv({ FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "human" }),
    );
    expect(res.code, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("nothing to do");
  }, 150_000);

  test("federation sync status reports an unknown last contact when the peer read fails", async () => {
    armPeerReadFailure();
    const res = await runCli(
      ["federation", "sync", "status", "--json", "--target", harper.httpURL],
      cliEnv({ FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "json" }),
    );
    expect(res.code, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0);
    const body = JSON.parse(res.stdout) as { lastSyncAt?: unknown; peerReadError?: unknown; assessment?: { verdict?: unknown } };
    expect(body.lastSyncAt).toBeNull();
    expect(String(body.peerReadError ?? "")).toContain("HTTP 503");
    expect(String(body.peerReadError)).not.toContain("peers_unreadable");
    expect(String(body.peerReadError)).not.toContain("peer set is unknown");
    expect(body.assessment?.verdict).toBe("unknown");
    expect(res.stdout).not.toContain("never");
    expect(res.stdout).not.toContain("driver-stalled");
    expect(res.stdout).not.toContain("no-driver");
  }, 150_000);

  test("federation sync status warns in human output and prints no contact verdict when the peer read fails", async () => {
    armPeerReadFailure();
    const res = await runCli(
      ["federation", "sync", "status", "--target", harper.httpURL],
      cliEnv({ FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "human" }),
    );
    expect(res.code, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0);
    const out = `${res.stdout}\n${res.stderr}`;
    expect(res.stderr).toContain("The peer list could not be read, so the last peer contact is unknown");
    expect(res.stderr).toContain("HTTP 503");
    expect(out).not.toContain("peers_unreadable");
    expect(out).not.toContain("peer set is unknown");
    expect(out).not.toContain("never");
    expect(out).not.toContain("no peer contact");
  }, 150_000);

  test("flair doctor reports the failed peer read", async () => {
    armPeerReadFailure();
    const res = await runCli(
      ["doctor"],
      cliEnv({
        FLAIR_URL: harper.httpURL,
        FLAIR_OPS_TARGET: harper.opsURL,
        FLAIR_OPS_PORT: new URL(harper.opsURL).port,
        FLAIR_ADMIN_PASS: harper.admin.password,
        FLAIR_OUTPUT: "human",
      }),
    );
    const out = `${res.stdout}\n${res.stderr}`;
    expect(out).toContain("peer list could not be read");
    const peerLine = res.stdout.split("\n").find((line) => line.includes("Federation peers: the peer list could not be read")) ?? "";
    expect(peerLine).toContain("(HTTP 503)");
    expect(peerLine).not.toContain("peers_unreadable");
    expect(res.code, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).not.toBe(0);
  }, 150_000);

  test("agent remove says in one line that the peers could not be read, and removes the agent", async () => {
    const id = "peers-unread-agent";
    const ops = async (operation: Record<string, unknown>): Promise<any> => {
      const res = await fetch(harper.opsURL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: adminAuth() },
        body: JSON.stringify({ database: "flair", table: "Agent", ...operation }),
        signal: AbortSignal.timeout(30_000),
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    const stored = () => ops({ operation: "search_by_id", ids: [id], get_attributes: ["id"] });
    await ops({ operation: "insert", records: [{ id, name: id, publicKey: "test-public-key", createdAt: new Date().toISOString() }] });
    expect(await stored()).toEqual([{ id }]);
    const opsPort = new URL(harper.opsURL).port;
    armPeerReadFailure();
    const res = await runCli(
      ["agent", "remove", id, "--force", "--keep-keys", "--ops-port", opsPort],
      cliEnv({ FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "human" }),
    );
    expect(res.code, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0);
    expect(res.stdout.split("\n")[0]).toBe(
      "Note: the paired instances could not be read (HTTP 503). A paired instance that still has the agent can create it here again; " +
        `if the agent must not sign in here again, use \`flair principal disable --ops-port ${opsPort} --admin-user ${harper.admin.username} --admin-pass-file '<path>' -- ${id}\` instead.`,
    );
    expect(res.stdout.split("\n")[1]).toStartWith(`Removing agent '${id}'`);
    expect(`${res.stdout}\n${res.stderr}`).not.toContain("peers_unreadable");
    expect(await stored()).toEqual([]);
  }, 270_000);

  test("federation sync status reports no peer read error for an empty Peer table", async () => {
    const res = await runCli(
      ["federation", "sync", "status", "--json", "--target", harper.httpURL],
      cliEnv({ FLAIR_ADMIN_PASS: harper.admin.password, FLAIR_OUTPUT: "json" }),
    );
    expect(res.code, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0);
    const body = JSON.parse(res.stdout) as { lastSyncAt?: unknown; peerReadError?: unknown };
    expect(body.lastSyncAt).toBeNull();
    expect(body.peerReadError).toBeNull();
  }, 150_000);
});
