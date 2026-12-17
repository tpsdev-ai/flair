/**
 * peer-read-error-2921.test.ts — HTTP statuses and fixed error-type labels (flair#2921).
 */
import { describe, expect, test } from "bun:test";
import { ApiHttpError } from "../../src/lib/auth-resolve.js";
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

  test("formats a non-Error throw as Error", () => {
    expect(formatPeerReadError(KEYS_PATH)).toBe("Error");
  });

  test.each([NaN, 403.5])("formats an ApiHttpError with non-integer status %p as Error", (status) => {
    const err = new ApiHttpError(status, "bad status");
    expect(formatPeerReadError(err)).toBe("Error");
  });
});
