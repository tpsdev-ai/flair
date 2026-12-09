/**
 * peer-read-error-2921.test.ts — a failed peer read prints only the HTTP
 * status or the error's class name, never its message (flair#2921).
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

  test("formats a non-HTTP error as its class name, not its message", () => {
    const err = new TypeError(`ENOENT: no such file or directory, open '${KEYS_PATH}'`);
    const out = formatPeerReadError(err);
    expect(out).toBe("TypeError");
    expect(out).not.toContain("ENOENT");
    expect(out).not.toContain(KEYS_PATH);
  });
});
