/**
 * A stdio MCP adapter process that fails to spawn emits `error` on the child
 * process. openStdio must reject with the documented StreamPrerequisiteError,
 * not surface the event as an uncaught exception.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStdio } from "../helpers/policy-protocols";
import { StreamPrerequisiteError } from "../helpers/policy-streams";
import type { PolicyFixture, Principal } from "../helpers/current-policy-fixture";
import type { HarperInstance } from "../helpers/harper-lifecycle";

const ROOT = mkdtempSync(join(tmpdir(), "flair-stdio-spawn-error-"));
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

describe("a stdio adapter process that fails to spawn", () => {
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

  test("rejects openStdio with StreamPrerequisiteError and no uncaught exception", async () => {
    const entry = join(ROOT, "adapter.js");
    writeFileSync(entry, "");
    // openStdio hands PATH to the adapter process; on this PATH `node` does not resolve.
    const path = process.env.PATH;
    process.env.PATH = join(ROOT, "no-such-dir");
    let opening: ReturnType<typeof openStdio>;
    try {
      opening = openStdio(FIXTURE, AGENT, entry);
    } finally {
      process.env.PATH = path;
    }
    const err = await opening.then(
      (session) => { session.close(); throw new Error("openStdio resolved without an adapter process"); },
      (e) => e,
    );
    expect(err).toBeInstanceOf(StreamPrerequisiteError);
    expect(err.name).toBe("StreamPrerequisiteError");
    expect(err.message).toContain("stdio initialize: adapter process error:");
  }, 60_000);
});
