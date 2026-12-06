/**
 * A stdio MCP adapter that exits during a tools/call leaves a closed stdin
 * pipe with the write still pending. The call must reject with the documented
 * StreamPrerequisiteError, not surface the pipe error as an uncaught
 * exception.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStdio } from "../helpers/policy-protocols";
import { StreamPrerequisiteError } from "../helpers/policy-streams";
import type { PolicyFixture, Principal } from "../helpers/current-policy-fixture";
import type { HarperInstance } from "../helpers/harper-lifecycle";

const ROOT = mkdtempSync(join(tmpdir(), "flair-stdin-closed-"));
const AGENT: Principal = { id: "agent-a", publicKey: "", secretKey: new Uint8Array(64) };
const FIXTURE = {
  harper: {
    httpURL: "http://127.0.0.1:1",
    opsURL: "http://127.0.0.1:2",
    installDir: ROOT,
    ownsInstallDir: true,
    process: { pid: process.pid, exitCode: null, signalCode: null },
  } as unknown as HarperInstance,
} as unknown as PolicyFixture;

/** Answer initialize, then stop reading stdin and exit with a later write still pending. */
const STUB = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method !== "initialize") continue;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub-adapter", version: "1" } },
    }) + "\\n");
    process.stdin.pause();
    process.stderr.write("stub adapter exits after initialization\\n");
    setTimeout(() => process.exit(0), 200);
  }
});
`;

describe("a tools/call after the stdio adapter stops reading", () => {
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

  test("rejects with StreamPrerequisiteError and no uncaught exception", async () => {
    const entry = join(ROOT, "stub-adapter.js");
    writeFileSync(entry, STUB);
    const session = await openStdio(FIXTURE, AGENT, entry);
    try {
      const err = await session
        .call("soul_get", { key: "x".repeat(4 * 1024 * 1024) })
        .then(
          () => { throw new Error("the call answered after the adapter exited"); },
          (e) => e,
        );
      expect(err).toBeInstanceOf(StreamPrerequisiteError);
      expect(err.name).toBe("StreamPrerequisiteError");
      expect(err.message).toContain("stdio tools/call: no answer in 30000 ms; stderr:");
      expect(err.message).toContain("stub adapter exits after initialization");
    } finally {
      session.close();
    }
  }, 60_000);
});
