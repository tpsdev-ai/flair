// Server environment declared by a suite, and what happens to it in external
// mode. A local spawn merges the values (before secret stripping and the
// helper's own overrides); an `undefined` entry removes the variable instead.
// An external service cannot be given them, so startHarper refuses rather than
// silently running against a service configured some other way.
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { copyFileSync, cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildHarperServerEnv, startHarper, stopHarper } from "../helpers/harper-lifecycle.js";
import { replicatedPairUnsupportedReason } from "../helpers/replicated-nodes.js";

const HELPER = pathToFileURL(join(import.meta.dir, "..", "helpers", "harper-lifecycle.ts")).href;
const REPLICATED_NODES = pathToFileURL(
  join(import.meta.dir, "..", "helpers", "replicated-nodes.ts"),
).href;
const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const INGEST_CONFIG = pathToFileURL(join(REPO_ROOT, "test", "bench", "ingest-throughput", "config.ts")).href;
const LME_ARMS = pathToFileURL(join(REPO_ROOT, "test", "bench", "longmemeval", "arms.ts")).href;
const scratch = mkdtempSync(join(tmpdir(), "flair-2710-helper-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Run a script in a fresh process so the helper's module-level env read is the one under test. */
function runScript(
  name: string,
  source: string,
  env: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const path = join(scratch, `${name}.mjs`);
  writeFileSync(path, source);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path], { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`helper script ${name} exceeded 20s: ${stderr}`));
    }, 20_000);
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

describe("buildHarperServerEnv", () => {
  test("declared serverEnv values reach the merge result", () => {
    const env = buildHarperServerEnv(
      { INHERITED: "kept", FLAIR_OAUTH_RATE_LIMIT: "30" },
      { env: { FROM_ENV: "yes" }, serverEnv: { FLAIR_OAUTH_RATE_LIMIT: "1000", FLAIR_TRUSTED_PROXY: "1" } },
    );
    expect(env.INHERITED).toBe("kept");
    expect(env.FROM_ENV).toBe("yes");
    expect(env.FLAIR_OAUTH_RATE_LIMIT).toBe("1000");
    expect(env.FLAIR_TRUSTED_PROXY).toBe("1");
  });

  test("an undefined serverEnv entry removes an allowlisted inherited variable", () => {
    const env = buildHarperServerEnv(
      { KEEP: "kept", FLAIR_MODELS_DIR: "/models" },
      { serverEnv: { FLAIR_MODELS_DIR: undefined } },
    );
    expect(env.KEEP).toBe("kept");
    expect(env).not.toHaveProperty("FLAIR_MODELS_DIR");
  });

  test("an undefined serverEnv entry removes a value supplied through env", () => {
    const env = buildHarperServerEnv(
      {},
      { env: { FLAIR_MCP_SIGNING_KEY_PEM: "from-env" }, serverEnv: { FLAIR_MCP_SIGNING_KEY_PEM: undefined } },
    );
    expect(env).not.toHaveProperty("FLAIR_MCP_SIGNING_KEY_PEM");
  });

  test("an inherited FLAIR_* behaviour switch is absent from the child environment", () => {
    const env = buildHarperServerEnv(
      {
        KEPT: "kept",
        FLAIR_MODELS_DIR: "/models",
        FLAIR_RETRIEVAL_MODE: "bm25-only",
        FLAIR_RATE_LIMIT_ENABLED: "true",
        FLAIR_PUBLIC: "true",
        FLAIR_SOMETHING_NEW: "1",
      },
      {},
    );
    expect(env.KEPT).toBe("kept");
    expect(env.FLAIR_MODELS_DIR).toBe("/models");
    expect(env).not.toHaveProperty("FLAIR_RETRIEVAL_MODE");
    expect(env).not.toHaveProperty("FLAIR_RATE_LIMIT_ENABLED");
    expect(env).not.toHaveProperty("FLAIR_PUBLIC");
    expect(env).not.toHaveProperty("FLAIR_SOMETHING_NEW");
  });

  test("env and serverEnv still pass a FLAIR_* explicitly, and serverEnv wins", () => {
    const env = buildHarperServerEnv(
      { FLAIR_PUBLIC: "inherited" },
      {
        env: { FLAIR_PUBLIC: "from-env", FLAIR_SOMETHING_NEW: "1" },
        serverEnv: { FLAIR_PUBLIC: "from-serverEnv" },
      },
    );
    expect(env.FLAIR_PUBLIC).toBe("from-serverEnv");
    expect(env.FLAIR_SOMETHING_NEW).toBe("1");
  });
});

// The benchmarks set FLAIR_* in their own process env; the filter drops those,
// so each spawn passes them through serverEnv. This probe spawns a child with
// decoy inherited FLAIR_* values, runs the bench env builders through the real
// merge, and checks the merged environment map carries the cell/mode settings.
describe("bench settings passed through serverEnv", () => {
  test("an ingest cell and a LongMemEval mode survive the merged environment map", async () => {
    const { status, stdout, stderr } = await runScript(
      "bench-env",
      `import { buildHarperServerEnv } from ${JSON.stringify(HELPER)};
import { cellHarperOptions } from ${JSON.stringify(INGEST_CONFIG)};
import { retrievalModeHarperOptions } from ${JSON.stringify(LME_ARMS)};
const inherited = {
  KEPT: "kept",
  FLAIR_EMBED_THREADS: "99",
  FLAIR_EMBED_GPU_LAYERS: "99",
  FLAIR_RETRIEVAL_MODE: "vector-only",
  FLAIR_OTHER: "leak",
};
const ingest = buildHarperServerEnv(inherited, cellHarperOptions({ threads: 3, gpuLayers: 0 }));
const lme = buildHarperServerEnv(inherited, retrievalModeHarperOptions("bm25-only"));
console.log("RESULT " + JSON.stringify({
  threads: ingest.FLAIR_EMBED_THREADS,
  gpu: ingest.FLAIR_EMBED_GPU_LAYERS,
  mode: lme.FLAIR_RETRIEVAL_MODE,
  other: ingest.FLAIR_OTHER ?? null,
}));
`,
      {},
    );
    expect(status, stderr).toBe(0);
    const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("RESULT ".length))).toEqual({
      threads: "3",
      gpu: "0",
      mode: "bm25-only",
      other: null,
    });
  }, 30_000);
});

describe("startReplicatedPair", () => {
  // startReplicatedPair refuses before any spawn where a replicated pair cannot
  // start (replicatedPairUnsupportedReason: non-Linux hosts), so this case runs
  // only where it can reach the spawns.
  const pairUnsupported = replicatedPairUnsupportedReason();
  test.skipIf(pairUnsupported !== null)(`passes serverEnv to both node spawns${pairUnsupported ? ` [skipped: ${pairUnsupported}]` : ""}`, async () => {
    const { status, stdout, stderr } = await runScript(
      "pair",
      `import { mock } from "bun:test";
const calls = [];
mock.module(${JSON.stringify(HELPER)}, () => ({
  startHarper: async (opts) => {
    calls.push(opts);
    return { httpURL: "http://127.0.0.1:1", opsURL: "http://127.0.0.1:2", installDir: "", process: null,
      admin: { username: "admin", password: "x" }, external: false, ownsInstallDir: false };
  },
  stopHarper: async () => {},
}));
process.env.FLAIR_TEST_HARPER_PRO_DIR = "/nonexistent";
const { startReplicatedPair } = await import(${JSON.stringify(REPLICATED_NODES)});
const pair = await startReplicatedPair({
  serverEnv: { FLAIR_MCP_OAUTH: "true", FLAIR_MCP_SIGNING_KEY_PEM: undefined },
});
console.log("RESULT " + JSON.stringify(calls.map((c) => ({
  host: c.nodeHostname,
  oauth: c.serverEnv?.FLAIR_MCP_OAUTH,
  hasPin: Object.prototype.hasOwnProperty.call(c.serverEnv ?? {}, "FLAIR_MCP_SIGNING_KEY_PEM"),
  pin: c.serverEnv?.FLAIR_MCP_SIGNING_KEY_PEM ?? null,
}))));
await pair.stop();
`,
      {},
    );
    expect(status, stderr).toBe(0);
    const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
    expect(line).toBeDefined();
    const calls = JSON.parse(line!.slice("RESULT ".length)) as Array<{
      host: string;
      oauth: string;
      hasPin: boolean;
      pin: null;
    }>;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.oauth).toBe("true");
      expect(call.hasPin).toBe(true);
      expect(call.pin).toBeNull();
    }
    expect(calls[0]!.host).not.toBe(calls[1]!.host);
  }, 30_000);
});

// A real Harper proves the declared fixture reaches the child, not just the
// merge result. FLAIR_MCP_OAUTH has its source in `env`; both boots declare the
// same serverEnv fixture. The positive control keeps the env-supplied flag and
// /mcp mounts (401 without a token); the removal boot differs only by the
// undefined serverEnv entry, and /mcp is absent (404).
describe("serverEnv removal in a spawned Harper", () => {
  const MOUNT_ENV: Record<string, string> = { FLAIR_MCP_OAUTH: "true" };
  const MOUNT_FIXTURE: Record<string, string | undefined> = {
    FLAIR_MCP_ISSUER: "https://removal.flair.test",
    OAUTH_GITHUB_CLIENT_ID: "removal-client-id",
    OAUTH_GITHUB_CLIENT_SECRET: "removal-client-secret",
    OAUTH_GITHUB_REDIRECT_URI: "https://removal.flair.test/oauth",
    FLAIR_MCP_NO_AUTOSTART: undefined,
  };

  /** Boot the shipped config with `env` and `serverEnv` declared and return the /mcp status. */
  async function mcpStatusWithServerEnv(
    prefix: string,
    opts: { env?: Record<string, string>; serverEnv: Record<string, string | undefined> },
  ): Promise<number> {
    const workDir = mkdtempSync(join(tmpdir(), prefix));
    symlinkSync(join(REPO_ROOT, "node_modules"), join(workDir, "node_modules"));
    symlinkSync(join(REPO_ROOT, "dist"), join(workDir, "dist"));
    cpSync(join(REPO_ROOT, "schemas"), join(workDir, "schemas"), { recursive: true });
    copyFileSync(join(REPO_ROOT, "config.yaml"), join(workDir, "config.yaml"));
    let harper: Awaited<ReturnType<typeof startHarper>> | undefined;
    try {
      harper = await startHarper({
        cwd: workDir,
        harperBinDir: REPO_ROOT,
        env: opts.env,
        serverEnv: opts.serverEnv,
      });
      const res = await fetch(`${harper.httpURL}/mcp`, { signal: AbortSignal.timeout(10_000) });
      return res.status;
    } finally {
      if (harper) await stopHarper(harper);
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  test("positive control: with the flag supplied through env, /mcp mounts", async () => {
    expect(await mcpStatusWithServerEnv("flair-2710-kept-", { env: MOUNT_ENV, serverEnv: MOUNT_FIXTURE })).toBe(401);
  }, 180_000);

  test("an undefined serverEnv entry removes the env-supplied variable in the child", async () => {
    expect(
      await mcpStatusWithServerEnv("flair-2710-removed-", {
        env: MOUNT_ENV,
        serverEnv: { ...MOUNT_FIXTURE, FLAIR_MCP_OAUTH: undefined },
      }),
    ).toBe(404);
  }, 180_000);
});

// An inherited behaviour setting must not reach a locally spawned Harper. The
// test process exports FLAIR_RETRIEVAL_MODE=bm25-only and declares nothing for
// the child; the child's /HealthDetail still reports the default mode. External
// mode (HARPER_HTTP_URL set) cannot prove a local spawn, so skip it there.
describe("an inherited FLAIR_* setting in a spawned Harper", () => {
  const externalMode = Boolean(process.env.HARPER_HTTP_URL);
  test.skipIf(externalMode)(
    `an inherited retrieval mode does not reach the child${externalMode ? " [skipped: external HARPER_HTTP_URL]" : ""}`,
    async () => {
    const savedMode = process.env.FLAIR_RETRIEVAL_MODE;
    const savedHybrid = process.env.FLAIR_HYBRID_RETRIEVAL;
    process.env.FLAIR_RETRIEVAL_MODE = "bm25-only";
    delete process.env.FLAIR_HYBRID_RETRIEVAL;
    let harper: Awaited<ReturnType<typeof startHarper>> | undefined;
    try {
      harper = await startHarper({ cwd: REPO_ROOT });
      const res = await fetch(`${harper.httpURL}/HealthDetail`, {
        headers: { Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`) },
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { retrievalMode?: string };
      expect(body.retrievalMode).toBe("hybrid");
    } finally {
      if (savedMode === undefined) delete process.env.FLAIR_RETRIEVAL_MODE;
      else process.env.FLAIR_RETRIEVAL_MODE = savedMode;
      if (savedHybrid === undefined) delete process.env.FLAIR_HYBRID_RETRIEVAL;
      else process.env.FLAIR_HYBRID_RETRIEVAL = savedHybrid;
      if (harper) await stopHarper(harper);
    }
    },
    180_000,
  );
});

describe("external mode", () => {
  test("a non-empty serverEnv refuses and names every variable without its value", async () => {
    const { status, stderr } = await runScript(
      "refuse",
      `import { startHarper } from ${JSON.stringify(HELPER)};
try {
  await startHarper({ serverEnv: { FLAIR_OAUTH_RATE_LIMIT: "1000", FLAIR_TRUSTED_PROXY: "1" } });
  console.log("STARTED");
} catch (err) {
  console.error(err.message);
  process.exit(3);
}
`,
      { HARPER_HTTP_URL: "http://127.0.0.1:1" },
    );
    expect(status).toBe(3);
    expect(stderr).toContain("FLAIR_OAUTH_RATE_LIMIT");
    expect(stderr).toContain("FLAIR_TRUSTED_PROXY");
    expect(stderr).not.toContain("FLAIR_OAUTH_RATE_LIMIT=");
    expect(stderr).not.toContain("FLAIR_TRUSTED_PROXY=");
    expect(stderr).toContain("HARPER_HTTP_URL");
  }, 15_000);

  test("a declared value never appears in the refusal, only the variable name", async () => {
    const secret = "fixture-secret-3c9a";
    const { status, stderr } = await runScript(
      "refuse-secret",
      `import { startHarper } from ${JSON.stringify(HELPER)};
try {
  await startHarper({ serverEnv: { FLAIR_MCP_SIGNING_KEY_PEM: ${JSON.stringify(secret)} } });
  console.log("STARTED");
} catch (err) {
  console.error(err.message);
  process.exit(3);
}
`,
      { HARPER_HTTP_URL: "http://127.0.0.1:1" },
    );
    expect(status).toBe(3);
    expect(stderr).toContain("FLAIR_MCP_SIGNING_KEY_PEM");
    expect(stderr).not.toContain(secret);
  }, 15_000);

  test("an undefined entry refuses in external mode and is named", async () => {
    const { status, stderr } = await runScript(
      "refuse-undefined",
      `import { startHarper } from ${JSON.stringify(HELPER)};
try {
  await startHarper({ serverEnv: { FLAIR_MCP_SIGNING_KEY_PEM: undefined } });
  console.log("STARTED");
} catch (err) {
  console.error(err.message);
  process.exit(3);
}
`,
      { HARPER_HTTP_URL: "http://127.0.0.1:1" },
    );
    expect(status).toBe(3);
    expect(stderr).toContain("FLAIR_MCP_SIGNING_KEY_PEM");
    expect(stderr).toContain("HARPER_HTTP_URL");
  }, 15_000);

  test("opsBindHost refuses in external mode before any probe, naming the option and its value", async () => {
    const { status, stdout, stderr } = await runScript(
      "refuse-ops-bind-host",
      `import { startHarper } from ${JSON.stringify(HELPER)};
try {
  await startHarper({ opsBindHost: "127.0.0.1" });
  console.log("STARTED");
} catch (err) {
  console.error(err.message);
  process.exit(3);
}
`,
      { HARPER_HTTP_URL: "http://127.0.0.1:1" },
    );
    expect(status).toBe(3);
    expect(stderr).toContain("external HARPER_HTTP_URL cannot honor opsBindHost: 127.0.0.1");
    expect(stdout).not.toContain("STARTED");
    expect(stderr).not.toContain("STARTED");
  }, 15_000);

  test("without serverEnv it connects to the external service as before", async () => {
    const http = createServer((_req, res) => res.end("ok"));
    const ops = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => ops.listen(0, "127.0.0.1", resolve));
    const httpURL = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const opsURL = `http://127.0.0.1:${(ops.address() as AddressInfo).port}`;
    try {
      const { status, stdout, stderr } = await runScript(
        "external",
        `import { startHarper } from ${JSON.stringify(HELPER)};
const instance = await startHarper();
console.log("RESULT " + JSON.stringify({
  external: instance.external,
  hasProcess: instance.process !== null,
  httpURL: instance.httpURL,
  opsURL: instance.opsURL,
}));
`,
        { HARPER_HTTP_URL: httpURL, HARPER_OPS_URL: opsURL },
      );
      expect(status, stderr).toBe(0);
      const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
      expect(line).toBeDefined();
      expect(JSON.parse(line!.slice("RESULT ".length))).toEqual({
        external: true,
        hasProcess: false,
        httpURL,
        opsURL,
      });
    } finally {
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await new Promise<void>((resolve) => ops.close(() => resolve()));
    }
  }, 20_000);
});
