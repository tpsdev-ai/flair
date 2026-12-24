/**
 * peer-read-error-2921.test.ts — HTTP statuses and fixed error-type labels (flair#2921).
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { program } from "../../src/cli.js";
import { ApiHttpError, ApiRequestTimeout, sendJsonRequest } from "../../src/lib/auth-resolve.js";
import { formatPeerReadError } from "../../src/lib/peer-read-error.js";

const KEYS_PATH = "/home/operator/.flair/keys/federation-key.pem";
const SERVER_BODY = '{"error":"peers_unreadable","detail":"The Peer table could not be read."}';

describe("formatPeerReadError", () => {
  test("formats an HTTP 403 carrying a server body and a keys path as HTTP 403", () => {
    const err = new ApiHttpError(403, `GET /FederationPeers failed: ${SERVER_BODY} (key ${KEYS_PATH})`);
    const out = formatPeerReadError(err);
    expect(out).toBe("HTTP 403");
    expect(out).not.toContain("peers_unreadable");
    expect(out).not.toContain(KEYS_PATH);
  });

  test("formats an HTTP 503 carrying a server body and a keys path as HTTP 503", () => {
    const err = new ApiHttpError(503, `GET /FederationPeers failed: ${SERVER_BODY} (key ${KEYS_PATH})`);
    const out = formatPeerReadError(err);
    expect(out).toBe("HTTP 503");
    expect(out).not.toContain("peers_unreadable");
    expect(out).not.toContain(KEYS_PATH);
  });

  test("formats a TypeError carrying a message and a keys path as TypeError", () => {
    const err = new TypeError(`ENOENT: no such file or directory, open '${KEYS_PATH}'`);
    const out = formatPeerReadError(err);
    expect(out).toBe("TypeError");
    expect(out).not.toContain("ENOENT");
    expect(out).not.toContain(KEYS_PATH);
  });

  test("formats an Error whose name is a path as Error", () => {
    const err = new Error("peer read failed");
    err.name = "/Users/x/.flair/admin-pass";
    expect(formatPeerReadError(err)).toBe("Error");
  });

  test("formats an Error whose name is a message as Error", () => {
    const err = new Error("peer read failed");
    err.name = "could not read the admin password";
    expect(formatPeerReadError(err)).toBe("Error");
  });

  test("formats an Error subclass with its own name as Error", () => {
    class PeerReadError extends Error {
      name = "PeerReadError";
    }
    expect(formatPeerReadError(new PeerReadError("peer read failed"))).toBe("Error");
  });

  test.each([
    [TypeError, "TypeError"],
    [RangeError, "RangeError"],
    [SyntaxError, "SyntaxError"],
  ] as const)("formats %p with a changed name as %s", (ErrorType, label) => {
    const err = new ErrorType("peer read failed");
    err.name = KEYS_PATH;
    expect(formatPeerReadError(err)).toBe(label);
  });

  test.each(["AbortError", "TimeoutError"])("formats a DOMException named %s as that fixed label", (name) => {
    expect(formatPeerReadError(new DOMException("m", name))).toBe(name);
  });

  test("formats a DOMException whose name is a path as DOMException", () => {
    expect(formatPeerReadError(new DOMException("m", "/a/path"))).toBe("DOMException");
  });

  test("says how long it waited where a server takes the request and never answers", async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const err = await sendJsonRequest(new URL(`http://127.0.0.1:${port}/FederationPeers`), "GET", undefined, undefined, true, { deadlineMs: 200 })
        .then(() => undefined, (thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(ApiRequestTimeout);
      expect(formatPeerReadError(err)).toBe("no complete answer within 0.2 s");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);

  test("formats a non-Error throw as Error", () => {
    expect(formatPeerReadError(KEYS_PATH)).toBe("Error");
  });

  test.each([NaN, 403.5])("formats an ApiHttpError with non-integer status %p as Error", (status) => {
    const err = new ApiHttpError(status, "bad status");
    expect(formatPeerReadError(err)).toBe("Error");
  });
});

describe("federation command-level non-HTTP peer-read failures", () => {
  async function runFederationWithInvalidPeersJson(args: string[]): Promise<{ exitCode: number | undefined; stdout: string; stderr: string }> {
    const server = createServer((req, res) => {
      if (req.url === "/Health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: "0.0.0", searchReady: true, buildCommit: null, capabilities: [] }));
        return;
      }
      if (req.url === "/FederationPeers") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("not-json{");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    let exitCode: number | undefined;
    const savedPass = process.env.FLAIR_ADMIN_PASS;
    const savedOutput = process.env.FLAIR_OUTPUT;
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    const emptyHome = mkdtempSync(join(tmpdir(), "flair-2921-home-"));
    delete process.env.FLAIR_ADMIN_PASS;
    delete process.env.FLAIR_OUTPUT;
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;

    const logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdoutLines.push(a.map(String).join(" ")); });
    const errSpy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderrLines.push(a.map(String).join(" ")); });
    const exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCode = code ?? 0;
      throw new Error("fixture-exit");
    }) as typeof process.exit);

    try {
      try {
        await program.parseAsync(["node", "flair", ...args, "--target", `http://127.0.0.1:${port}`]);
      } catch (err) {
        if (!(err instanceof Error) || err.message !== "fixture-exit") throw err;
      }
      return { exitCode, stdout: stdoutLines.join("\n"), stderr: stderrLines.join("\n") };
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
      if (savedPass === undefined) delete process.env.FLAIR_ADMIN_PASS;
      else process.env.FLAIR_ADMIN_PASS = savedPass;
      if (savedOutput === undefined) delete process.env.FLAIR_OUTPUT;
      else process.env.FLAIR_OUTPUT = savedOutput;
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
      rmSync(emptyHome, { recursive: true, force: true });
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  test("federation prune prints fixed SyntaxError label, exits 1, and omits parser details on invalid /FederationPeers JSON", async () => {
    const res = await runFederationWithInvalidPeersJson(["federation", "prune", "--older-than", "1h"]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr.split(/\r?\n/).map((line) => line.trim())).toContain("Error fetching peers: SyntaxError");
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).not.toMatch(/JSON Parse error|Unexpected/i);
  });

  test("federation reachability prints fixed SyntaxError label in human and --json modes, exits 1, and omits parser details", async () => {
    const human = await runFederationWithInvalidPeersJson(["federation", "reachability"]);
    expect(human.exitCode).toBe(1);
    const peerLine = human.stdout.split(/\r?\n/).find((line) => line.includes("/FederationPeers")) ?? "";
    expect(peerLine.trim()).toMatch(/^FAIL\s+\/FederationPeers\s+SyntaxError$/);
    expect(`${human.stdout}\n${human.stderr}`).not.toMatch(/JSON Parse error|Unexpected/i);

    const jsonRes = await runFederationWithInvalidPeersJson(["federation", "reachability", "--json"]);
    expect(jsonRes.exitCode).toBe(1);
    const parsed = JSON.parse(jsonRes.stdout) as { results?: Array<{ host?: string; status?: string; detail?: string }> };
    const peerResult = parsed.results?.find((r) => r.host === "/FederationPeers");
    expect(peerResult).toMatchObject({ host: "/FederationPeers", status: "fail", detail: "SyntaxError" });
    expect(`${jsonRes.stdout}\n${jsonRes.stderr}`).not.toMatch(/JSON Parse error|Unexpected/i);
  });
});
