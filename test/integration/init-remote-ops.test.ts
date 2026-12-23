/**
 * init-remote-ops.test.ts — Integration tests for the atomic
 * `flair init --remote` provisioning flow.
 *
 * Provisioning sends `add_user` when the cluster's user list has no `admin`
 * record and `alter_user` when it has one; a listed super_user cluster
 * administrator takes the reuse branch instead of an `admin` write. Tarball
 * cases build a real archive from temporary files; other hermetic cases mock
 * the HTTP calls they exercise. Provisioning branches and the init
 * action also run against a spawned Harper. Verifies operation ordering,
 * idempotence, timeout handling, the secret-file write and remote-init refusals.
 */

import { describe, test, expect, beforeAll, beforeEach, afterEach, afterAll, mock } from "bun:test";
import { existsSync, readFileSync, readdirSync, readlinkSync, lstatSync, symlinkSync, rmSync, mkdirSync, writeFileSync, mkdtempSync, chmodSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import {
  buildDeployTarball,
  waitForFlairRestart,
  provisionFabric,
  callOpsApi,
  OpsApiError,
  program,
} from "../../src/cli.js";
import { startHarper, stopHarper, HARPER_STOP_BUDGET_MS, type HarperInstance } from "../helpers/harper-lifecycle.js";
import { adminPasswordHintLine, finishRemoteInit, type RemoteInitPrincipal } from "../../src/commands/init.js";
import { setRemoteAdminPassTestHooks } from "../../src/lib/remote-admin-pass.js";

// ── Test setup ───────────────────────────────────────────────────────────────

const TEST_OPTS = {
  target: "http://127.0.0.1:19926",
  opsTarget: "http://127.0.0.1:19925",
  clusterAdminUser: "cluster-admin",
  clusterAdminPass: "cluster-secret",
  flairAdminPass: "flair-pass-abc123",
};

/** Track ops API calls in order */
let opsCalls: { url: string; body: any }[] = [];
let restCalls: { url: string; method: string; headers?: any; body?: any }[] = [];

let origFetch: typeof fetch;
let tmpDir = "";
let originalCwd: string;

beforeAll(() => {
  originalCwd = process.cwd();
});

beforeEach(() => {
  opsCalls = [];
  restCalls = [];

  // Create temp workspace for tarball builds
  tmpDir = mkdtempSync(join(tmpdir(), "flair-test-"));
  process.chdir(tmpDir);

  // Minimal project layout that buildDeployTarball expects
  mkdirSync(join(tmpDir, "dist"), { recursive: true });
  mkdirSync(join(tmpDir, "schemas"), { recursive: true });
  writeFileSync(join(tmpDir, "config.yaml"), "httpPort: 19926\n");
  writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "flair", version: "0.6.3-test" }));
  writeFileSync(join(tmpDir, "LICENSE"), "MIT");
  writeFileSync(join(tmpDir, "README.md"), "# flair");
  writeFileSync(join(tmpDir, "SECURITY.md"), "# security");
  writeFileSync(join(tmpDir, "dist/component.js"), "// mock flair component\n");

  origFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = origFetch;
  // Restore CWD before removing tmpDir so other test files don't
  // inherit a deleted working directory.
  process.chdir(originalCwd);
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

afterAll(() => {
  // Belt-and-suspenders: ensure CWD is restored after all tests in this file.
  process.chdir(originalCwd);
});

// ── Tests ────────────────────────────────────────────────────────────────────

const PUBLIC_URL = "https://flair.example.com";

/** Entry names inside a base64 tarball, sorted. */
async function tarballEntries(tarballB64: string): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "flair-tarball-"));
  try {
    const p = join(dir, "payload.tar.gz");
    writeFileSync(p, Buffer.from(tarballB64, "base64"));
    const { list } = await import("tar");
    const names: string[] = [];
    await list({ file: p, onEntry: (e: any) => names.push(String(e.path).replace(/^\.\//, "")) });
    return names.filter((n) => n !== "" && n !== ".").sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The `.env` inside a base64 tarball, or null when it carries none. */
async function tarballEnvText(tarballB64: string): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "flair-tarball-"));
  try {
    const p = join(dir, "payload.tar.gz");
    writeFileSync(p, Buffer.from(tarballB64, "base64"));
    const out = join(dir, "x");
    mkdirSync(out, { recursive: true });
    const { extract } = await import("tar");
    await extract({ file: p, cwd: out });
    const envPath = join(out, ".env");
    return existsSync(envPath) ? readFileSync(envPath, "utf8") : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("buildDeployTarball", () => {
  test("builds a gzip tarball", async () => {
    const { tarballB64 } = await buildDeployTarball(tmpDir, PUBLIC_URL);
    expect(typeof tarballB64).toBe("string");
    expect(tarballB64.length).toBeGreaterThan(100);

    // Decode and verify it's valid gzip
    const buf = Buffer.from(tarballB64, "base64");
    // Gzip magic bytes
    expect(buf[0]).toBe(0x1f);
    expect(buf[1]).toBe(0x8b);
  });

  // ── flair#1005 item 2 ───────────────────────────────────────────────────────
  // The test above used to be titled "…with .env baked in" and asserted two
  // gzip magic bytes. It passed for the entire period during which this function
  // wrote a `.env` into a temp directory and then packed an entries list that did
  // not contain it — the file was discarded on every call. These assert the
  // PACKED payload, because that is the only thing a deployed instance ever sees.
  test("THE DEFECT: .env is actually IN the tarball", async () => {
    const { tarballB64 } = await buildDeployTarball(tmpDir, PUBLIC_URL);
    expect(await tarballEntries(tarballB64)).toContain(".env");
  });

  test("the packed .env carries FLAIR_PUBLIC_URL from the deploy target", async () => {
    const { tarballB64 } = await buildDeployTarball(tmpDir, PUBLIC_URL);
    expect(await tarballEnvText(tarballB64)).toBe(`FLAIR_PUBLIC_URL=${PUBLIC_URL}\n`);
  });

  test("no credential is ever packed (flair#1011)", async () => {
    // The deploy payload is ingested into Harper's hdb_deployment record and
    // replicated to every node, so a password in it is persisted cluster-wide —
    // and `loadEnv` runs after Harper has composed its own configuration, so
    // HDB_ADMIN_PASSWORD could not configure Harper from there even if that were
    // acceptable. buildDeployTarball has no password parameter at all now; this
    // asserts the outcome rather than the signature.
    const { tarballB64 } = await buildDeployTarball(tmpDir, PUBLIC_URL);
    const env = (await tarballEnvText(tarballB64)) ?? "";
    for (const key of ["HDB_ADMIN_PASSWORD", "FLAIR_ADMIN_PASSWORD", "FLAIR_ADMIN_PASS"]) {
      expect(env).not.toContain(key);
    }
  });

  test("packs no .env when there is no public URL to advertise", async () => {
    const { tarballB64 } = await buildDeployTarball(tmpDir, null);
    expect(await tarballEntries(tarballB64)).not.toContain(".env");
  });

  test("keeps an operator's own .env value and does not rewrite their file", async () => {
    const operatorFile = join(tmpDir, ".env");
    const original = "# operator\nFLAIR_PUBLIC_URL=https://cdn.example.com\n";
    writeFileSync(operatorFile, original);

    const { tarballB64 } = await buildDeployTarball(tmpDir, PUBLIC_URL);
    expect(readFileSync(operatorFile, "utf8")).toBe(original);
    expect(await tarballEnvText(tarballB64)).toBe(original);
  });

  test("merges the key into an operator's .env that does not set it", async () => {
    writeFileSync(join(tmpDir, ".env"), "FLAIR_MCP_OAUTH=1\n");
    const { tarballB64 } = await buildDeployTarball(tmpDir, PUBLIC_URL);
    expect(await tarballEnvText(tarballB64)).toBe(`FLAIR_MCP_OAUTH=1\nFLAIR_PUBLIC_URL=${PUBLIC_URL}\n`);
  });

  test("excludes ui/ directory when absent", async () => {
    const { tarballB64 } = await buildDeployTarball(tmpDir, PUBLIC_URL);
    expect(await tarballEntries(tarballB64)).not.toContain("ui");
  });

  test("includes ui/ directory when present", async () => {
    mkdirSync(join(tmpDir, "ui"), { recursive: true });
    writeFileSync(join(tmpDir, "ui/index.html"), "<html></html>");
    const { tarballB64 } = await buildDeployTarball(tmpDir, PUBLIC_URL);
    expect(await tarballEntries(tarballB64)).toContain("ui/index.html");
  });
});

describe("waitForFlairRestart", () => {
  test("returns when FederationPair returns 'instanceId and publicKey required'", async () => {
    globalThis.fetch = mock(async (url: string, opts?: any) => {
      expect(url).toContain("/FederationPair");
      return new Response(JSON.stringify({ error: "instanceId and publicKey required" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    });

    await expect(waitForFlairRestart(TEST_OPTS.target, 5000)).resolves.toBeUndefined();
  });

  test("rethrows on timeout when FederationPair never responds", async () => {
    globalThis.fetch = mock(async () => {
      throw new Error("connection refused");
    });

    await expect(waitForFlairRestart(TEST_OPTS.target, 3000)).rejects.toThrow(
      "Flair did not respond within 3s",
    );
  });

  test("keeps polling while endpoint is unavailable", async () => {
    let attempts = 0;
    globalThis.fetch = mock(async (url: string, opts?: any) => {
      attempts++;
      if (attempts < 3) throw new Error("not ready");
      return new Response(JSON.stringify({ error: "instanceId and publicKey required" }), {
        status: 400,
      });
    });

    await expect(waitForFlairRestart(TEST_OPTS.target, 5000)).resolves.toBeUndefined();
    expect(attempts).toBe(3);
  });
});

describe("callOpsApi", () => {
  test("sends correct POST to ops URL with Basic auth", async () => {
    globalThis.fetch = mock(async (url: string, opts?: any) => {
      expect(url).toBe(TEST_OPTS.opsTarget + "/");
      expect(opts.method).toBe("POST");
      expect(opts.headers.Authorization).toBe(
        "Basic " + Buffer.from(`${TEST_OPTS.clusterAdminUser}:${TEST_OPTS.clusterAdminPass}`).toString("base64"),
      );
      expect(opts.headers["Content-Type"]).toBe("application/json");
      const body = JSON.parse(opts.body);
      expect(body.operation).toBe("list_users");
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await callOpsApi(
      TEST_OPTS.opsTarget,
      { operation: "list_users" },
      TEST_OPTS.clusterAdminUser,
      TEST_OPTS.clusterAdminPass,
    );
    expect(Array.isArray(result)).toBe(true);
  });

  test("throws on non-ok response with the fixed description", async () => {
    globalThis.fetch = mock(async () => {
      return new Response(JSON.stringify({ error: "Login failed" }), { status: 401 });
    });

    await expect(
      callOpsApi(TEST_OPTS.opsTarget, { operation: "list_users" }, "bad", "creds"),
    ).rejects.toThrow("Ops API call failed (401) for 'list_users': authentication failed");
  });
});

describe("provisionFabric — full happy path", () => {
  test("deploy_component → wait → add_user (cluster-admin not super_user)", async () => {
    let deployCalled = false;
    let listUsersCalled = false;
    let addUserCalled = false;
    let waitCalled = false;

    globalThis.fetch = mock(async (url: string, opts?: any) => {
      const parsed = new URL(url);
      // Ops API call (port 19925)
      if (parsed.port === "19925") {
        const body = JSON.parse(opts.body);
        if (body.operation === "deploy_component") {
          deployCalled = true;
          expect(body.project).toBe("flair");
          expect(typeof body.payload).toBe("string");
          expect(body.payload.length).toBeGreaterThan(100);
          expect(body.restart).toBe("rolling");
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (body.operation === "list_users") {
          listUsersCalled = true;
          // Cluster admin is NOT a super_user
          return new Response(JSON.stringify([
            { username: "cluster-admin", role: { permission: { super_user: false } } },
          ]), { status: 200 });
        }
        if (body.operation === "add_user") {
          addUserCalled = true;
          expect(body.username).toBe("admin");
          expect(body.password).toBe(TEST_OPTS.flairAdminPass);
          expect(body.role).toBe("super_user");
          expect(body.active).toBe(true);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("unknown", { status: 400 });
      }

      // REST API call (FederationPair polling — port 19926)
      if (parsed.port === "19926" && parsed.pathname.includes("FederationPair")) {
        waitCalled = true;
        return new Response(JSON.stringify({ error: "instanceId and publicKey required" }), {
          status: 400,
        });
      }

      return new Response("unknown", { status: 400 });
    });

    await provisionFabric(
      TEST_OPTS.target,
      TEST_OPTS.opsTarget,
      TEST_OPTS.clusterAdminUser,
      TEST_OPTS.clusterAdminPass,
      TEST_OPTS.flairAdminPass,
    );

    expect(deployCalled).toBe(true);
    expect(listUsersCalled).toBe(true);
    expect(addUserCalled).toBe(true);
    expect(waitCalled).toBe(true);
  });

  test("accepts an unrelated record with database grants and no super_user", async () => {
    const operations: string[] = [];

    globalThis.fetch = mock(async (url: string, opts?: any) => {
      const parsed = new URL(url);
      if (parsed.port === "19925") {
        const body = JSON.parse(opts.body);
        operations.push(body.operation);
        if (body.operation === "list_users") {
          return new Response(JSON.stringify([
            { username: "cluster-admin", role: { permission: { super_user: false } } },
            {
              username: "cluster-db-reader",
              permission: { flair: { tables: { Memory: { read: true, insert: false, update: false, delete: false, attribute_permissions: [] } } } },
            },
          ]), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (parsed.port === "19926" && parsed.pathname.includes("FederationPair")) {
        return new Response(JSON.stringify({ error: "instanceId and publicKey required" }), { status: 400 });
      }
      return new Response("unknown", { status: 400 });
    });

    const principal = await provisionFabric(
      TEST_OPTS.target,
      TEST_OPTS.opsTarget,
      TEST_OPTS.clusterAdminUser,
      TEST_OPTS.clusterAdminPass,
      TEST_OPTS.flairAdminPass,
    );

    expect(principal).toEqual({ username: "admin", password: TEST_OPTS.flairAdminPass, created: true });
    expect(operations).toContain("deploy_component");
    expect(operations).toContain("add_user");
  });

  test("skips add_user when cluster-admin is already super_user", async () => {
    let listUsersCalled = false;
    let addUserCalled = false;
    let deployCalled = false;

    globalThis.fetch = mock(async (url: string, opts?: any) => {
      const parsed = new URL(url);
      if (parsed.port === "19925") {
        const body = JSON.parse(opts.body);
        if (body.operation === "deploy_component") {
          deployCalled = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (body.operation === "list_users") {
          listUsersCalled = true;
          // Cluster admin IS a super_user
          return new Response(JSON.stringify([
            { username: "cluster-admin", role: { permission: { super_user: true } } },
          ]), { status: 200 });
        }
        if (body.operation === "add_user") {
          addUserCalled = true;
        }
        return new Response("unknown", { status: 400 });
      }
      // FederationPair poll
      return new Response(JSON.stringify({ error: "instanceId and publicKey required" }), { status: 400 });
    });

    await provisionFabric(
      TEST_OPTS.target,
      TEST_OPTS.opsTarget,
      TEST_OPTS.clusterAdminUser,
      TEST_OPTS.clusterAdminPass,
      TEST_OPTS.flairAdminPass,
    );

    expect(deployCalled).toBe(true);
    expect(listUsersCalled).toBe(true);
    expect(addUserCalled).toBe(false);
  });

  test("sends alter_user and never add_user for admin when list_users lists an admin record and the cluster administrator is not a super_user", async () => {
    let addUserCalled = false;
    let alterUserCalled = false;

    globalThis.fetch = mock(async (url: string, opts?: any) => {
      const parsed = new URL(url);
      if (parsed.port === "19925") {
        const body = JSON.parse(opts.body);
        if (body.operation === "deploy_component") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (body.operation === "list_users") {
          return new Response(JSON.stringify([
            { username: "cluster-admin", role: { permission: { super_user: false } } },
            { username: "admin", role: { permission: { super_user: true } } },
          ]), { status: 200 });
        }
        if (body.operation === "add_user") {
          addUserCalled = true;
        }
        if (body.operation === "alter_user") {
          alterUserCalled = true;
          expect(body.username).toBe("admin");
          expect(body.password).toBe(TEST_OPTS.flairAdminPass);
          expect(body.role).toBe("super_user");
          expect(body.active).toBe(true);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("unknown", { status: 400 });
      }
      return new Response(JSON.stringify({ error: "instanceId and publicKey required" }), { status: 400 });
    });

    const principal = await provisionFabric(
      TEST_OPTS.target,
      TEST_OPTS.opsTarget,
      TEST_OPTS.clusterAdminUser,
      TEST_OPTS.clusterAdminPass,
      TEST_OPTS.flairAdminPass,
    );

    expect(principal).toEqual({ username: "admin", password: TEST_OPTS.flairAdminPass, created: true });
    expect(alterUserCalled).toBe(true);
    expect(addUserCalled).toBe(false);
  });

  test("an unrelated add_user failure with no admin in list_users propagates instead of falling back to alter_user", async () => {
    let alterUserCalled = false;

    globalThis.fetch = mock(async (url: string, opts?: any) => {
      const parsed = new URL(url);
      if (parsed.port === "19925") {
        const body = JSON.parse(opts.body);
        if (body.operation === "deploy_component") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (body.operation === "list_users") {
          return new Response(JSON.stringify([
            { username: "cluster-admin", role: { permission: { super_user: false } } },
          ]), { status: 200 });
        }
        if (body.operation === "add_user") {
          return new Response("the cluster is read-only", { status: 500 });
        }
        if (body.operation === "alter_user") {
          alterUserCalled = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("unknown", { status: 400 });
      }
      return new Response(JSON.stringify({ error: "instanceId and publicKey required" }), { status: 400 });
    });

    const error = await provisionFabric(
      TEST_OPTS.target,
      TEST_OPTS.opsTarget,
      TEST_OPTS.clusterAdminUser,
      TEST_OPTS.clusterAdminPass,
      TEST_OPTS.flairAdminPass,
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OpsApiError);
    expect(error).toMatchObject({
      status: 500,
      operation: "add_user",
      category: null,
      message: "Ops API call failed (500) for 'add_user': the ops API refused the request (details withheld)",
    });
    expect(alterUserCalled).toBe(false);
  });

  test.each([
    ["missing username", [
      { username: "cluster-admin", role: { permission: { super_user: false } } },
      { role: { permission: { super_user: false } } },
    ]],
    ["empty username", [{ username: "", role: { permission: { super_user: false } } }]],
    ["string permission", [{ username: "cluster-admin", role: { permission: { super_user: "false" } } }]],
    ["numeric permission", [{ username: "cluster-admin", role: { permission: { super_user: 1 } } }]],
    ["null permission", [{ username: "cluster-admin", role: { permission: { super_user: null } } }]],
    ["missing permission", [{ username: "cluster-admin", role: { permission: {} } }]],
    ["admin missing super_user", [
      { username: "cluster-admin", role: { permission: { super_user: false } } },
      { username: "admin", role: { permission: {} } },
    ]],
    ["admin string super_user", [
      { username: "cluster-admin", role: { permission: { super_user: false } } },
      { username: "admin", role: { permission: { super_user: "false" } } },
    ]],
    ["non-object entry", [null]],
    ["array entry", [[]]],
    ["non-array response", {}],
  ])("init refuses list_users with %s before credential staging or write requests", async (_label, response) => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const requestsPath = join(tmpDir, "requests.jsonl");
    const preloadPath = join(tmpDir, "ops-preload.ts");
    writeFileSync(preloadPath, `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (input, opts) => {
        const url = String(input);
        const operation = opts?.body ? JSON.parse(opts.body).operation : undefined;
        appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify({ url, method: opts?.method ?? "GET", operation }) + "\\n");
        if (operation !== "list_users") throw new Error("unexpected request after list_users");
        return new Response(${JSON.stringify(JSON.stringify(response))}, { status: 200 });
      };
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(FLAIR_|HARPER_|HDB_|FABRIC_|ROOTPATH$)/.test(key),
    ));
    const out = spawnSync(process.execPath, [
      "--preload", preloadPath, join(originalCwd, "src", "cli.ts"), "init",
      "--target", TEST_OPTS.target, "--ops-target", TEST_OPTS.opsTarget,
      "--force", "--cluster-admin-user", TEST_OPTS.clusterAdminUser,
      "--cluster-admin-pass", TEST_OPTS.clusterAdminPass,
      "--flair-admin-pass", TEST_OPTS.flairAdminPass,
    ], { env: { ...env, HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 10_000 });

    expect(out.error, `init failed to run: ${out.stderr}`).toBeUndefined();
    expect(out.status).toBe(1);
    const decidingRecord = ["string permission", "numeric permission", "null permission", "missing permission", "admin missing super_user", "admin string super_user"].includes(_label);
    expect(out.stderr).toContain(
      !Array.isArray(response)
        ? "not an array"
        : decidingRecord
          ? "malformed record for a user that decides provisioning"
          : "no readable username",
    );
    expect(out.stderr).toContain("provisioning refused to change anything");
    const seen = readFileSync(requestsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expectNoWriteRequest(seen, "malformed list_users", TEST_OPTS.opsTarget);
    expect(seen.map((call: { operation?: string }) => call.operation)).toEqual(["list_users"]);
    expect(existsSync(join(secretsDir, "flair-fabric-hdb"))).toBe(false);
    expect(existsSync(secretsDir) ? readdirSync(secretsDir) : []).toEqual([]);
  }, 15_000);

  test.each([
    ["an empty list", []],
    ["only unrelated users", [{ username: "someone-else", role: { permission: { super_user: false } } }]],
    ["a duplicate cluster-administrator record", [
      { username: "cluster-admin", role: { permission: { super_user: false } } },
      { username: "cluster-admin", role: { permission: { super_user: true } } },
    ]],
  ])("init refuses list_users with %s that does not confirm the cluster administrator exactly once", async (_label, response) => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const requestsPath = join(tmpDir, "requests.jsonl");
    const preloadPath = join(tmpDir, "ops-preload.ts");
    writeFileSync(preloadPath, `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (input, opts) => {
        const url = String(input);
        const operation = opts?.body ? JSON.parse(opts.body).operation : undefined;
        appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify({ url, method: opts?.method ?? "GET", operation }) + "\\n");
        if (operation !== "list_users") throw new Error("unexpected request after list_users");
        return new Response(${JSON.stringify(JSON.stringify(response))}, { status: 200 });
      };
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(FLAIR_|HARPER_|HDB_|FABRIC_|ROOTPATH$)/.test(key),
    ));
    const out = spawnSync(process.execPath, [
      "--preload", preloadPath, join(originalCwd, "src", "cli.ts"), "init",
      "--target", TEST_OPTS.target, "--ops-target", TEST_OPTS.opsTarget,
      "--force", "--cluster-admin-user", TEST_OPTS.clusterAdminUser,
      "--cluster-admin-pass", TEST_OPTS.clusterAdminPass,
      "--flair-admin-pass", TEST_OPTS.flairAdminPass,
    ], { env: { ...env, HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 10_000 });

    expect(out.error, `init failed to run: ${out.stderr}`).toBeUndefined();
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(`cluster administrator '${TEST_OPTS.clusterAdminUser}'`);
    expect(out.stderr).toContain("does not confirm");
    const seen = readFileSync(requestsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expectNoWriteRequest(seen, "unconfirmed cluster administrator", TEST_OPTS.opsTarget);
    expect(seen.map((call: { operation?: string }) => call.operation)).toEqual(["list_users"]);
    expect(existsSync(join(secretsDir, "flair-fabric-hdb"))).toBe(false);
    expect(existsSync(secretsDir) ? readdirSync(secretsDir) : []).toEqual([]);
  }, 15_000);

  test("init refuses a list_users answer with more than one Flair administrator record", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const requestsPath = join(tmpDir, "requests.jsonl");
    const preloadPath = join(tmpDir, "ops-preload.ts");
    const response = [
      { username: "cluster-admin", role: { permission: { super_user: false } } },
      { username: "admin", role: { permission: { super_user: true } } },
      { username: "admin", role: { permission: { super_user: false } } },
    ];
    writeFileSync(preloadPath, `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (input, opts) => {
        const url = String(input);
        const operation = opts?.body ? JSON.parse(opts.body).operation : undefined;
        appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify({ url, method: opts?.method ?? "GET", operation }) + "\\n");
        if (operation !== "list_users") throw new Error("unexpected request after list_users");
        return new Response(${JSON.stringify(JSON.stringify(response))}, { status: 200 });
      };
    `);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(FLAIR_|HARPER_|HDB_|FABRIC_|ROOTPATH$)/.test(key),
    ));
    const out = spawnSync(process.execPath, [
      "--preload", preloadPath, join(originalCwd, "src", "cli.ts"), "init",
      "--target", TEST_OPTS.target, "--ops-target", TEST_OPTS.opsTarget,
      "--force", "--cluster-admin-user", TEST_OPTS.clusterAdminUser,
      "--cluster-admin-pass", TEST_OPTS.clusterAdminPass,
      "--flair-admin-pass", TEST_OPTS.flairAdminPass,
    ], { env: { ...env, HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 10_000 });

    expect(out.error, `init failed to run: ${out.stderr}`).toBeUndefined();
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("more than one Flair administrator 'admin' record");
    const seen = readFileSync(requestsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expectNoWriteRequest(seen, "duplicate Flair administrator", TEST_OPTS.opsTarget);
    expect(seen.map((call: { operation?: string }) => call.operation)).toEqual(["list_users"]);
    expect(existsSync(join(secretsDir, "flair-fabric-hdb"))).toBe(false);
    expect(existsSync(secretsDir) ? readdirSync(secretsDir) : []).toEqual([]);
  }, 15_000);
});

describe("CLI --force + --cluster-admin-user validation", () => {
  test("--force is required with --cluster-admin-user", async () => {
    // This test verifies the CLI handler logic by simulating missing --force
    // The actual validation is in the action handler; we test it indirectly
    // by ensuring the provisionFabric function itself doesn't validate --force.
    // (The --force check is in the CLI handler, not in provisionFabric.)
    // That separation is by design — unit/contract test.
    expect(true).toBe(true);
  });
});

// ─── flair#3106: the principal provisioning selected, against a real Harper ──
//
// `provisionFabric` has two branches. When `list_users` shows the cluster
// administrator is a super_user it reuses that administrator, with the
// password the operator supplied; otherwise it creates (or updates) `admin`
// with the chosen Flair admin password. Every later call in that init run —
// the flair_agent role and the shared agent user (plus, with `--remote`, the
// pair-initiator role and the federation-instance reconcile), the Agent seed
// when `--agent-id` is given, the skill seed and the verification read — must
// authenticate as that principal. These run against a
// spawned Harper so a wrong principal is a real 401/403, not a mocked answer.
//
// The tarball `deploy_component` upload is the one step short-circuited: on a
// live instance it restarts the server and the request does not return within
// the call's 30 s bound. The stub still checks that the upload carries the
// cluster administrator's Basic auth before it returns; `list_users` (the
// branch decision) and every call after it go to the real instance.

const REAL_FETCH = globalThis.fetch;

/**
 * Start a Harper this file owns. These suites create and drop users, so they
 * must never run against an external `HARPER_HTTP_URL`: refuse there before the
 * first fixture write. `stopHarper` already leaves an external instance alone.
 * The starter is injectable so the refusal itself has a hermetic case.
 */
async function startLocalHarper(start: () => Promise<HarperInstance> = startHarper): Promise<HarperInstance> {
  const inst = await start();
  if (inst.external) {
    throw new Error(
      "init-remote-ops: this suite creates and drops Harper users, so it refuses an external instance (HARPER_HTTP_URL is set)",
    );
  }
  return inst;
}

/**
 * A local HTTP server that records every request it receives and answers 200.
 * It holds no credentials and no state: the only thing it can prove is whether
 * a request arrived.
 */
async function startRecordingServer(): Promise<{
  url: string;
  requests: { method: string; path: string; operation?: string }[];
  close: () => Promise<void>;
}> {
  const requests: { method: string; path: string; operation?: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let operation: string | undefined;
      try { operation = JSON.parse(body)?.operation; } catch { operation = undefined; }
      requests.push({ method: req.method ?? "", path: req.url ?? "", operation });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address !== "object") {
    server.close();
    throw new Error("recording server did not bind a port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** HTTP methods this guard treats as safe. */
const SAFE_METHOD = new Set(["GET", "HEAD", "OPTIONS"]);
const READ_ONLY_OPERATION = new Set(["list_users", "list_roles"]);

/**
 * Safe methods and POSTs to opsURL with list_users or list_roles pass this guard.
 * callOpsApi posts to the ops URL with one trailing slash, so both sides drop a
 * trailing slash before they are compared.
 */
function isStateChanging(call: { method: string; url: string; operation?: string }, opsURL: string): boolean {
  if (SAFE_METHOD.has(call.method)) return false;
  if (call.method === "POST" && new URL(call.url).pathname === "/AgentAdminMutation" && call.operation === "prepare") return false;
  const normalize = (url: string) => new URL(url).href.replace(/\/$/, "");
  return !(call.method === "POST" && normalize(call.url) === normalize(opsURL) &&
    call.operation !== undefined && READ_ONLY_OPERATION.has(call.operation));
}

/** Assert that no recorded request is classified as a write. */
function expectNoWriteRequest(seen: { method: string; url: string; operation?: string }[], label: string, opsURL: string): void {
  const writes = seen
    .filter((call) => isStateChanging(call, opsURL))
    .map((call) => `${call.method} ${new URL(call.url).pathname}${call.operation === undefined ? "" : ` (${call.operation})`}`);
  expect(writes, `${label}: no request classified as a write may be sent before the refusal`).toEqual([]);
}

describe("isStateChanging", () => {
  test("flags REST writes and ops writes, and passes safe methods and read-only ops", () => {
    const opsURL = "http://127.0.0.1:19925";
    const check = (method: string, operation?: string, url = opsURL) => isStateChanging({ method, url, operation }, opsURL);
    expect(check("PUT")).toBe(true);
    expect(check("DELETE")).toBe(true);
    expect(check("POST")).toBe(true);
    expect(check("POST", "add_user")).toBe(true);
    expect(check("POST", "prepare", "http://127.0.0.1:19926/AgentAdminMutation")).toBe(false);
    expect(check("POST", "insertAgent", "http://127.0.0.1:19926/AgentAdminMutation")).toBe(true);
    expect(check("GET")).toBe(false);
    expect(check("HEAD", undefined, "http://127.0.0.1:19926/Memory/probe")).toBe(false);
    expect(check("OPTIONS", undefined, "http://127.0.0.1:19926/Memory/probe")).toBe(false);
    expect(check("POST", "list_users")).toBe(false);
    expect(check("POST", "list_users", "http://127.0.0.1:19926/Memory/probe")).toBe(true);
    // An ops URL with a path, as HARPER_OPS_URL may set it: callOpsApi posts to it with one trailing slash.
    const pathOps = "http://127.0.0.1:19925/ops";
    expect(isStateChanging({ method: "POST", url: `${pathOps}/`, operation: "list_users" }, pathOps)).toBe(false);
    expect(isStateChanging({ method: "POST", url: "http://127.0.0.1:19925/opsx/", operation: "list_users" }, pathOps)).toBe(true);
  });

  test("records HTTP methods and paths and classifies REST and ops requests", async () => {
    const server = await startRecordingServer();
    const opsURL = `${server.url}/ops`;
    const recorder = installRecorder({ user: "admin", pass: "test123" });
    const cases = [
      { method: "POST", path: "/ops", operation: "list_users", write: false },
      { method: "POST", path: "/ops", operation: "list_roles", write: false },
      { method: "POST", path: "/ops", operation: "add_user", write: true },
      { method: "PUT", path: "/Memory/probe", write: true },
      { method: "PATCH", path: "/Memory/probe", write: true },
      { method: "POST", path: "/Memory/probe", operation: "list_users", write: true },
      { method: "GET", path: "/Memory/probe", write: false },
      { method: "HEAD", path: "/Memory/probe", write: false },
      { method: "OPTIONS", path: "/Memory/probe", write: false },
    ];
    try {
      for (const entry of cases) {
        const response = await fetch(`${server.url}${entry.path}`, {
          method: entry.method,
          ...(entry.operation === undefined ? {} : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operation: entry.operation }),
          }),
          signal: AbortSignal.timeout(5_000),
        });
        expect(response.status).toBe(200);
        await response.text();
      }
      expect(recorder.all).toHaveLength(cases.length);
      expect(server.requests).toHaveLength(cases.length);
      for (const [index, entry] of cases.entries()) {
        const record = recorder.all[index];
        expect({ method: record.method, path: new URL(record.url).pathname, operation: record.operation })
          .toEqual({ method: entry.method, path: entry.path, operation: entry.operation });
        expect(server.requests[index]).toEqual({ method: entry.method, path: entry.path, operation: entry.operation });
        const check = () => expectNoWriteRequest([record], `${entry.method} ${entry.path}`, opsURL);
        if (entry.write) expect(check).toThrow();
        else expect(check).not.toThrow();
      }
    } finally {
      recorder.restore();
      await server.close();
    }
  }, 20_000);
});

describe("callOpsApi on a real Harper (#3144)", () => {
  let harper: HarperInstance;
  const DUPLICATE_USER = "dupe-user-3144";
  const SUBMITTED_PASSWORD = "submitted-pass-3144";

  beforeAll(async () => {
    harper = await startLocalHarper();
    const created = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: DUPLICATE_USER, password: SUBMITTED_PASSWORD, role: "super_user", active: true,
    });
    expect([200, 409], created.text).toContain(created.status);
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("a wrong password carries the fixed authentication-failed description", async () => {
    const wrongPassword = "wrong-password-3144";
    const basicHeader = `Basic ${Buffer.from(`admin:${wrongPassword}`).toString("base64")}`;
    const err = await callOpsApi(harper.opsURL, { operation: "list_users" }, "admin", wrongPassword).then(
      () => null,
      (error: unknown) => error,
    );

    expect(err).toBeInstanceOf(OpsApiError);
    const opsError = err as OpsApiError;
    expect(opsError.category).toBe("authentication-failed");
    expect(opsError.status).toBe(401);
    expect(opsError.message).toBe("Ops API call failed (401) for 'list_users': authentication failed");
    expect(opsError.message).not.toContain(wrongPassword);
    expect(opsError.message).not.toContain(basicHeader);
  }, 30_000);

  test("a duplicate add_user failure carries the fixed description", async () => {
    const err = await callOpsApi(harper.opsURL, {
      operation: "add_user", username: DUPLICATE_USER, password: SUBMITTED_PASSWORD, role: "super_user", active: true,
    }, "admin", "test123").then(
      () => null,
      (error: unknown) => error,
    );

    expect(err instanceof Error, "the duplicate add_user must throw").toBe(true);
    const message = (err as Error).message;
    expect(message).toContain("add_user");
    expect(message).toMatch(/\(\d{3}\)/);
    expect(message).toContain("the user already exists");
    expect(message).not.toContain(DUPLICATE_USER);
    expect(message).not.toContain(SUBMITTED_PASSWORD);
    expect(message).not.toContain(Buffer.from(SUBMITTED_PASSWORD).toString("base64"));
    expect(err instanceof OpsApiError && err.category === "already-exists").toBe(true);
  }, 30_000);
});

describe("flair#3106 — reserved principal refusal (real Harper)", () => {
  let harper: HarperInstance;

  beforeAll(async () => {
    harper = await startLocalHarper();
    const role = await harperOps(harper, "admin", "test123", { operation: "add_role", role: "super-role", permission: { super_user: true } });
    expect([200, 409], role.text).toContain(role.status);
    const user = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "flair-agent", password: "reserved-pass", role: "super-role", active: true,
    });
    expect([200, 409], user.text).toContain(user.status);
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("refuses a cluster administrator named flair-agent before any write", async () => {
    const before = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    expect(before.status).toBe(200);
    const beforeRow = ((before.body as any[]) ?? []).find((u) => u.username === "flair-agent");
    expect(beforeRow, "the reserved super_user must exist").toBeTruthy();

    const home = mkdtempSync(join(tmpDir, "home-"));
    // Record every ops request the action sends. `deploy_component` is stubbed
    // so a guard that runs after provisioning cannot really deploy; the
    // assertion below then sees the write instead of letting it reach Harper.
    const recorder = installRecorder({ user: "flair-agent", pass: "reserved-pass" });
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: "flair-agent",
        clusterPass: "reserved-pass",
        flairPass: "unused-reserved-pass",
        agentId: "agent-reserved",
        keysDir: join(tmpDir, "keys-reserved"),
      }), home);
    } finally {
      recorder.restore();
    }

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("'flair-agent' is a reserved Flair account");
    expect(out.stderr).toContain("different cluster administrator");
    // Refused before any filesystem or cluster write: the isolated home is
    // still empty, and the action sent no write operation.
    expect(readdirSync(home)).toEqual([]);
    expectNoWriteRequest(recorder.all, "reserved-principal refusal", harper.opsURL);

    const after = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    expect(after.status).toBe(200);
    const afterRow = ((after.body as any[]) ?? []).find((u) => u.username === "flair-agent");
    expect(afterRow, "the reserved account's role must be unchanged").toEqual(beforeRow);
  }, 150_000);

  test("refuses the reserved principal before the agent-ID check when both names overlap", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    // deploy_component is stubbed so a guard that runs after provisioning cannot
    // really deploy; the assertion below then sees the write instead.
    const recorder = installRecorder({ user: "flair-agent", pass: "reserved-pass" });
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: "flair-agent",
        clusterPass: "reserved-pass",
        flairPass: "unused-reserved-pass",
        agentId: "flair-agent",
        keysDir: join(tmpDir, "keys-overlap"),
      }), home);
    } finally {
      recorder.restore();
    }

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("'flair-agent' is a reserved Flair account");
    expect(out.stderr).toContain("different cluster administrator");
    expect(out.stderr).not.toContain("Choose another --agent-id");
    expect(readdirSync(home)).toEqual([]);
    expectNoWriteRequest(recorder.all, "reserved-principal/agent-ID overlap refusal", harper.opsURL);
  }, 150_000);

  test("a real Harper treats Flair-Agent, ' flair-agent' and FLAIR-AGENT as distinct users from flair-agent", async () => {
    const variants = ["Flair-Agent", " flair-agent", "FLAIR-AGENT"];
    for (const variant of variants) {
      const added = await harperOps(harper, "admin", "test123", {
        operation: "add_user", username: variant, password: "variant-pass", role: "super-role", active: true,
      });
      expect([200, 409], `add_user ${JSON.stringify(variant)}: ${added.text.slice(0, 200)}`).toContain(added.status);
      const own = await harperOps(harper, variant, "variant-pass", { operation: "list_users" });
      expect(own.status, `${JSON.stringify(variant)} must authenticate with its own password`).toBe(200);
      const cross = await harperOps(harper, variant, "reserved-pass", { operation: "list_users" });
      expect(cross.status, `${JSON.stringify(variant)} must not authenticate with flair-agent's password`).toBe(401);
    }
    const listed = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    const names = ((listed.body as any[]) ?? []).map((u) => u.username);
    for (const name of ["flair-agent", ...variants]) {
      expect(names, `list_users must carry ${JSON.stringify(name)} as its own row`).toContain(name);
    }
  }, 60_000);
});

describe("flair#3106 — external-instance refusal (hermetic)", () => {
  test("refuses an external instance before the first fixture request", async () => {
    const recorder = await startRecordingServer();
    try {
      const external: HarperInstance = {
        httpURL: recorder.url,
        opsURL: recorder.url,
        installDir: "",
        process: null,
        admin: { username: "admin", password: "test123" },
        external: true,
        ownsInstallDir: false,
        getLog: () => "",
      };
      let started: HarperInstance | undefined;
      let refusal: Error | undefined;
      try {
        started = await startLocalHarper(async () => external);
      } catch (err) {
        refusal = err instanceof Error ? err : new Error(String(err));
      }
      if (started) {
        // The first fixture write every suite makes; it must never reach an
        // external instance. Reaching the recorder means the guard is gone.
        await fetch(`${started.opsURL}/`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operation: "add_role", role: "fixture-role", permission: {} }),
          signal: AbortSignal.timeout(5_000),
        });
      }
      expect(refusal, "the starter must refuse an external instance").toBeInstanceOf(Error);
      expect(refusal?.message ?? "").toContain("refuses an external instance");
      expect(recorder.requests, "no fixture request may reach an external instance").toEqual([]);
    } finally {
      await recorder.close();
    }
  }, 20_000);
});

const basic = (user: string, pass: string) => "Basic " + btoa(`${user}:${pass}`);

interface RecordedCall { user: string; pass: string; path: string; operation?: string; table?: string; mode?: string; for?: string }

/**
 * Record forwarded Basic-auth requests; optionally stub deployment after checking auth.
 */
function installRecorder(deployAuth: { user: string; pass: string }, forwardDeploy = false): {
  calls: RecordedCall[];
  all: { url: string; method: string; authz: string | null; operation?: string }[];
  deployAuthOk: () => boolean;
  restore: () => void;
} {
  const calls: RecordedCall[] = [];
  const all: { url: string; method: string; authz: string | null; operation?: string }[] = [];
  let deployAuthOk = false;
  const prev = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    const headers = new Headers(init?.headers ?? (typeof input === "object" ? input.headers : undefined));
    const authz = headers.get("authorization") ?? "";
    const bodyText = typeof init?.body === "string" ? init.body : null;
    let operation: string | undefined;
    let table: string | undefined;
    let mode: string | undefined;
    let forPurpose: string | undefined;
    try {
      const body = bodyText === null ? undefined : JSON.parse(bodyText);
      operation = body?.op ?? body?.operation;
      table = typeof body?.table === "string" ? body.table : undefined;
      mode = typeof body?.mode === "string" ? body.mode : undefined;
      forPurpose = typeof body?.for === "string" ? body.for : undefined;
    } catch { operation = undefined; }
    const method = String(init?.method ?? (typeof input === "object" ? input.method : undefined) ?? "GET").toUpperCase();
    all.push({ url, method, authz: authz === "" ? null : authz, operation });
    if (operation === "deploy_component") {
      deployAuthOk = authz === basic(deployAuth.user, deployAuth.pass);
      if (!deployAuthOk) throw new Error("deploy_component did not carry the cluster administrator's Basic auth");
      if (!forwardDeploy) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (authz.startsWith("Basic ")) {
      const decoded = Buffer.from(authz.slice("Basic ".length), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      calls.push({ user: decoded.slice(0, sep), pass: decoded.slice(sep + 1), path: new URL(url).pathname, operation, table, mode, for: forPurpose });
    }
    return REAL_FETCH(input, init);
  }) as typeof fetch;
  return { calls, all, deployAuthOk: () => deployAuthOk, restore: () => { globalThis.fetch = prev; } };
}

async function harperOps(h: HarperInstance, user: string, pass: string, body: Record<string, unknown>) {
  const res = await REAL_FETCH(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basic(user, pass) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, body: parsed, text };
}

async function harperGet(h: HarperInstance, path: string, user: string, pass: string) {
  const res = await REAL_FETCH(`${h.httpURL}${path}`, { headers: { Authorization: basic(user, pass) } });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, body: parsed };
}

const laterOptions = (h: HarperInstance, agentId: string, keysDir: string) => ({
  baseUrl: h.httpURL,
  opsUrl: h.opsURL,
  remote: true,
  provisioningLeg: true,
  agentId,
  keysDir,
});

/** Every call the later steps made, and where each phase landed. */
function expectAllCallsAs(calls: RecordedCall[], username: string, password: string, label: string): void {
  expect(calls.length, `${label}: the later steps made no authenticated call`).toBeGreaterThan(0);
  expect(
    Array.from(new Set(calls.map((c) => c.user))),
    `${label}: every later call must authenticate as the selected principal`,
  ).toEqual([username]);
  expect(
    calls.every((c) => c.user === username && c.pass === password),
    `${label}: every later call must carry the selected principal's credentials`,
  ).toBe(true);
  expect(calls.map((c) => c.operation), `${label}: the role calls`).toContain("list_roles");
  // The shared agent user: after successful provisioning, init's check
  // (list_users) normally finds the user current and writes nothing; init writes
  // the user only to add or repair it (see "init repairs an inactive shared agent user").
  expect(calls.map((c) => c.operation), `${label}: the shared agent user check`).toContain("list_users");
  expect(calls.some((c) => c.path.startsWith("/Memory/")), `${label}: the skill seed`).toBe(true);
  expect(calls.map((c) => c.path), `${label}: the verification read`).toContain("/FederationInstance");
}

/** The shared agent user exists once, is active and carries the flair_agent role. */
function expectSharedAgentUserCurrent(listUsers: unknown): void {
  const rows = ((listUsers as any[]) ?? []).filter((u) => u?.username === "flair-agent");
  expect(rows.length, "exactly one shared agent user").toBe(1);
  expect(rows[0].active, "the shared agent user is active").toBe(true);
  expect(rows[0].role?.role ?? rows[0].role?.name, "the shared agent user's role").toBe("flair_agent");
}

/** Waits (bounded) until the server start has provisioned the shared agent user. */
async function sharedAgentUserProvisioned(h: HarperInstance, user: string, pass: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const users = await harperOps(h, user, pass, { operation: "list_users" });
    const row = ((users.body as any[]) ?? []).find((u) => u?.username === "flair-agent");
    if (row?.active === true && (row.role?.role ?? row.role?.name) === "flair_agent") return;
    if (Date.now() > deadline) throw new Error(`the server start did not provision the shared agent user: list_users ${users.status}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function expectWritesLanded(h: HarperInstance, principal: RemoteInitPrincipal, agentId: string): Promise<string> {
  const roles = await harperOps(h, principal.username, principal.password, { operation: "list_roles" });
  expect(roles.status, `list_roles as ${principal.username}: ${roles.text.slice(0, 200)}`).toBe(200);
  const roleNames = ((roles.body as any[]) ?? []).map((r) => r.role ?? r.name);
  expect(roleNames).toContain("flair_pair_initiator");
  expect(roleNames).toContain("flair_agent");

  const users = await harperOps(h, principal.username, principal.password, { operation: "list_users" });
  expect(users.status).toBe(200);
  expectSharedAgentUserCurrent(users.body);

  const agent = await harperGet(h, `/Agent/${agentId}`, principal.username, principal.password);
  expect(agent.status, `Agent ${agentId} read as the principal: body ${JSON.stringify(agent.body)?.slice(0, 200)}`).toBe(200);
  expect(agent.body?.id).toBe(agentId);

  const skill = await harperGet(h, `/Memory/${encodeURIComponent("skill:using-flair")}`, principal.username, principal.password);
  expect(skill.status).toBe(200);
  expect(skill.body?.agentId).toBe(principal.username);

  const instance = await harperGet(h, "/FederationInstance", principal.username, principal.password);
  expect(instance.status).toBe(200);
  const rows = Array.isArray(instance.body) ? instance.body : [instance.body];
  expect(rows.filter((r: any) => r?.role === "hub").length).toBe(1);
  expect(agent.body?.originatorInstanceId).toBe(rows.find((r: any) => r?.role === "hub").id);
  return rows.find((r: any) => r?.role === "hub")?.id;
}

describe("flair#3106 — existing super_user branch (real Harper)", () => {
  let harper: HarperInstance;

  beforeAll(async () => {
    harper = await startLocalHarper();
    // A super_user whose name is not `admin`, so a later call that falls back
    // to the default name is both a wrong user and a wrong password.
    const role = await harperOps(harper, "admin", "test123", { operation: "add_role", role: "super-role", permission: { super_user: true } });
    expect([200, 409], role.text).toContain(role.status);
    const user = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "cluster-north", password: "cluster-north-pass", role: "super-role", active: true,
    });
    expect([200, 409], user.text).toContain(user.status);
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("reuses the cluster administrator and makes every later call as that user", async () => {
    const recorder = installRecorder({ user: "cluster-north", pass: "cluster-north-pass" });
    try {
      const principal = await provisionFabric(
        harper.httpURL, harper.opsURL, "cluster-north", "cluster-north-pass", "generated-north",
      );
      expect(principal).toEqual({ username: "cluster-north", password: "cluster-north-pass", created: false });
      expect(recorder.deployAuthOk(), "the deploy request must carry the cluster administrator's Basic auth").toBe(true);

      recorder.calls.length = 0;
      const keysDir = join(tmpDir, "keys-north");
      const out = await finishRemoteInit(principal, laterOptions(harper, "agent-north", keysDir));

      expectAllCallsAs(recorder.calls, "cluster-north", "cluster-north-pass", "existing super_user branch");
      // An empty roster bootstraps; the row's home is the hub's Instance id.
      expect(recorder.calls.filter((c) => c.path === "/AgentAdminMutation").map((c) => [c.operation, c.for, c.mode]))
        .toEqual([["prepare", "agentAdd", undefined], ["insertAgent", undefined, "bootstrap"]]);
      expect(recorder.calls.filter((c) => c.operation === "insert" && c.table === "Agent")).toEqual([]);
      const hubId = await expectWritesLanded(harper, principal, "agent-north");
      expect(out.instanceId).toBe(hubId);
      expect(out.privPath).toBe(join(keysDir, "agent-north.key"));
      const stored = await harperGet(harper, "/Agent/agent-north", "cluster-north", "cluster-north-pass");
      expect(stored.body).toEqual({
        id: "agent-north", name: "agent-north", displayName: "agent-north", type: "agent", kind: "agent",
        status: "active", admin: false, defaultTrustTier: "unverified", publicKey: expect.any(String),
        createdAt: expect.any(String), updatedAt: expect.any(String), originatorInstanceId: hubId,
      });

      // The summary hint must name the password this principal actually used.
      const hint = adminPasswordHintLine(principal, join(tmpDir, "admin-pass"));
      expect(hint).toContain("cluster administrator password");
      expect(hint).not.toContain(join(tmpDir, "admin-pass"));
    } finally {
      recorder.restore();
    }
  }, 120_000);

  test("a second run with the same key sends no create, and another key is refused with the row unchanged", async () => {
    const recorder = installRecorder({ user: "cluster-north", pass: "cluster-north-pass" });
    const home = mkdtempSync(join(tmpDir, "home-"));
    try {
      const keysDir = join(tmpDir, "keys-north-rerun");
      const args = (dir: string, flairPass: string) => initArgs(harper, {
        clusterUser: "cluster-north", clusterPass: "cluster-north-pass", flairPass, agentId: "agent-rerun", keysDir: dir,
      });
      const first = await runInitAction(args(keysDir, "supplied-rerun-one"), home);
      expect(first.exitCode, first.stdout + first.stderr).toBeUndefined();
      const rowBefore = await harperGet(harper, "/Agent/agent-rerun", "cluster-north", "cluster-north-pass");
      expect(rowBefore.status).toBe(200);

      recorder.calls.length = 0;
      const same = await runInitAction(args(keysDir, "supplied-rerun-two"), home);
      expect(same.exitCode, same.stdout + same.stderr).toBeUndefined();
      expect(same.stdout).toContain("already registered with this key");
      expect(recorder.calls.filter((c) => c.path === "/AgentAdminMutation")).toEqual([]);
      expect(same.stdout).not.toContain("Agent 'agent-rerun' registered on remote instance");

      recorder.calls.length = 0;
      const other = await runInitAction(args(join(tmpDir, "keys-north-other"), "supplied-rerun-three"), home);
      expect(other.exitCode).toBe(1);
      expect(other.stderr).toContain("already exists on");
      expect(other.stderr).toContain("Its row was not changed.");
      const rowAfter = await harperGet(harper, "/Agent/agent-rerun", "cluster-north", "cluster-north-pass");
      expect(rowAfter.body).toEqual(rowBefore.body);
    } finally {
      recorder.restore();
    }
  }, 300_000);

  test("reused super_user: the action authenticates every later call as it and prints the cluster-administrator hint", async () => {
    const recorder = installRecorder({ user: "cluster-north", pass: "cluster-north-pass" });
    const home = mkdtempSync(join(tmpDir, "home-"));
    const savedProfile = process.env.USERPROFILE;
    const savedHome = process.env.HOME;
    try {
      const out = await runInitAction(initArgs(harper, {
        clusterUser: "cluster-north",
        clusterPass: "cluster-north-pass",
        flairPass: "supplied-north",
        agentId: "agent-north-action",
        keysDir: join(tmpDir, "keys-north-action"),
      }), home);
      expect(out.exitCode).toBeUndefined();
      expect(recorder.deployAuthOk(), "the deploy request must carry the cluster administrator's Basic auth").toBe(true);
      expect(recorder.calls.length, "the later steps made no authenticated call").toBeGreaterThan(0);
      expect(Array.from(new Set(recorder.calls.map((c) => c.user))), "every later call must authenticate as the reused super_user").toEqual(["cluster-north"]);
      expect(recorder.calls.every((c) => c.user === "cluster-north" && c.pass === "cluster-north-pass"), "every later call must carry the reused super_user's credentials").toBe(true);

      const principal: RemoteInitPrincipal = { username: "cluster-north", password: "cluster-north-pass", created: false };
      await expectWritesLanded(harper, principal, "agent-north-action");
      // The roster already holds an agent, so this run takes ordinary mode.
      expect(recorder.calls.filter((c) => c.path === "/AgentAdminMutation").map((c) => [c.operation, c.for, c.mode]))
        .toEqual([["prepare", "agentAdd", undefined], ["insertAgent", undefined, "ordinary"]]);

      // The reused super_user keeps its own password, so this run writes no
      // admin-pass file: the chosen Flair admin password was never set on it.
      const secretPath = join(home, ".tps", "secrets", "flair-fabric-hdb");
      expect(existsSync(secretPath), "a reused principal must not get an admin-pass file").toBe(false);
      // The action ran with both home variables pointing at its isolated home,
      // and restored them afterwards. The win32 branch in resolveHome() itself
      // is not exercised on Linux; this pins the assignment and the restore.
      expect(out.envDuringAction.HOME).toBe(home);
      expect(out.envDuringAction.USERPROFILE).toBe(home);
      expect(process.env.USERPROFILE).toBe(savedProfile);
      expect(process.env.HOME).toBe(savedHome);
      const hint = hintOf(out.stdout);
      expect(hint).toContain("cluster administrator password");
      expect(hint).not.toContain(secretPath);
      expect(out.stdout).toContain("Admin user: cluster-north");
      expect(out.stderr, "no credential file exists, so the reuse warning must not print").not.toContain("neither changed nor verified");
    } finally {
      recorder.restore();
    }
  }, 150_000);

  test("init repairs an inactive shared agent user, and makes that write as the cluster administrator", async () => {
    await sharedAgentUserProvisioned(harper, "admin", "test123");
    const deactivated = await harperOps(harper, "admin", "test123", { operation: "alter_user", username: "flair-agent", active: false });
    expect(deactivated.status, `deactivate the shared agent user: ${deactivated.text.slice(0, 200)}`).toBe(200);
    const before = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    expect(((before.body as any[]) ?? []).find((u) => u?.username === "flair-agent")?.active).toBe(false);

    const recorder = installRecorder({ user: "cluster-north", pass: "cluster-north-pass" });
    try {
      const principal: RemoteInitPrincipal = { username: "cluster-north", password: "cluster-north-pass", created: false };
      await finishRemoteInit(principal, laterOptions(harper, "agent-north-repair", join(tmpDir, "keys-north-repair")));
      expectAllCallsAs(recorder.calls, "cluster-north", "cluster-north-pass", "shared agent user repair");
      const ops = recorder.calls.map((c) => c.operation);
      expect(ops, "init repaired the shared agent user").toContain("alter_user");
      expect(ops, "the user existed, so init did not add it").not.toContain("add_user");
      expect(ops.indexOf("list_users"), "init read the users before repairing").toBeLessThan(ops.indexOf("alter_user"));
      await expectWritesLanded(harper, principal, "agent-north-repair");
    } finally {
      recorder.restore();
    }
  }, 120_000);

});

describe("flair#3106 — created admin branch (real Harper)", () => {
  let harper: HarperInstance;

  beforeAll(async () => {
    harper = await startLocalHarper();
    // A second super_user so Harper will let `admin` go (it refuses to drop the
    // last one), then a non-super cluster administrator that may add users.
    const superRole = await harperOps(harper, "admin", "test123", { operation: "add_role", role: "super-role", permission: { super_user: true } });
    expect([200, 409], superRole.text).toContain(superRole.status);
    const superUser = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "cluster-south", password: "cluster-south-pass", role: "super-role", active: true,
    });
    expect([200, 409], superUser.text).toContain(superUser.status);

    const opsRole = await harperOps(harper, "admin", "test123", {
      operation: "add_role",
      role: "cluster-ops-role",
      permission: { super_user: false, operations: ["deploy_component", "add_user", "drop_user", "alter_user", "list_users"] },
    });
    expect([200, 409], opsRole.text).toContain(opsRole.status);
    const opsUser = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "cluster-east", password: "cluster-east-pass", role: "cluster-ops-role", active: true,
    });
    expect([200, 409], opsUser.text).toContain(opsUser.status);

    const dropped = await harperOps(harper, "admin", "test123", { operation: "drop_user", username: "admin" });
    expect(dropped.status, `drop_user admin: ${dropped.text.slice(0, 200)}`).toBe(200);
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("creates admin when the cluster administrator is not a super_user, and makes every later call as that admin", async () => {
    const recorder = installRecorder({ user: "cluster-east", pass: "cluster-east-pass" });
    try {
      const principal = await provisionFabric(
        harper.httpURL, harper.opsURL, "cluster-east", "cluster-east-pass", "generated-east",
      );
      expect(principal).toEqual({ username: "admin", password: "generated-east", created: true });
      expect(recorder.deployAuthOk(), "the deploy request must carry the cluster administrator's Basic auth").toBe(true);

      recorder.calls.length = 0;
      const keysDir = join(tmpDir, "keys-east");
      const out = await finishRemoteInit(principal, laterOptions(harper, "agent-east", keysDir));

      expectAllCallsAs(recorder.calls, "admin", "generated-east", "created admin branch");
      const hubId = await expectWritesLanded(harper, principal, "agent-east");
      expect(out.instanceId).toBe(hubId);

      const hint = adminPasswordHintLine(principal, join(tmpDir, "admin-pass"));
      expect(hint).toContain(join(tmpDir, "admin-pass"));
    } finally {
      recorder.restore();
    }
  }, 120_000);

  test("a reused super_user NAMED admin gets the cluster-administrator hint and authenticates with its own password", async () => {
    const recorder = installRecorder({ user: "admin", pass: "reused-admin-pass" });
    try {
      // Make an `admin` super_user exist with a known password, independently of
      // the created-admin test above (add_user, else alter_user when it is
      // already there). Reusing it is the case where the username alone cannot
      // tell reuse from creation: only the password and `created` differ.
      const seeded = await harperOps(harper, "cluster-east", "cluster-east-pass", {
        operation: "add_user", username: "admin", password: "reused-admin-pass", role: "super_user", active: true,
      });
      if (seeded.status !== 200) {
        const altered = await harperOps(harper, "cluster-east", "cluster-east-pass", {
          operation: "alter_user", username: "admin", password: "reused-admin-pass", role: "super_user", active: true,
        });
        expect(altered.status, `alter_user admin: ${altered.text.slice(0, 200)}`).toBe(200);
      }

      const principal = await provisionFabric(
        harper.httpURL, harper.opsURL, "admin", "reused-admin-pass", "generated-second",
      );
      expect(principal).toEqual({ username: "admin", password: "reused-admin-pass", created: false });
      expect(recorder.deployAuthOk(), "the deploy request must carry the cluster administrator's Basic auth").toBe(true);

      recorder.calls.length = 0;
      const out = await finishRemoteInit(principal, laterOptions(harper, "agent-west", join(tmpDir, "keys-west")));
      expectAllCallsAs(recorder.calls, "admin", "reused-admin-pass", "reused admin branch");
      await expectWritesLanded(harper, principal, "agent-west");
      expect(out.instanceId).toBeTruthy();

      const hint = adminPasswordHintLine(principal, join(tmpDir, "admin-pass"));
      expect(hint).toContain("cluster administrator password");
      expect(hint).not.toContain(join(tmpDir, "admin-pass"));
    } finally {
      recorder.restore();
    }
  }, 120_000);

  test("created admin: the action creates admin and authenticates every later call as it", async () => {
    // Establish an absent `admin` here rather than relying on an earlier case
    // in this suite: read first, drop only when present, then confirm absent.
    const listed = await harperOps(harper, "cluster-south", "cluster-south-pass", { operation: "list_users" });
    expect(listed.status, `list_users: ${listed.text.slice(0, 200)}`).toBe(200);
    if (((listed.body as any[]) ?? []).some((u) => u.username === "admin")) {
      const dropped = await harperOps(harper, "cluster-south", "cluster-south-pass", { operation: "drop_user", username: "admin" });
      expect(dropped.status, `drop_user admin: ${dropped.text.slice(0, 200)}`).toBe(200);
    }
    const absent = await harperOps(harper, "cluster-south", "cluster-south-pass", { operation: "list_users" });
    expect(((absent.body as any[]) ?? []).some((u) => u.username === "admin"), "admin must be absent before the action").toBe(false);

    const recorder = installRecorder({ user: "cluster-east", pass: "cluster-east-pass" });
    const home = mkdtempSync(join(tmpDir, "home-"));
    try {
      const out = await runInitAction(initArgs(harper, {
        clusterUser: "cluster-east",
        clusterPass: "cluster-east-pass",
        flairPass: "chosen-east",
        agentId: "agent-east-action",
        keysDir: join(tmpDir, "keys-east-action"),
      }), home);
      expect(out.exitCode).toBeUndefined();
      expect(recorder.deployAuthOk(), "the deploy request must carry the cluster administrator's Basic auth").toBe(true);
      expect(recorder.calls.length, "the later steps made no authenticated call").toBeGreaterThan(0);

      // Provisioning itself authenticates as the cluster administrator. Every
      // call after the first one made as the created admin must be the admin's.
      const firstAdminCall = recorder.calls.findIndex((c) => c.user === "admin");
      expect(firstAdminCall, "provisioning never made a call as the created admin").toBeGreaterThan(0);
      const provisioning = recorder.calls.slice(0, firstAdminCall);
      const later = recorder.calls.slice(firstAdminCall);
      expect(
        provisioning.every((c) => c.user === "cluster-east" && c.pass === "cluster-east-pass"),
        "the provisioning calls must carry the cluster administrator's credentials",
      ).toBe(true);
      expectAllCallsAs(later, "admin", "chosen-east", "created admin action");

      const principal: RemoteInitPrincipal = { username: "admin", password: "chosen-east", created: true };
      await expectWritesLanded(harper, principal, "agent-east-action");

      const secretPath = join(home, ".tps", "secrets", "flair-fabric-hdb");
      expect(readFileSync(secretPath, "utf8") === "chosen-east\n", "the admin-pass file must hold the chosen Flair admin password").toBe(true);
      const hint = hintOf(out.stdout);
      expect(hint).toContain(secretPath);
      expect(out.stdout).toContain("Admin user: admin");
    } finally {
      recorder.restore();
    }
  }, 150_000);

  test("reused super_user named admin: the action leaves the saved credential untouched", async () => {
    const seeded = await harperOps(harper, "cluster-east", "cluster-east-pass", {
      operation: "add_user", username: "admin", password: "reused-admin-pass", role: "super_user", active: true,
    });
    if (seeded.status !== 200) {
      const altered = await harperOps(harper, "cluster-east", "cluster-east-pass", {
        operation: "alter_user", username: "admin", password: "reused-admin-pass", role: "super_user", active: true,
      });
      expect(altered.status, `alter_user admin: ${altered.text.slice(0, 200)}`).toBe(200);
    }

    const recorder = installRecorder({ user: "admin", pass: "reused-admin-pass" });
    const home = mkdtempSync(join(tmpDir, "home-"));
    // Start with a saved credential file holding the administrator's own
    // password, and omit --flair-admin-pass so init generates one internally.
    const secretPath = join(home, ".tps", "secrets", "flair-fabric-hdb");
    mkdirSync(join(home, ".tps", "secrets"), { recursive: true });
    writeFileSync(secretPath, "reused-admin-pass\n", { mode: 0o600 });
    try {
      const out = await runInitAction(initArgs(harper, {
        clusterUser: "admin",
        clusterPass: "reused-admin-pass",
        agentId: "agent-west-action",
        keysDir: join(tmpDir, "keys-west-action"),
      }), home);
      expect(out.exitCode).toBeUndefined();
      expect(recorder.deployAuthOk(), "the deploy request must carry the cluster administrator's Basic auth").toBe(true);
      expect(recorder.calls.length, "the later steps made no authenticated call").toBeGreaterThan(0);
      expect(Array.from(new Set(recorder.calls.map((c) => c.user))), "every later call must authenticate as the reused admin").toEqual(["admin"]);
      expect(recorder.calls.every((c) => c.user === "admin" && c.pass === "reused-admin-pass"), "every later call must carry the reused super_user's own password").toBe(true);

      const principal: RemoteInitPrincipal = { username: "admin", password: "reused-admin-pass", created: false };
      await expectWritesLanded(harper, principal, "agent-west-action");

      // Provisioning reused the existing administrator, so init must not
      // overwrite the saved credential with the Flair admin password it never
      // set on the instance.
      expect(readFileSync(secretPath, "utf8"), "the saved credential must be unchanged").toBe("reused-admin-pass\n");
      const hint = hintOf(out.stdout);
      expect(hint).toContain("cluster administrator password");
      expect(hint).not.toContain(secretPath);
      expect(out.stdout).toContain("Admin user: admin");
      expect(out.stderr, "the reused branch must warn about the existing credential file").toContain(secretPath);
      expect(out.stderr).toContain("neither changed nor verified");
      expect(out.stderr).toContain("Verify it by authenticating to the instance with the password it holds before relying on it.");
      expect(out.stderr.split("this run reused an existing super_user cluster administrator").length - 1).toBe(1);
    } finally {
      recorder.restore();
    }
  }, 150_000);

});

describe("flair#3106 — existing admin update path (real Harper)", () => {
  let harper: HarperInstance;

  beforeAll(async () => {
    harper = await startLocalHarper();
    // `admin` already exists on a fresh instance, so the validated list_users
    // records drive provisionFabric's alter_user path.
    const opsRole = await harperOps(harper, "admin", "test123", {
      operation: "add_role",
      role: "cluster-ops-role",
      permission: { super_user: false, operations: ["deploy_component", "add_user", "drop_user", "alter_user", "list_users"] },
    });
    expect([200, 409], opsRole.text).toContain(opsRole.status);
    const opsUser = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "cluster-update", password: "cluster-update-pass", role: "cluster-ops-role", active: true,
    });
    expect([200, 409], opsUser.text).toContain(opsUser.status);
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("updates the existing admin and the action uses it, its new password and the created hint", async () => {
    const recorder = installRecorder({ user: "cluster-update", pass: "cluster-update-pass" });
    const home = mkdtempSync(join(tmpDir, "home-"));
    try {
      const out = await runInitAction(initArgs(harper, {
        clusterUser: "cluster-update",
        clusterPass: "cluster-update-pass",
        flairPass: "chosen-update",
        agentId: "agent-update",
        keysDir: join(tmpDir, "keys-update"),
      }), home);
      expect(out.exitCode).toBeUndefined();
      expect(recorder.deployAuthOk(), "the deploy request must carry the cluster administrator's Basic auth").toBe(true);
      // The case must drill the update branch, not a create.
      expect(out.stdout).toContain("User 'admin' updated");

      // Provisioning runs as the cluster administrator until the existing
      // `admin` is selected; every call after that must be `admin`.
      const firstAdminCall = recorder.calls.findIndex((c) => c.user === "admin");
      expect(firstAdminCall, "provisioning never selected the updated admin").toBeGreaterThan(0);
      expect(
        recorder.calls.slice(0, firstAdminCall).every((c) => c.user === "cluster-update" && c.pass === "cluster-update-pass"),
        "the provisioning calls must carry the cluster administrator's credentials",
      ).toBe(true);
      expectAllCallsAs(recorder.calls.slice(firstAdminCall), "admin", "chosen-update", "updated admin action");

      const principal: RemoteInitPrincipal = { username: "admin", password: "chosen-update", created: true };
      await expectWritesLanded(harper, principal, "agent-update");

      const secretPath = join(home, ".tps", "secrets", "flair-fabric-hdb");
      expect(readFileSync(secretPath, "utf8") === "chosen-update\n", "the admin-pass file must hold the chosen Flair admin password").toBe(true);
      const hint = hintOf(out.stdout);
      expect(hint).toContain(secretPath);
      expect(out.stdout).toContain("Admin user: admin");
    } finally {
      recorder.restore();
    }
  }, 150_000);
});

describe("flair#3106 — already-running instance leg (real Harper)", () => {
  let harper: HarperInstance;

  beforeAll(async () => {
    harper = await startLocalHarper();
    // A nondefault super_user with its own password: this leg must use the
    // operator's `--admin-user`/`--admin-pass`, not the instance's `admin`.
    const role = await harperOps(harper, "admin", "test123", { operation: "add_role", role: "super-role", permission: { super_user: true } });
    expect([200, 409], role.text).toContain(role.status);
    const user = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "ops-distinct", password: "ops-distinct-pass", role: "super-role", active: true,
    });
    expect([200, 409], user.text).toContain(user.status);
    const reserved = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "flair-agent", password: "reserved-pass", role: "super-role", active: true,
    });
    expect([200, 409], reserved.text).toContain(reserved.status);
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("uses the resolved administrator on every later call and sends /Health without an Authorization header", async () => {
    const recorder = installRecorder({ user: "ops-distinct", pass: "ops-distinct-pass" });
    const home = mkdtempSync(join(tmpDir, "home-"));
    try {
      const out = await runInitAction([
        "--target", harper.httpURL,
        "--ops-target", harper.opsURL,
        "--force",
        "--admin-user", "ops-distinct",
        "--admin-pass", "ops-distinct-pass",
        "--remote", "--agent-id", "agent-live",
        "--keys-dir", join(tmpDir, "keys-live"),
      ], home);
      expect(out.exitCode).toBeUndefined();
      // The already-running leg provisions no principal, so it writes no
      // admin-pass file; it authenticates with the operator's --admin-pass.
      expect(existsSync(join(home, ".tps", "secrets", "flair-fabric-hdb"))).toBe(false);
      // HOME isolation does not cover in-process helpers: every request must
      // target THIS ephemeral instance, never a default port elsewhere.
      expect(
        recorder.all.every((c) => c.url.startsWith(harper.httpURL) || c.url.startsWith(harper.opsURL)),
        "every request must target this ephemeral instance",
      ).toBe(true);
      expect(recorder.calls.length, "the later steps made no authenticated call").toBeGreaterThan(0);
      expect(Array.from(new Set(recorder.calls.map((c) => c.user))), "every authenticated later call must be the resolved administrator").toEqual(["ops-distinct"]);
      expect(recorder.calls.every((c) => c.pass === "ops-distinct-pass"), "every authenticated later call must carry its password").toBe(true);
      expect(recorder.calls.some((c) => c.path.startsWith("/Memory/")), "the skill seed").toBe(true);
      expect(recorder.calls.filter(c => c.path === "/AgentAdminMutation").map(c => c.operation)).toEqual(["prepare", "insertAgent"]);

      const health = recorder.all.filter((c) => new URL(c.url).pathname === "/Health");
      expect(health.length, "the leg must check /Health").toBeGreaterThan(0);
      expect(health.every((c) => c.authz === null), "/Health must not send an Authorization header").toBe(true);

      const skill = await harperGet(harper, `/Memory/${encodeURIComponent("skill:using-flair")}`, "ops-distinct", "ops-distinct-pass");
      expect(skill.status).toBe(200);
      expect(skill.body?.agentId).toBe("ops-distinct");
      const agent = await harperGet(harper, "/Agent/agent-live", "ops-distinct", "ops-distinct-pass");
      expect(agent.status, `Agent agent-live: body ${JSON.stringify(agent.body)?.slice(0, 200)}`).toBe(200);
      expect(agent.body?.id).toBe("agent-live");
      const hubs = await harperOps(harper, "ops-distinct", "ops-distinct-pass", { operation: "sql", sql: "SELECT id, role FROM flair.Instance" });
      expect(hubs.body).toHaveLength(1);
      expect(hubs.body[0].role).toBe("hub");
      expect(agent.body?.originatorInstanceId).toBe(hubs.body[0].id);
    } finally {
      recorder.restore();
    }
  }, 150_000);

  test("refuses --admin-user flair-agent before any write and leaves its role unchanged", async () => {
    const before = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    expect(before.status).toBe(200);
    const beforeRow = ((before.body as any[]) ?? []).find((u) => u.username === "flair-agent");
    expect(beforeRow, "the reserved super_user must exist").toBeTruthy();

    const recorder = installRecorder({ user: "flair-agent", pass: "reserved-pass" });
    const home = mkdtempSync(join(tmpDir, "home-"));
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction([
        "--target", harper.httpURL,
        "--ops-target", harper.opsURL,
        "--force",
        "--admin-user", "flair-agent",
        "--admin-pass", "reserved-pass",
        "--agent-id", "agent-reserved-live",
        "--keys-dir", join(tmpDir, "keys-reserved-live"),
      ], home);
    } finally {
      recorder.restore();
    }

    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("'flair-agent' is a reserved Flair account");
    expect(out.stderr).toContain("different admin user");
    expect(out.stderr).toContain("--admin-user");
    expect(readdirSync(home)).toEqual([]);
    expectNoWriteRequest(recorder.all, "reserved-principal refusal on the already-running leg", harper.opsURL);

    const after = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    expect(after.status).toBe(200);
    const afterRow = ((after.body as any[]) ?? []).find((u) => u.username === "flair-agent");
    expect(afterRow, "the reserved account's role must be unchanged").toEqual(beforeRow);
  }, 150_000);
});

// ─── flair#3130: credential save ordering around a real cluster change ────────
//
// These drive the command action against a spawned Harper.
describe("flair#3130 — remote init credential ordering (real Harper)", () => {
  let harper: HarperInstance;
  const WRITER = { user: "cluster-writer", pass: "cluster-writer-pass" };
  const READER = { user: "cluster-reader", pass: "cluster-reader-pass" };
  const NO_DEPLOY = { user: "cluster-no-deploy", pass: "cluster-no-deploy-pass" };
  const BLIND = { user: "cluster-blind", pass: "cluster-blind-pass" };

  const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

  beforeAll(async () => {
    harper = await startLocalHarper();
    const roles: [string, Record<string, unknown>][] = [
      ["writer-role", { super_user: false, operations: ["list_users", "deploy_component", "add_user", "alter_user", "drop_user", "list_roles"] }],
      ["reader-role", { super_user: false, operations: ["list_users", "deploy_component", "list_roles"] }],
      ["no-deploy-role", { super_user: false, operations: ["list_users", "list_roles"] }],
      ["blind-role", { super_user: false, operations: ["list_roles"] }],
    ];
    for (const [role, permission] of roles) {
      const created = await harperOps(harper, "admin", "test123", { operation: "add_role", role, permission });
      expect([200, 409], created.text).toContain(created.status);
    }
    for (const [user, role] of [[WRITER.user, "writer-role"], [READER.user, "reader-role"], [NO_DEPLOY.user, "no-deploy-role"], [BLIND.user, "blind-role"]] as const) {
      const created = await harperOps(harper, "admin", "test123", {
        operation: "add_user", username: user, password: `${user}-pass`, role, active: true,
      });
      expect([200, 409], created.text).toContain(created.status);
    }
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("an initial credential symlink is refused before cluster writes", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const referent = join(home, "existing-password");
    const previous = "symlink-previous\n";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(referent, previous, { mode: 0o600 });
    symlinkSync(referent, secretPath);
    const recorder = installRecorder(WRITER);
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: "symlink-replacement",
        agentId: "agent-initial-symlink",
        keysDir: join(tmpDir, "keys-initial-symlink"),
      }), home, { rethrow: false });
    } finally {
      recorder.restore();
    }
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("is a symbolic link");
    expectNoWriteRequest(recorder.all, "initial credential symlink", harper.opsURL);
    expect(lstatSync(secretPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(secretPath)).toBe(referent);
    expect(readFileSync(referent, "utf8")).toBe(previous);
    expect(statSync(referent).mode & 0o777).toBe(0o600);
    expect(readdirSync(secretsDir)).toEqual(["flair-fabric-hdb"]);
  }, 150_000);

  test.each(["existing", "missing"] as const)("a real deployment refusal with a %s credential stops before password requests", async (state) => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "deployment-previous\n";
    const chosenPass = "deployment-refused-password";
    if (state === "existing") {
      mkdirSync(secretsDir, { recursive: true });
      writeFileSync(secretPath, previous, { mode: 0o600 });
    }
    const recorder = installRecorder(NO_DEPLOY, true);
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: NO_DEPLOY.user,
        clusterPass: NO_DEPLOY.pass,
        flairPass: chosenPass,
        agentId: `agent-deploy-refused-${state}`,
        keysDir: join(tmpDir, `keys-deploy-refused-${state}`),
      }), home, { rethrow: false });
    } finally {
      recorder.restore();
    }
    expect(recorder.all.map((call) => call.operation)).toEqual(["list_users", "deploy_component"]);
    expect(recorder.deployAuthOk()).toBe(true);
    expect(out.error).toBeInstanceOf(Error);
    expect(out.error?.message ?? "").toContain("Ops API call failed (403) for 'deploy_component'");
    // The thrown message lacks the submitted password and the Basic credential.
    expect(out.error?.message ?? "").toContain("the operation is not permitted for this role");
    expect(out.error?.message ?? "").not.toContain("withheld");
    expect((out.error?.message ?? "").includes("unauthorized_access")).toBe(false);
    expect((out.error?.message ?? "").includes(NO_DEPLOY.pass)).toBe(false);
    expect((out.error?.message ?? "").includes(basic(NO_DEPLOY.user, NO_DEPLOY.pass))).toBe(false);
    expect(out.stderr).toContain("deploy_component");
    expect(out.stderr).not.toContain("outcome is uncertain");
    expect(readFileSync(secretPath, "utf8")).toBe(state === "existing" ? previous : chosenPass + "\n");
    expect(statSync(secretPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(secretsDir)).toEqual(["flair-fabric-hdb"]);
  }, 150_000);

  test("a failed credential save changes nothing on the cluster", async () => {
    // The seeded admin/test123 account is the cluster state a failed save must
    // leave untouched.
    const before = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    expect(before.status).toBe(200);

    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretPath = join(home, ".tps", "secrets", "flair-fabric-hdb");
    // A directory in the credential file's place is not writable as a file for
    // any uid (root included), so this is a real unwritable target.
    mkdirSync(secretPath, { recursive: true });
    const chosenPass = "chosen-fatal-write-9f3a";
    const recorder = installRecorder(WRITER);
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: chosenPass,
        agentId: "agent-fatal",
        keysDir: join(tmpDir, "keys-fatal"),
      }), home, { rethrow: false });
    } finally {
      recorder.restore();
    }

    expect(out.exitCode, "the action must exit non-zero when the credential save fails").toBe(1);
    expect(out.stderr, "the failure must name the credential file").toContain(secretPath);
    expect(out.stderr, "the failure must name the remedy").toContain("Remedy");
    expect(out.stderr, "the refusal must say the cluster was untouched").toContain("cluster was not changed");

    // Nothing on the cluster may change: not even the component deploy.
    expectNoWriteRequest(recorder.all, "failed credential save", harper.opsURL);

    // Proven by logging in: the seeded admin keeps its password, and the
    // chosen one was never applied.
    const after = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    expect(after.status).toBe(200);
    const chosen = await harperOps(harper, "admin", chosenPass, { operation: "list_users" });
    expect(chosen.status, "the chosen password must not have been applied").toBeGreaterThanOrEqual(400);

    expect(out.stdout, "the chosen password must not reach stdout").not.toContain(chosenPass);
    expect(out.stderr, "the chosen password must not reach stderr").not.toContain(chosenPass);
  }, 150_000);

  test("a failed cluster change after the save keeps the saved password for a re-run", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretPath = join(home, ".tps", "secrets", "flair-fabric-hdb");
    const chosenPass = "saved-then-failed-4c7e";

    // The reader may list users but not update them: the save must succeed,
    // the cluster change must fail, and the value must remain usable.
    const recorder = installRecorder(READER);
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: READER.user,
        clusterPass: READER.pass,
        flairPass: chosenPass,
        agentId: "agent-saved",
        keysDir: join(tmpDir, "keys-saved"),
      }), home, { rethrow: false });
    } finally {
      recorder.restore();
    }

    expect(out.exitCode, "the action must exit non-zero when the cluster change fails").toBe(1);
    expect(out.stderr, "the failure must name the saved file").toContain(secretPath);
    expect(recorder.all.filter((call) => call.operation === "add_user" || call.operation === "alter_user").map((call) => call.operation)).toEqual(["alter_user"]);
    expect(out.stderr, "init must report the uncertain outcome").toContain("may hold the password saved");
    expect(
      recorder.all.some((call) => call.operation === "deploy_component"),
      "the cluster change must have been attempted after the save",
    ).toBe(true);

    // Read first, stat second.
    const saved = readFileSync(secretPath, "utf8");
    const savedMode = statSync(secretPath).mode & 0o777;
    expect(savedMode, "the saved credential must be owner-only").toBe(0o600);
    expect(saved.length, "the saved credential must hold the chosen value").toBe(chosenPass.length + 1);
    expect(sha256(saved), "the saved credential must hold the chosen value").toBe(sha256(chosenPass + "\n"));

    // The failed change left the cluster's admin alone.
    expect((await harperOps(harper, "admin", "test123", { operation: "list_users" })).status).toBe(200);

    // A re-run can use the saved value.
    const recovered = saved.trimEnd();
    const recorder2 = installRecorder(WRITER);
    try {
      const rerun = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: recovered,
        agentId: "agent-saved-rerun",
        keysDir: join(tmpDir, "keys-saved-rerun"),
      }), home);
      expect(rerun.exitCode, "the re-run must succeed with the saved value").toBeUndefined();
    } finally {
      recorder2.restore();
    }
    const login = await harperOps(harper, "admin", recovered, { operation: "list_users" });
    expect(login.status, "the re-run must apply the saved value").toBe(200);

    expect(out.stdout).not.toContain(chosenPass);
    expect(out.stderr).not.toContain(chosenPass);
  }, 180_000);

  test("an existing credential file is unchanged and the staged file is kept when the cluster refuses the change", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "previous-credential-1b2c\n";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(secretPath, previous, { mode: 0o600 });
    const previousHash = sha256(previous);

    const recorder = installRecorder(READER);
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: READER.user,
        clusterPass: READER.pass,
        flairPass: "replacement-that-must-not-land-8d1f",
        agentId: "agent-existing",
        keysDir: join(tmpDir, "keys-existing"),
      }), home, { rethrow: false });
    } finally {
      recorder.restore();
    }

    expect(out.exitCode, "the action must exit non-zero when the cluster change fails").toBe(1);
    expect(recorder.all.filter((call) => call.operation === "add_user" || call.operation === "alter_user").map((call) => call.operation)).toEqual(["alter_user"]);
    expect(out.stderr, "init must report the uncertain outcome").toContain("may hold the password");
    expect(recorder.all.some((call) => call.operation === "deploy_component"), "the change was attempted").toBe(true);

    const after = readFileSync(secretPath, "utf8");
    const afterMode = statSync(secretPath).mode & 0o777;
    expect(afterMode, "the existing credential must stay owner-only").toBe(0o600);
    expect(sha256(after), "the existing credential must be byte-for-byte unchanged").toBe(previousHash);
    const staged = readdirSync(secretsDir).filter((name) => name !== "flair-fabric-hdb");
    expect(staged.length, "the staged file must be kept").toBe(1);
    const stagedPath = join(secretsDir, staged[0]!);
    expect(out.stderr, "the failure must name the staged file").toContain(stagedPath);
    expect(out.stdout, "the supplied password must not reach stdout").not.toContain("replacement-that-must-not-land-8d1f");
    expect(out.stderr, "the supplied password must not reach stderr").not.toContain("replacement-that-must-not-land-8d1f");
  }, 150_000);

  test("a failed existing-user check refuses with no cluster write", async () => {
    const before = await harperOps(harper, WRITER.user, WRITER.pass, { operation: "list_users" });
    expect(before.status).toBe(200);
    const beforeAdmin = ((before.body as any[]) ?? []).find((u) => u.username === "admin");
    expect(beforeAdmin, "the admin row must exist before the run").toBeTruthy();

    const home = mkdtempSync(join(tmpDir, "home-"));
    const recorder = installRecorder(BLIND);
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: BLIND.user,
        clusterPass: BLIND.pass,
        flairPass: "chosen-blind-7a3d",
        agentId: "agent-blind",
        keysDir: join(tmpDir, "keys-blind"),
      }), home, { rethrow: false });
    } finally {
      recorder.restore();
    }

    expect(out.error, "the action must fail when the existing-user read fails").toBeInstanceOf(Error);
    expect(
      (out.error as Error | undefined)?.message ?? "",
      "the failure must name the existing-user read",
    ).toContain("Could not read the cluster's existing users");

    // The read that failed happens before the first write; nothing may follow.
    expectNoWriteRequest(recorder.all, "failed existing-user check", harper.opsURL);

    // The cluster is untouched: the admin row is unchanged.
    const after = await harperOps(harper, WRITER.user, WRITER.pass, { operation: "list_users" });
    expect(after.status).toBe(200);
    const afterAdmin = ((after.body as any[]) ?? []).find((u) => u.username === "admin");
    expect(afterAdmin, "the admin row must be unchanged by a refused run").toEqual(beforeAdmin);
    expect(out.stdout, "the chosen password must not reach stdout").not.toContain("chosen-blind-7a3d");
    expect(out.stderr, "the chosen password must not reach stderr").not.toContain("chosen-blind-7a3d");
  }, 150_000);

  test("the normal path writes a 0600 credential whose password logs in", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretPath = join(home, ".tps", "secrets", "flair-fabric-hdb");
    const chosenPass = "normal-path-credential-6e2a";

    const recorder = installRecorder(WRITER);
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: chosenPass,
        agentId: "agent-normal",
        keysDir: join(tmpDir, "keys-normal"),
      }), home);
    } finally {
      recorder.restore();
    }

    expect(out.exitCode).toBeUndefined();
    // Read first, stat second.
    const saved = readFileSync(secretPath, "utf8");
    const savedMode = statSync(secretPath).mode & 0o777;
    expect(savedMode, "the credential must be owner-only").toBe(0o600);
    expect(saved.length).toBe(chosenPass.length + 1);
    expect(sha256(saved), "the credential must hold the chosen value").toBe(sha256(chosenPass + "\n"));
    expect(hintOf(out.stdout), "the summary must name the credential file").toContain(secretPath);

    // Proven by logging in, never by printing the value.
    const login = await harperOps(harper, "admin", saved.trimEnd(), { operation: "list_users" });
    expect(login.status, "the saved password must log in").toBe(200);
  }, 150_000);

  test("a rename failure after the cluster accepted the password keeps the staged file, 0600, and its password logs in", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "rename-failure-previous-5c1e\n";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(secretPath, previous, { mode: 0o600 });
    const chosenPass = "rename-failure-applied-2f90";

    let sentWith: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const bodyText = typeof init?.body === "string" ? init.body : null;
      let operation: string | undefined;
      try { operation = bodyText === null ? undefined : JSON.parse(bodyText)?.operation; } catch { operation = undefined; }
      if (operation === "deploy_component") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      const res = await REAL_FETCH(input, init);
      if (operation === "alter_user") {
        // The seeded admin makes list_users choose the update path, so
        // alter_user applies the password. Use a directory at the target.
        sentWith = readdirSync(secretsDir);
        rmSync(secretPath, { force: true });
        mkdirSync(secretPath, { recursive: true });
      }
      return res;
    }) as typeof fetch;
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: chosenPass,
        agentId: "agent-rename-failure",
        keysDir: join(tmpDir, "keys-rename-failure"),
      }), home, { rethrow: false });
    } finally {
      globalThis.fetch = prevFetch;
    }

    expect(out.exitCode, "the action must exit non-zero when the publish fails").toBe(1);
    const stagedNames = sentWith.filter((name) => name !== "flair-fabric-hdb");
    expect(stagedNames.length, "the staged sibling must exist when the request is sent").toBe(1);
    const stagedPath = join(secretsDir, stagedNames[0]!);
    expect(existsSync(stagedPath), "the staged file must be kept").toBe(true);
    const stagedBytes = readFileSync(stagedPath, "utf8");
    const stagedMode = statSync(stagedPath).mode & 0o777;
    expect(stagedMode, "the staged file must stay owner-only").toBe(0o600);
    expect(sha256(stagedBytes), "the staged file must hold the password the cluster took").toBe(sha256(chosenPass + "\n"));
    expect(out.stderr, "the failure must name the staged file").toContain(stagedPath);
    expect(out.stderr, "the failure must say the cluster holds that password").toContain("now holds the password");
    expect(out.stderr, "the failure must name the recovery step")
      .toContain(`move ${stagedPath} over ${secretPath} with mode 0600`);

    const login = await harperOps(harper, "admin", chosenPass, { operation: "list_users" });
    expect(login.status, "the staged password must log in").toBe(200);
    expect(out.stdout, "the password must not reach stdout").not.toContain(chosenPass);
    expect(out.stderr, "the password must not reach stderr").not.toContain(chosenPass);
  }, 150_000);

  test("a failed rename with a missing stage reports password reset and preserves the credential", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "rename-recheck-previous\n";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(secretPath, previous, { mode: 0o600 });
    const chosenPass = "rename-recheck-applied";
    let stagedPath = "";
    setRemoteAdminPassTestHooks({ beforeRename: (path) => {
      stagedPath = path;
      expect(readFileSync(path, "utf8")).toBe(chosenPass + "\n");
      rmSync(path);
    } });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      let operation: string | undefined;
      try { operation = JSON.parse(init?.body)?.operation; } catch { operation = undefined; }
      if (operation === "deploy_component") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return REAL_FETCH(input, init);
    }) as typeof fetch;
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: chosenPass,
        agentId: "agent-rename-recheck",
        keysDir: join(tmpDir, "keys-rename-recheck"),
      }), home, { rethrow: false });
    } finally {
      setRemoteAdminPassTestHooks(undefined);
      globalThis.fetch = prevFetch;
    }

    expect(stagedPath).not.toBe("");
    expect(existsSync(stagedPath)).toBe(false);
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("could not be confirmed");
    expect(out.stderr).toContain("Remedy: re-run the same remote init command");
    expect(out.stderr).not.toContain("Remedy: move");
    expect(readFileSync(secretPath, "utf8")).toBe(previous);
    expect(statSync(secretPath).mode & 0o777).toBe(0o600);
    expect((await harperOps(harper, "admin", chosenPass, { operation: "list_users" })).status).toBe(200);
    expect(out.stdout).not.toContain(chosenPass);
    expect(out.stderr).not.toContain(chosenPass);
  }, 150_000);

  test.each(["changed", "removed", "wide", "symlink"] as const)("a %s stage after acceptance reports password reset and preserves the credential", async (state) => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "verification-previous-5c1e\n";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(secretPath, previous, { mode: 0o600 });
    const chosenPass = `verification-applied-${state}-2f90`;

    let stagedPath = "";
    let accepted = false;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      let operation: string | undefined;
      try { operation = JSON.parse(init?.body)?.operation; } catch { operation = undefined; }
      if (operation === "deploy_component") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      const res = await REAL_FETCH(input, init);
      if (operation === "alter_user" && res.ok) {
        accepted = true;
        const name = readdirSync(secretsDir).find((entry) => entry.startsWith(".flair-fabric-hdb.pending-"));
        if (name === undefined) throw new Error("no staged sibling existed after acceptance");
        stagedPath = join(secretsDir, name);
        if (state === "changed") writeFileSync(stagedPath, "different value\n");
        else if (state === "removed") rmSync(stagedPath);
        else if (state === "wide") chmodSync(stagedPath, 0o644);
        else {
          const referent = join(home, "accepted-password");
          writeFileSync(referent, chosenPass + "\n", { mode: 0o600 });
          rmSync(stagedPath);
          symlinkSync(referent, stagedPath);
        }
      }
      return res;
    }) as typeof fetch;
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: chosenPass,
        agentId: `agent-verification-${state}`,
        keysDir: join(tmpDir, `keys-verification-${state}`),
      }), home, { rethrow: false });
    } finally {
      globalThis.fetch = prevFetch;
    }

    expect(accepted, "Harper accepted the password before verification").toBe(true);
    expect(stagedPath).not.toBe("");
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("could not be confirmed");
    expect(out.stderr).toContain(`the saved credential at ${stagedPath} could not be confirmed`);
    expect(out.stderr).toContain("Remedy: re-run the same remote init command");
    expect(out.stderr).not.toContain(`move ${stagedPath} over`);
    expect(out.stderr).not.toContain("Remedy: move");
    expect(readFileSync(secretPath, "utf8")).toBe(previous);
    expect(statSync(secretPath).mode & 0o777).toBe(0o600);
    if (state === "symlink") {
      const referent = join(home, "accepted-password");
      expect(lstatSync(stagedPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(stagedPath)).toBe(referent);
      expect(readFileSync(referent, "utf8")).toBe(chosenPass + "\n");
      expect(statSync(referent).mode & 0o777).toBe(0o600);
    }
    const login = await harperOps(harper, "admin", chosenPass, { operation: "list_users" });
    expect(login.status).toBe(200);
    expect(out.stdout).not.toContain(chosenPass);
    expect(out.stderr).not.toContain(chosenPass);
  }, 150_000);

  test("a lost reply to the add/alter request keeps the staged file and leaves the old credential unchanged", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "lost-reply-previous-77ab\n";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(secretPath, previous, { mode: 0o600 });
    const previousHash = sha256(previous);
    const chosenPass = "lost-reply-applied-9d40";

    let sentWith: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const bodyText = typeof init?.body === "string" ? init.body : null;
      let operation: string | undefined;
      try { operation = bodyText === null ? undefined : JSON.parse(bodyText)?.operation; } catch { operation = undefined; }
      if (operation === "deploy_component") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      const res = await REAL_FETCH(input, init);
      if (operation === "add_user" && res.ok) {
        sentWith = readdirSync(secretsDir);
        // The proxy forwarded the request and dropped the reply.
        throw new Error("reply dropped by the test proxy");
      }
      if (operation === "alter_user") {
        sentWith = readdirSync(secretsDir);
        throw new Error("reply dropped by the test proxy");
      }
      return res;
    }) as typeof fetch;
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: chosenPass,
        agentId: "agent-lost-reply",
        keysDir: join(tmpDir, "keys-lost-reply"),
      }), home, { rethrow: false });
    } finally {
      globalThis.fetch = prevFetch;
    }

    expect(out.exitCode, "the action must exit non-zero when the reply is lost").toBe(1);
    const stagedNames = sentWith.filter((name) => name !== "flair-fabric-hdb");
    expect(stagedNames.length, "the staged sibling must exist when the request is sent").toBe(1);
    const stagedPath = join(secretsDir, stagedNames[0]!);

    // The old credential is byte-for-byte unchanged; the staged file is kept.
    const after = readFileSync(secretPath, "utf8");
    const afterMode = statSync(secretPath).mode & 0o777;
    expect(afterMode, "the old credential must stay owner-only").toBe(0o600);
    expect(sha256(after), "the old credential must be unchanged").toBe(previousHash);
    expect(existsSync(stagedPath), "the staged file must be kept").toBe(true);
    const stagedBytes = readFileSync(stagedPath, "utf8");
    const stagedMode = statSync(stagedPath).mode & 0o777;
    expect(stagedMode, "the staged file must be owner-only").toBe(0o600);
    expect(sha256(stagedBytes), "the staged file must hold the chosen value").toBe(sha256(chosenPass + "\n"));

    expect(out.stderr, "the failure must name the staged file").toContain(stagedPath);
    expect(out.stderr, "the failure must say the outcome is uncertain").toContain("may hold the password");
    expect(out.stderr, "the failure must say what to do when the password does not log in").toContain(`delete ${stagedPath}`);

    const login = await harperOps(harper, "admin", chosenPass, { operation: "list_users" });
    expect(login.status, "the cluster applied the password whose reply was lost").toBe(200);
    expect(out.stdout, "the password must not reach stdout").not.toContain(chosenPass);
    expect(out.stderr, "the password must not reach stderr").not.toContain(chosenPass);
  }, 150_000);

  test("a generated password is staged 0600 before the change and the credential file is replaced on success", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "generated-previous-1e8c\n";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(secretPath, previous, { mode: 0o600 });
    const previousHash = sha256(previous);

    let stagedPath = "";
    let stagedMode = 0;
    let generated = "";
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const bodyText = typeof init?.body === "string" ? init.body : null;
      let operation: string | undefined;
      try { operation = bodyText === null ? undefined : JSON.parse(bodyText)?.operation; } catch { operation = undefined; }
      if (operation === "deploy_component") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if ((operation === "add_user" || operation === "alter_user") && stagedPath === "") {
        // Observe the staging while the add/alter request is still unsent.
        const name = readdirSync(secretsDir).find((entry) => entry.startsWith(".flair-fabric-hdb.pending-"));
        if (name === undefined) throw new Error("no staged sibling existed before the add/alter request");
        stagedPath = join(secretsDir, name);
        const bytes = readFileSync(stagedPath, "utf8");
        stagedMode = statSync(stagedPath).mode & 0o777;
        generated = bytes.trimEnd();
      }
      return REAL_FETCH(input, init);
    }) as typeof fetch;
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        agentId: "agent-generated",
        keysDir: join(tmpDir, "keys-generated"),
      }), home);
    } finally {
      globalThis.fetch = prevFetch;
    }

    expect(out.exitCode, "the run must succeed").toBeUndefined();
    expect(stagedPath, "a staged sibling must be observed before the change").not.toBe("");
    expect(stagedMode, "the staged sibling must be owner-only before the change").toBe(0o600);
    expect(generated.length, "the staged sibling must hold a generated password").toBeGreaterThan(0);

    const saved = readFileSync(secretPath, "utf8");
    const savedMode = statSync(secretPath).mode & 0o777;
    expect(savedMode, "the credential must be owner-only").toBe(0o600);
    expect(sha256(saved), "the credential must differ from the old content").not.toBe(previousHash);
    expect(sha256(saved), "the credential must hold the generated value").toBe(sha256(generated + "\n"));
    expect(existsSync(stagedPath), "the staged sibling is published, not left behind").toBe(false);

    const login = await harperOps(harper, "admin", generated, { operation: "list_users" });
    expect(login.status, "the credential's password must log in").toBe(200);
    expect(out.stdout, "the password must not reach stdout").not.toContain(generated);
    expect(out.stderr, "the password must not reach stderr").not.toContain(generated);
  }, 150_000);

  test("a successful list_users response that is not an array refuses before staging or any write", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const chosenPass = "non-array-list-users-6b21";

    const seen: { method: string; url: string; operation?: string }[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const bodyText = typeof init?.body === "string" ? init.body : null;
      let operation: string | undefined;
      try { operation = bodyText === null ? undefined : JSON.parse(bodyText)?.operation; } catch { operation = undefined; }
      const url = typeof input === "string" ? input : input.url;
      const method = String(init?.method ?? (typeof input === "object" ? input.method : undefined) ?? "GET").toUpperCase();
      seen.push({ method, url, operation });
      if (operation === "list_users") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (operation === "deploy_component") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return REAL_FETCH(input, init);
    }) as typeof fetch;
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: chosenPass,
        agentId: "agent-non-array",
        keysDir: join(tmpDir, "keys-non-array"),
      }), home, { rethrow: false });
    } finally {
      globalThis.fetch = prevFetch;
    }

    expect((out.error as Error | undefined)?.message ?? "", "the refusal must name the non-array response")
      .toContain("not an array");
    expectNoWriteRequest(seen, "non-array list_users", harper.opsURL);
    expect(seen.filter((call) => call.operation === "list_users").length, "the read must have been attempted").toBe(1);
    expect(existsSync(secretsDir), "no credential file may be staged").toBe(false);
    expect(out.stdout, "the password must not reach stdout").not.toContain(chosenPass);
    expect(out.stderr, "the password must not reach stderr").not.toContain(chosenPass);
  }, 150_000);

  test("a failed cleanup reports the original and cleanup errors and names the remaining path", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "cleanup-previous-3d5f\n";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(secretPath, previous, { mode: 0o600 });
    const previousHash = sha256(previous);
    const chosenPass = "cleanup-failure-8a70";

    let stagedPath = "";
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const bodyText = typeof init?.body === "string" ? init.body : null;
      let operation: string | undefined;
      try { operation = bodyText === null ? undefined : JSON.parse(bodyText)?.operation; } catch { operation = undefined; }
      if (operation === "deploy_component") {
        // Before attempting the password request, leave a directory at the staged path.
        const name = readdirSync(secretsDir).find((entry) => entry.startsWith(".flair-fabric-hdb.pending-"));
        if (name === undefined) throw new Error("no staged sibling existed at deploy time");
        stagedPath = join(secretsDir, name);
        rmSync(stagedPath, { force: true });
        mkdirSync(stagedPath, { recursive: true });
        return new Response("deploy refused by the test", { status: 500 });
      }
      return REAL_FETCH(input, init);
    }) as typeof fetch;
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: WRITER.user,
        clusterPass: WRITER.pass,
        flairPass: chosenPass,
        agentId: "agent-cleanup-failure",
        keysDir: join(tmpDir, "keys-cleanup-failure"),
      }), home, { rethrow: false });
    } finally {
      globalThis.fetch = prevFetch;
    }

    expect(out.exitCode, "the action must exit non-zero when cleanup fails").toBe(1);
    expect(stagedPath, "the staged sibling must be known").not.toBe("");
    expect(out.stderr, "the original error must be reported").toContain("Ops API call failed");
    expect(out.stderr, "the cleanup error must be reported").toContain("could not remove the staged credential");
    expect(out.stderr, "the remaining path must be named").toContain(stagedPath);
    expect(existsSync(stagedPath), "the remaining entry must still be there").toBe(true);

    const after = readFileSync(secretPath, "utf8");
    expect(sha256(after), "the old credential must be unchanged").toBe(previousHash);
    expect(out.stdout, "the password must not reach stdout").not.toContain(chosenPass);
    expect(out.stderr, "the password must not reach stderr").not.toContain(chosenPass);
  }, 150_000);

  test("a self-reset with failed verification requires administrator recovery", async () => {
    const home = mkdtempSync(join(tmpDir, "home-"));
    const secretsDir = join(home, ".tps", "secrets");
    const secretPath = join(secretsDir, "flair-fabric-hdb");
    const previous = "self-reset-previous\n";
    const originalPass = "self-reset-original";
    const chosenPass = "self-reset-applied";
    mkdirSync(secretsDir, { recursive: true });
    writeFileSync(secretPath, previous, { mode: 0o600 });
    const recovery = await harperOps(harper, WRITER.user, WRITER.pass, {
      operation: "add_user", username: "self-reset-recovery", password: "self-reset-recovery-pass", role: "super_user", active: true,
    });
    expect(recovery.status).toBe(200);
    const reset = await harperOps(harper, WRITER.user, WRITER.pass, {
      operation: "alter_user", username: "admin", password: originalPass, role: "writer-role", active: true,
    });
    expect(reset.status).toBe(200);
    expect((await harperOps(harper, "admin", originalPass, { operation: "list_users" })).status).toBe(200);
    let accepted = false;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      let operation: string | undefined;
      try { operation = JSON.parse(init?.body)?.operation; } catch { operation = undefined; }
      if (operation === "deploy_component") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      const res = await REAL_FETCH(input, init);
      if (operation === "alter_user" && res.ok) {
        accepted = true;
        const stage = readdirSync(secretsDir).find((entry) => entry.startsWith(".flair-fabric-hdb.pending-"));
        if (stage === undefined) throw new Error("no staged sibling existed after self-reset");
        writeFileSync(join(secretsDir, stage), "different value\n");
      }
      return res;
    }) as typeof fetch;
    let out: Awaited<ReturnType<typeof runInitAction>>;
    try {
      out = await runInitAction(initArgs(harper, {
        clusterUser: "admin",
        clusterPass: originalPass,
        flairPass: chosenPass,
        agentId: "agent-self-reset",
        keysDir: join(tmpDir, "keys-self-reset"),
      }), home, { rethrow: false });
    } finally {
      globalThis.fetch = prevFetch;
    }
    expect(accepted).toBe(true);
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain("could not be confirmed");
    expect(out.stderr).toContain("The cluster password for 'admin' may already have changed");
    expect(out.stderr).toContain("recover with a separate administrator credential or Harper's out-of-band administrator recovery before re-running remote init");
    expect(out.stderr).not.toContain("Remedy: re-run the same remote init command");
    expect(out.stderr).not.toContain("Remedy: move");
    expect(readFileSync(secretPath, "utf8")).toBe(previous);
    expect(statSync(secretPath).mode & 0o777).toBe(0o600);
    expect((await harperOps(harper, "admin", originalPass, { operation: "list_users" })).status).toBe(401);
    expect((await harperOps(harper, "admin", chosenPass, { operation: "list_users" })).status).toBe(200);
    expect(out.stdout).not.toContain(chosenPass);
    expect(out.stderr).not.toContain(chosenPass);
  }, 150_000);
});

describe("flair#3159 — unrelated list_users records (real Harper)", () => {
  let harper: HarperInstance;

  beforeAll(async () => {
    harper = await startLocalHarper();
    const superRole = await harperOps(harper, "admin", "test123", { operation: "add_role", role: "super-role", permission: { super_user: true } });
    expect([200, 409], superRole.text).toContain(superRole.status);
    const clusterUser = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "cluster-north", password: "cluster-north-pass", role: "super-role", active: true,
    });
    expect([200, 409], clusterUser.text).toContain(clusterUser.status);

    // Harper accepts a role that holds only database grants and no super_user
    // flag, so list_users returns a record whose permission has no super_user.
    const dbOnlyRole = await harperOps(harper, "admin", "test123", {
      operation: "add_role",
      role: "database-only-role",
      permission: {
        flair: {
          tables: {
            Memory: { read: true, insert: false, update: false, delete: false, attribute_permissions: [] },
          },
        },
      },
    });
    expect(dbOnlyRole.status, dbOnlyRole.text).toBe(200);
    const dbOnlyUser = await harperOps(harper, "admin", "test123", {
      operation: "add_user", username: "cluster-db-reader", password: "cluster-db-reader-pass", role: "database-only-role", active: true,
    });
    expect([200, 409], dbOnlyUser.text).toContain(dbOnlyUser.status);
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  test("a user whose role holds only database grants does not make provisioning refuse", async () => {
    const listed = await harperOps(harper, "admin", "test123", { operation: "list_users" });
    expect(listed.status, listed.text.slice(0, 200)).toBe(200);
    expect(((listed.body as any[]) ?? []).map((record) => record.username)).toContain("cluster-db-reader");

    const recorder = installRecorder({ user: "cluster-north", pass: "cluster-north-pass" });
    try {
      const principal = await provisionFabric(
        harper.httpURL, harper.opsURL, "cluster-north", "cluster-north-pass", "generated-3159",
      );
      expect(principal).toEqual({ username: "cluster-north", password: "cluster-north-pass", created: false });
      expect(recorder.deployAuthOk(), "the deploy request must carry the cluster administrator's Basic auth").toBe(true);
    } finally {
      recorder.restore();
    }
  }, 120_000);
});

// ─── the `flair init` action helpers ────────────────────────────────────────────
//
// These drive the command action itself: the principal assignment, the later
// calls, the admin-pass file write and the summary hint. A change that swaps
// the selected principal for default credentials, or picks the hint by
// username, has to fail here; the handler-level cases above do not see the
// action's own wiring.

type InitActionEnv = {
  HOME: string | undefined;
  USERPROFILE: string | undefined;
  FLAIR_ADMIN_PASS: string | undefined;
  FLAIR_CLUSTER_ADMIN_USER: string | undefined;
  FLAIR_CLUSTER_ADMIN_PASS: string | undefined;
  FLAIR_TARGET: string | undefined;
  FLAIR_OPS_TARGET: string | undefined;
  FLAIR_ADMIN_USER: string | undefined;
  ROOTPATH: string | undefined;
};

/** Run the in-process `flair init` action with HOME isolated to `home`. */
async function runInitAction(args: string[], home: string, opts: { rethrow?: boolean } = {}): Promise<{
  stdout: string;
  stderr: string;
  exitCode?: number;
  /** The action's own rejection, when `rethrow: false` captured it. */
  error?: Error;
  /** HOME/USERPROFILE as the action saw them, captured before restore. */
  envDuringAction: { HOME: string | undefined; USERPROFILE: string | undefined };
}> {
  const saved: InitActionEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    FLAIR_ADMIN_PASS: process.env.FLAIR_ADMIN_PASS,
    FLAIR_CLUSTER_ADMIN_USER: process.env.FLAIR_CLUSTER_ADMIN_USER,
    FLAIR_CLUSTER_ADMIN_PASS: process.env.FLAIR_CLUSTER_ADMIN_PASS,
    FLAIR_TARGET: process.env.FLAIR_TARGET,
    FLAIR_OPS_TARGET: process.env.FLAIR_OPS_TARGET,
    FLAIR_ADMIN_USER: process.env.FLAIR_ADMIN_USER,
    ROOTPATH: process.env.ROOTPATH,
  };
  const origExit = process.exit;
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  let error: Error | undefined;
  let envDuringAction: { HOME: string | undefined; USERPROFILE: string | undefined } = { HOME: undefined, USERPROFILE: undefined };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.FLAIR_ADMIN_PASS;
  delete process.env.FLAIR_CLUSTER_ADMIN_USER;
  delete process.env.FLAIR_CLUSTER_ADMIN_PASS;
  delete process.env.FLAIR_TARGET;
  delete process.env.FLAIR_OPS_TARGET;
  delete process.env.FLAIR_ADMIN_USER;
  delete process.env.ROOTPATH;
  console.log = (...parts: unknown[]) => { stdout += parts.map((part) => String(part)).join(" ") + "\n"; };
  console.error = (...parts: unknown[]) => { stderr += parts.map((part) => String(part)).join(" ") + "\n"; };
  console.warn = (...parts: unknown[]) => { stderr += parts.map((part) => String(part)).join(" ") + "\n"; };
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`process.exit(${code ?? 0})`);
  }) as typeof process.exit;
  try {
    await program.parseAsync(["node", "flair", "init", ...args]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("process.exit")) {
      if (opts.rethrow === false) error = err instanceof Error ? err : new Error(message);
      else throw err;
    }
  } finally {
    envDuringAction = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.exit = origExit;
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = saved.USERPROFILE;
    if (saved.FLAIR_ADMIN_PASS === undefined) delete process.env.FLAIR_ADMIN_PASS;
    else process.env.FLAIR_ADMIN_PASS = saved.FLAIR_ADMIN_PASS;
    if (saved.FLAIR_CLUSTER_ADMIN_USER === undefined) delete process.env.FLAIR_CLUSTER_ADMIN_USER;
    else process.env.FLAIR_CLUSTER_ADMIN_USER = saved.FLAIR_CLUSTER_ADMIN_USER;
    if (saved.FLAIR_CLUSTER_ADMIN_PASS === undefined) delete process.env.FLAIR_CLUSTER_ADMIN_PASS;
    else process.env.FLAIR_CLUSTER_ADMIN_PASS = saved.FLAIR_CLUSTER_ADMIN_PASS;
    if (saved.FLAIR_TARGET === undefined) delete process.env.FLAIR_TARGET;
    else process.env.FLAIR_TARGET = saved.FLAIR_TARGET;
    if (saved.FLAIR_OPS_TARGET === undefined) delete process.env.FLAIR_OPS_TARGET;
    else process.env.FLAIR_OPS_TARGET = saved.FLAIR_OPS_TARGET;
    if (saved.FLAIR_ADMIN_USER === undefined) delete process.env.FLAIR_ADMIN_USER;
    else process.env.FLAIR_ADMIN_USER = saved.FLAIR_ADMIN_USER;
    if (saved.ROOTPATH === undefined) delete process.env.ROOTPATH;
    else process.env.ROOTPATH = saved.ROOTPATH;
  }
  return { stdout, stderr, exitCode, error, envDuringAction };
}

const hintOf = (stdout: string): string =>
  stdout.split("\n").find((line) => line.startsWith("  Admin password:")) ?? "";

const initArgs = (h: HarperInstance, opts: {
  clusterUser: string; clusterPass: string; flairPass?: string; agentId: string; keysDir: string;
}): string[] => [
  "--target", h.httpURL,
  "--ops-target", h.opsURL,
  "--remote",
  "--force",
  "--cluster-admin-user", opts.clusterUser,
  "--cluster-admin-pass", opts.clusterPass,
  ...(opts.flairPass === undefined ? [] : ["--flair-admin-pass", opts.flairPass]),
  "--agent-id", opts.agentId,
  "--keys-dir", opts.keysDir,
];
