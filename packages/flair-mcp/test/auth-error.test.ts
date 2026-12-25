import { describe, expect, test } from "bun:test";
import { FlairError, formatKeyLookup } from "@tpsdev-ai/flair-client";
import { classifyError } from "../src/index.ts";

/**
 * flair#1271 — a 401 must name the agent, the paths that were looked in,
 * and the remedy. The daemon-restart hint is the WRONG first guess when
 * auto-resolve missed a key that is sitting on disk.
 */
describe("classifyError 401 names key lookup (flair#1271)", () => {
  test("unsigned 401 includes actor, looked-in paths, and FLAIR_KEY_PATH remedy", () => {
    const lookup = {
      agentId: "grok-cos",
      home: "/home/agent",
      candidates: [
        { path: "/home/agent/.flair/keys/grok-cos.key", exists: false },
      ],
      resolvedPath: null,
      signed: false,
    };
    const err = new FlairError("POST", "/BootstrapMemories", 401, "unauthorized", lookup);
    const text = classifyError(err, "https://hub.example.com");
    expect(text).toStartWith("auth_error: unauthorized");
    expect(text).toContain(formatKeyLookup(lookup));
    expect(text).toContain("agent 'grok-cos'");
    expect(text).toContain("/home/agent/.flair/keys/grok-cos.key (missing)");
    expect(text).toContain("FLAIR_KEY_PATH");
    expect(text).not.toContain("this often follows a Flair daemon restart");
  });

  test("basic-auth 401 names admin credentials, not FLAIR_KEY_PATH", () => {
    const lookup = {
      agentId: "grok-cos",
      home: "",
      candidates: [] as { path: string; exists: boolean }[],
      resolvedPath: null,
      signed: false as const,
      authMethod: "basic" as const,
    };
    const err = new FlairError("POST", "/BootstrapMemories", 401, "unauthorized", lookup);
    const text = classifyError(err, "https://hub.example.com");
    expect(text).toContain("Basic admin credentials");
    expect(text).toContain("FLAIR_ADMIN_PASSWORD");
    expect(text).not.toContain("Looked for a key at");
    expect(text).not.toContain(".key");
    expect(text).not.toContain("FLAIR_KEY_PATH");
    expect(text).not.toContain("os.homedir()");
  });

  test("signed 401 names the key file that was used", () => {
    const lookup = {
      agentId: "grok-cos",
      home: "/home/agent",
      candidates: [{ path: "/home/agent/.flair/keys/grok-cos.key", exists: true }],
      resolvedPath: "/home/agent/.flair/keys/grok-cos.key",
      signed: true,
    };
    const err = new FlairError("GET", "/Health", 401, "invalid_signature", lookup);
    const text = classifyError(err, "http://127.0.0.1:19926");
    expect(text).toContain("auth_error: invalid_signature");
    expect(text).toContain("signed with /home/agent/.flair/keys/grok-cos.key");
  });
});

/**
 * flair#3397 — a 403 from the server's authority guard is a refused field,
 * not a key, signature or registration problem.
 */
describe("classifyError reports an authority-guard refusal as a refused field (flair#3397)", () => {
  const signed = {
    agentId: "agent-a",
    home: "/home/agent-a",
    candidates: [{ path: "/home/agent-a/.flair/keys/agent-a.key", exists: true }],
    resolvedPath: "/home/agent-a/.flair/keys/agent-a.key",
    signed: true,
    authMethod: "ed25519" as const,
  };

  const basic = {
    agentId: "agent-a",
    home: "",
    candidates: [] as { path: string; exists: boolean }[],
    resolvedPath: null,
    signed: false,
    authMethod: "basic" as const,
  };
  /** Every refusal body the server's authority guard emits (Memory, then MemoryCandidate). */
  const refusals: [string, string][] = [
    ["promotionStatus", '{"error":"forbidden: promotionStatus is set by the promotion workflow"}'],
    ["promotedAt", '{"error":"forbidden: promotedAt is set by the promotion workflow"}'],
    ["promotedBy", '{"error":"forbidden: promotedBy is set by the promotion workflow"}'],
    ["promotionContentHash", '{"error":"forbidden: promotionContentHash is set by the promotion workflow"}'],
    ["writeBackWriteId", '{"error":"forbidden: writeBackWriteId is set by write-back"}'],
    ["promotedRowId", '{"error":"forbidden: promotedRowId is set by the promotion workflow"}'],
    ["promotedRowInstanceToken", '{"error":"forbidden: promotedRowInstanceToken is set by the promotion workflow"}'],
  ];

  test("each guard refusal at 403, signed, Basic or with no lookup, is reported as exactly the refused field", () => {
    for (const [field, body] of refusals) {
      for (const lookup of [signed, basic, undefined]) {
        const text = classifyError(new FlairError("PUT", "/Memory/mem-2", 403, body, lookup), "http://127.0.0.1:1");
        expect(text, `${field} (${lookup?.authMethod ?? "no lookup"})`).toBe(
          `field_refused: ${body}\nThe server refused a write involving the server-managed field '${field}'.`,
        );
      }
    }
  });

  test("the same bodies at 401 keep their auth_error text", () => {
    for (const [field, body] of refusals) {
      for (const lookup of [signed, basic]) {
        const text = classifyError(new FlairError("PUT", "/Memory/mem-2", 401, body, lookup), "http://127.0.0.1:1");
        expect(text, `${field} (${lookup.authMethod})`).toBe(`auth_error: ${body}\n${formatKeyLookup(lookup)}`);
      }
    }
  });

  test("a 403 body the guard does not emit keeps its auth_error text", () => {
    for (const body of [
      '{"error":"forbidden: visibility is set by the promotion workflow"}',
      '{"error":"forbidden: promotedAt is set by write-back"}',
      '{"message":"forbidden: promotionStatus is set by the promotion workflow"}',
      "forbidden: promotionStatus is set by the promotion workflow",
    ]) {
      for (const lookup of [signed, basic]) {
        const text = classifyError(new FlairError("PUT", "/Memory/mem-2", 403, body, lookup), "http://127.0.0.1:1");
        expect(text, `${body} (${lookup.authMethod})`).toBe(`auth_error: ${body}\n${formatKeyLookup(lookup)}`);
      }
    }
  });

  test("a signed 403 with a different body keeps its signature-failure message", () => {
    const text = classifyError(new FlairError("PUT", "/Memory/mem-2", 403, '{"error":"forbidden"}', signed), "http://127.0.0.1:1");
    expect(text).toBe(
      'auth_error: {"error":"forbidden"}\n' +
      "agent 'agent-a' signed with /home/agent-a/.flair/keys/agent-a.key.\n" +
      "os.homedir() at lookup: /home/agent-a\n" +
      "Looked for a key at:\n" +
      "  /home/agent-a/.flair/keys/agent-a.key (found)\n" +
      "The server rejected the signature. Confirm the agent is registered (`flair agent add <id>`) and this key matches the Agent record. A daemon restart can also produce this — check `flair status`.",
    );
  });
});

/** flair#3524 — the text of flair-client for a memory that changed during a write reaches the tool's answer. */
describe("classifyError for a 409", () => {
  test("a memory that changed during the write: what to do next, then the server's body", () => {
    const body = JSON.stringify({ error: "stored_row_changed", message: "Memory row did not match the expected state" });
    for (const method of ["PATCH", "PUT"]) {
      expect(classifyError(new FlairError(method, "/Memory/a%3Ab%20c", 409, body), "http://127.0.0.1:19926"))
        .toBe(`http_error (409): The memory changed during this write. Read it again before you repeat the write. ${body}`);
    }
  });

  test("any other answer is the status and the body, also a body with its own arrows and lines", () => {
    for (const [status, body] of [[409, '{"error":"skill_head_missing"}'], [404, "a → 409: b\nc"]] as const) {
      expect(classifyError(new FlairError("PATCH", "/Memory/mem-1", status, body), "http://127.0.0.1:19926")).toBe(`http_error (${status}): ${body}`);
    }
  });
});
