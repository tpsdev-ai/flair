import { expect, mock, spyOn, test } from "bun:test";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/rem.ts";
import { ApiHttpError } from "../../src/lib/auth-resolve.ts";

test("flair rem nightly run-once prints guard refusals and rejects malformed refusals", async () => {
  const output: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { output.push(args.map(String).join(" ")); });
  const exit = spyOn(process, "exit").mockImplementation((() => {}) as never);
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
  const savedPause = process.env.FLAIR_REM_PAUSE;
  const savedAdmin = process.env.FLAIR_ADMIN_PASS;
  delete process.env.FLAIR_REM_PAUSE;
  delete process.env.FLAIR_ADMIN_PASS;
  let scenario = "counts";
  bindCli({
    api: async (method: string, path: string) => {
      if (method === "GET") return [];
      if (path === "/MemoryMaintenance") return { archived: 0, expired: 0 };
      if (path === "/ReflectMemories") throw new ApiHttpError(503, JSON.stringify({
        error: "No generative backend configured. See the models configuration docs.",
      }));
      if (path === "/MemoryDedupStats") {
        if (scenario === "error") throw new ApiHttpError(403, "agent-identity dedup #809");
        if (scenario !== "counts") return {
          clusterCount: null, largestClusterSize: null, totalMemoriesInClusters: null,
          computedAt: "fixture", embeddingSpace: { state: scenario, reason: null },
        };
        return { clusterCount: 0, largestClusterSize: 0, totalMemoriesInClusters: 0, computedAt: "fixture" };
      }
      throw new Error("unexpected route " + path);
    },
    resolveOpsPort: () => 1, credentialOpsPort: () => 1, addSharedCredentialOptions: (command) => command,
    readPortFromConfig: () => null, resolveHttpPort: () => 1, resolveOpsUrlFromTarget: () => { throw new Error("unused"); }, resolveAgentHomeTarget: () => ({ httpPort: 1, opsPort: 1 }), INSTANCE_TARGET_REMEDY: "", humanBytes: String, relativeTime: String,
    DEFAULT_PORT: 1, pkgVersion: "fixture",
  });
  try {
    // "excluded" is a guard state the runner never enumerated: any non-uniform state is a
    // refusal. An empty state (like "uniform") stays an unexpected shape.
    for (scenario of ["counts", "error", "mixed", "unverified", "scan-failed", "excluded", "uniform", ""]) {
      exit.mockClear();
      output.length = 0;
      const program = new Command();
      register(program);
      await program.parseAsync(["rem", "nightly", "run-once", "--agent", "fixture"], { from: "user" });
      const text = output.join("\n");
      expect(text).toContain("Skips:\n  - distillation skipped: no generative backend configured");
      expect(text).toContain("Archived:   0 (validTo-expired + old sessions)");
      expect(text).toContain("Expired:    0 (ephemeral rows past expiresAt)");
      if (["error", "uniform", ""].includes(scenario)) {
        expect(text).toContain("Status:     failed");
        expect(text).toContain(scenario === "error"
          ? "Errors:\n  - dedup: agent-identity dedup #809"
          : "Errors:\n  - dedup: unexpected /MemoryDedupStats response shape");
        expect(exit.mock.calls).toEqual([[1]]);
      } else {
        expect(text).toContain("Status:     completed");
        expect(exit).not.toHaveBeenCalled();
        if (scenario !== "counts") {
          expect(text).toContain(`Dedup:      not computed — embedding space ${scenario} (no new counts were written)`);
        }
      }
    }
    expect(fetchSpy).toHaveBeenCalledTimes(8);
  } finally {
    if (savedPause === undefined) delete process.env.FLAIR_REM_PAUSE; else process.env.FLAIR_REM_PAUSE = savedPause;
    if (savedAdmin === undefined) delete process.env.FLAIR_ADMIN_PASS; else process.env.FLAIR_ADMIN_PASS = savedAdmin;
    log.mockRestore();
    mock.restore();
  }
});

test("rem run-once with an explicit empty adminPass does not fall back to an env admin pass", async () => {
  const output: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { output.push(args.map(String).join(" ")); });
  const exit = spyOn(process, "exit").mockImplementation((() => {}) as never);
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("[]"));
  const savedAdmin = process.env.FLAIR_ADMIN_PASS;
  const savedHdb = process.env.HDB_ADMIN_PASSWORD;
  const savedToken = process.env.FLAIR_TOKEN;
  const savedPause = process.env.FLAIR_REM_PAUSE;
  delete process.env.FLAIR_TOKEN;
  delete process.env.FLAIR_REM_PAUSE;
  process.env.FLAIR_ADMIN_PASS = "flair-rem-pass";
  process.env.HDB_ADMIN_PASSWORD = "hdb-rem-pass";
  const adminCredentials: string[] = [];
  bindCli({
    api: async (method: string, path: string, _body?: unknown, options?: { explicitAdminPass?: string }) => {
      if (options?.explicitAdminPass !== undefined) {
        adminCredentials.push(Buffer.from(`admin:${options.explicitAdminPass}`).toString("base64"));
      }
      if (method === "GET") return [];
      if (path === "/MemoryMaintenance") return { archived: 0, expired: 0 };
      if (path === "/ReflectMemories") throw new ApiHttpError(503, JSON.stringify({
        error: "No generative backend configured. See the models configuration docs.",
      }));
      if (path === "/MemoryDedupStats") return { clusterCount: 0, largestClusterSize: 0, totalMemoriesInClusters: 0, computedAt: "fixture" };
      throw new Error("unexpected route " + path);
    },
    resolveOpsPort: () => 1, credentialOpsPort: () => 1, addSharedCredentialOptions: (command) => command,
    readPortFromConfig: () => null, resolveHttpPort: () => 1, resolveOpsUrlFromTarget: () => { throw new Error("unused"); }, resolveAgentHomeTarget: () => ({ httpPort: 1, opsPort: 1 }), INSTANCE_TARGET_REMEDY: "", humanBytes: String, relativeTime: String,
    DEFAULT_PORT: 1, pkgVersion: "fixture",
  });
  try {
    const program = new Command();
    register(program);
    let runOnce: any = program;
    for (const name of ["rem", "nightly", "run-once"]) {
      runOnce = runOnce.commands.find((c: any) => c.name() === name);
      if (!runOnce) throw new Error(`command not found: ${name}`);
    }
    const handler = (runOnce as any)._actionHandler;
    runOnce.setOptionValue("adminPass", "");
    runOnce.setOptionValue("agent", "fixture");
    runOnce.setOptionValue("opsPort", "1");
    runOnce.setOptionValue("dryRun", false);
    await handler([]);
    expect(exit).not.toHaveBeenCalled();
    expect(output.join("\n")).toContain("Status:     completed");
  } finally {
    if (savedAdmin === undefined) delete process.env.FLAIR_ADMIN_PASS; else process.env.FLAIR_ADMIN_PASS = savedAdmin;
    if (savedHdb === undefined) delete process.env.HDB_ADMIN_PASSWORD; else process.env.HDB_ADMIN_PASSWORD = savedHdb;
    if (savedToken === undefined) delete process.env.FLAIR_TOKEN; else process.env.FLAIR_TOKEN = savedToken;
    if (savedPause === undefined) delete process.env.FLAIR_REM_PAUSE; else process.env.FLAIR_REM_PAUSE = savedPause;
    log.mockRestore();
    fetchSpy.mockRestore();
    mock.restore();
  }
  const flairCred = Buffer.from("admin:flair-rem-pass").toString("base64");
  const hdbCred = Buffer.from("admin:hdb-rem-pass").toString("base64");
  expect(adminCredentials).not.toContain(flairCred);
  expect(adminCredentials).not.toContain(hdbCred);
});
