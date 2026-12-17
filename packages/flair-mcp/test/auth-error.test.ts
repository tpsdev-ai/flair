import { describe, expect, test } from "bun:test";
import { FlairError, MEMORY_AUTHORITY_FIELDS, formatKeyLookup } from "@tpsdev-ai/flair-client";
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

  test("each guarded field's refusal names the field and says nothing about keys or signatures", () => {
    for (const field of MEMORY_AUTHORITY_FIELDS) {
      const owner = field === "writeBackWriteId" ? "write-back" : "the promotion workflow";
      const body = JSON.stringify({ error: `forbidden: ${field} is set by ${owner}` });
      const text = classifyError(new FlairError("PUT", "/Memory/mem-2", 403, body, signed), "http://127.0.0.1:1");
      expect(text).toStartWith(`field_refused: ${body}\n`);
      expect(text).toContain(`'${field}'`);
      for (const word of ["key", "signature", "signed", "registered", "flair agent add"]) {
        expect(text.toLowerCase(), `${field} refusal mentions "${word}"`).not.toContain(word);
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
