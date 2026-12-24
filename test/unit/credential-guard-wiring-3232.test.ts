/**
 * credential-guard-wiring-3232.test.ts — flair#3232 slice 1b, in process:
 * authedRequest sends a Basic or Bearer credential only through this
 * command's guard (src/lib/guarded-instance-fetch.ts), one guard per
 * credential source and endpoint pair; a refused ambient credential yields to
 * an agent signature, a tier-1 password never does; and the ops endpoint a
 * command derives keeps an `[::1]` host.
 *
 * The guard reads a fake host (its lsof and ps answer from a table, in the
 * macOS shape) and sends through a recording fetch. The real readers and the
 * built CLI are exercised by credential-guard-cli-3232.test.ts.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  ApiRequestOutcomeUnknown,
  adminPassSource,
  applyAdminPassFile,
  authedRequest,
  recordProvisionedAdminPass,
  resetIdentityOverrideNotices,
  resetOperatorAdminPasses,
} from "../../src/lib/auth-resolve.ts";
import { forgetCommandInstanceGuards, InstanceGuardRefusal, PROVISIONED_ADMIN_SOURCE, resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import { LSOF_PATH, PS_PATH } from "../../src/lib/listener-table.ts";
import {
  credentialOpsUrl,
  loopbackOpsUrl,
  materializeRepairAdminPass,
  resetCommandOpsFlags,
  restartAfterUpgrade,
  restartFlair,
  runFederationSyncOnce,
  runFederationWatch,
  stopFlairProcess,
} from "../../src/cli.ts";
import { restartTreeUnits } from "../../src/commands/upgrade.ts";
import { tempDir } from "../helpers/temp-dir.ts";
import { isConnectPhaseFailure } from "../../src/lib/connect-phase.ts";
import { DOCKER_PROXY, FakeHost, HARPER, HTTP_PORT, LOCAL, OPS_PORT, replaceInstance } from "../helpers/fake-listener-host.ts";

const AMBIENT = ["FLAIR_ADMIN_PASS", "HDB_ADMIN_PASSWORD", "FLAIR_TOKEN", "FLAIR_AGENT_ID", "FLAIR_OPS_PORT", "FLAIR_OPS_TARGET", "FLAIR_URL",
  "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HOME"] as const;
const saved = new Map<string, string | undefined>();
let realFetch: typeof fetch;
beforeEach(() => {
  for (const name of AMBIENT) saved.set(name, process.env[name]);
  for (const name of AMBIENT) if (name !== "HOME") delete process.env[name];
  realFetch = globalThis.fetch;
  resetCommandInstanceGuards();
  resetOperatorAdminPasses();
  resetCommandOpsFlags();
  resetIdentityOverrideNotices();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetCommandInstanceGuards();
  resetOperatorAdminPasses();
  mock.restore();
});

/** Replace globalThis.fetch with a recorder that answers 200 `{}`; the guard's sends reach it too. */
function recordFetch(): Array<{ url: string; authorization: string | undefined }> {
  const calls: Array<{ url: string; authorization: string | undefined }> = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), authorization: headers.authorization ?? headers.Authorization });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

/** A raw 32-byte Ed25519 seed, the shape the key loader reads. */
function writeAgentKey(dir: string, agentId: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agentId}.key`), randomBytes(32), { mode: 0o600 });
}

async function refusalOf(request: Promise<unknown>): Promise<InstanceGuardRefusal> {
  try {
    await request;
  } catch (err) {
    if (err instanceof InstanceGuardRefusal) return err;
    throw err;
  }
  throw new Error("the request was sent");
}

const scheme = (authorization: string | undefined) => (authorization ?? "").split(" ")[0];

// ─── authedRequest: the guard, its source and what follows a refusal ──────────

describe("authedRequest sends a Basic or Bearer credential only through the command's guard", () => {
  test("one guard per command: three requests to one instance run the full proof once", async () => {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    for (let i = 0; i < 3; i++) await authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir: tempDir("flair-3232-1b-keys-") });
    expect(calls.map((c) => scheme(c.authorization))).toEqual(["Basic", "Basic", "Basic"]);
    // The proof reads the listener table twice and the command line once; each send reads the table once more.
    expect(host.count(LSOF_PATH)).toBe(5);
    expect(host.count(PS_PATH, "command=")).toBe(1);
  });

  test("a new process on the instance's ports is refused, and checked afresh only after the command drops its guards", async () => {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const keysDir = tempDir("flair-3232-1b-keys-");
    await authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir });
    // The instance restarts: another pid now holds both ports.
    host.sockets.splice(0, host.sockets.length);
    host.start(4343, HARPER).listen(4343, HTTP_PORT, "127.0.0.1", 4).listen(4343, OPS_PORT, "127.0.0.1", 4);
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir }));
    expect(refusal.state).toBe("is now held by process 4343, not process 4242, which this command checked");
    forgetCommandInstanceGuards();
    await authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir });
    expect(calls.map((c) => scheme(c.authorization))).toEqual(["Basic", "Basic"]);
  });

  test("a request with no ops endpoint is refused before any OS read or send", async () => {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { baseUrl: LOCAL.baseUrl, keysDir: tempDir("flair-3232-1b-keys-") }));
    expect(refusal.state).toBe("names no ops endpoint, so the instance cannot be checked");
    expect(calls).toEqual([]);
    expect(host.runs).toEqual([]);
  });

  test("a refused write is a refusal, not an unknown outcome, and nothing is sent", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    let caught: unknown;
    try {
      await authedRequest("POST", "/MemoryPurge", { ids: ["m1"] }, { ...LOCAL, keysDir: tempDir("flair-3232-1b-keys-") });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InstanceGuardRefusal);
    expect(caught).not.toBeInstanceOf(ApiRequestOutcomeUnknown);
    expect(calls).toEqual([]);
  });

  test("an ambient credential refused by the guard yields to the pinned agent's signature, with a warning", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const home = tempDir("flair-3232-1b-home-");
    process.env.HOME = home;
    writeAgentKey(join(home, ".flair", "keys"), "agent-a");
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    await authedRequest("GET", "/Agent", undefined, { ...LOCAL, agentId: "agent-a", agentIdSource: "env", keysDir: join(home, ".flair", "keys") });
    expect(calls.map((c) => scheme(c.authorization))).toEqual(["TPS-Ed25519"]);
    const warned = stderr.mock.calls.map((c) => String(c[0])).join("");
    expect(warned).toContain("unproven_local_instance: refusing to send the admin credential to http://127.0.0.1:19926");
    expect(warned).toContain("is sent with an agent key's Ed25519 signature instead");
    expect(warned).not.toContain("stub-pass");
  });

  test("with no agent key, the refused ambient credential's request is not sent at all", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir: tempDir("flair-3232-1b-keys-") }));
    expect(refusal.code).toBe("unproven_local_instance");
    expect(calls).toEqual([]);
  });

  test("an HTTP port no visible process serves is refused without a signed retry", async () => {
    const host = new FakeHost().start(4242, HARPER).listen(4242, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const home = tempDir("flair-3232-1b-home-");
    process.env.HOME = home;
    writeAgentKey(join(home, ".flair", "keys"), "agent-a");
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...LOCAL, agentId: "agent-a", keysDir: join(home, ".flair", "keys") }));
    expect(refusal.httpUnserved).toBe(true);
    expect(refusal.state).toBe("has no listening process this CLI can see");
    expect(calls).toEqual([]);
  });

  test("a credential the caller passed explicitly is refused and never yields to a signature", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const keysDir = tempDir("flair-3232-1b-keys-");
    writeAgentKey(keysDir, "agent-a");
    const refusal = await refusalOf(authedRequest("GET", "/FederationPeers", undefined, { ...LOCAL, explicitAdminPass: "stub-pass", agentId: "agent-a", keysDir }));
    expect(refusal.code).toBe("unproven_local_instance");
    expect(calls).toEqual([]);
  });
});

describe("where an explicit admin password came from decides a remote destination", () => {
  const REMOTE = { baseUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" };

  test("the value this command's --admin-pass-file gave is operator-supplied: a remote https request goes out", async () => {
    const calls = recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    const file = join(tempDir("flair-3232-1b-pass-"), "admin-pass");
    writeFileSync(file, "stub-pass\n", { mode: 0o600 });
    const opts: { adminPass?: string; adminPassFile?: string } = { adminPassFile: file };
    applyAdminPassFile(opts);
    await authedRequest("GET", "/Agent", undefined, { ...REMOTE, explicitAdminPass: opts.adminPass, keysDir: tempDir("flair-3232-1b-keys-") });
    expect(calls.map((c) => [c.url, scheme(c.authorization)])).toEqual([["https://host-a.example/Agent", "Basic"]]);
  });

  test("the same value taken from FLAIR_ADMIN_PASS is ambient: refused, naming --admin-pass-file", async () => {
    const calls = recordFetch();
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...REMOTE, explicitAdminPass: "stub-pass", keysDir: tempDir("flair-3232-1b-keys-") }));
    expect(refusal.actor).toBe("the admin credential from FLAIR_ADMIN_PASS");
    expect(refusal.remedy).toBe("Give this command the remote instance's admin password with --admin-pass-file <path>.");
    expect(calls).toEqual([]);
  });

  test("a password Fabric provisioning recorded answers the provisioning source", () => {
    recordProvisionedAdminPass("stub-pass");
    expect(adminPassSource("stub-pass")).toBe(PROVISIONED_ADMIN_SOURCE);
  });

  test("the same password given with a flag answers the flag", () => {
    const opts: { adminPass?: string; adminPassFile?: string } = { adminPass: "stub-pass" };
    applyAdminPassFile(opts);
    recordProvisionedAdminPass("stub-pass");
    expect(adminPassSource("stub-pass")).toBe("--admin-pass");
  });

  test("a password that was not recorded stays ambient", async () => {
    expect(adminPassSource("stub-pass")).toBe("~/.flair/admin-pass");
    recordProvisionedAdminPass("another-pass");
    const calls = recordFetch();
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...REMOTE, explicitAdminPass: "stub-pass", keysDir: tempDir("flair-3232-1b-keys-") }));
    expect(refusal.actor).toBe("the admin credential from ~/.flair/admin-pass");
    expect(calls).toEqual([]);
  });

  test("FLAIR_TOKEN to a remote instance is refused before the Bearer header is sent", async () => {
    const calls = recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env.FLAIR_TOKEN = "stub-token";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...REMOTE, keysDir: tempDir("flair-3232-1b-keys-") }));
    expect(refusal.actor).toBe("the admin credential from FLAIR_TOKEN");
    expect(calls).toEqual([]);
  });
});

describe("a macOS instance whose HTTP listener is bound to all interfaces", () => {
  // Harper serves HTTP on 0.0.0.0 (an instance other hosts reach) and ops on 127.0.0.1.
  const hub = () => new FakeHost().start(4242, HARPER).listen(4242, HTTP_PORT, "0.0.0.0", 4).listen(4242, OPS_PORT, "127.0.0.1", 4);

  test("an admin credential is refused, naming the wildcard and the bind remedy", async () => {
    resetCommandInstanceGuards({ io: hub().darwin() });
    const calls = recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir: tempDir("flair-3232-1b-keys-") }));
    expect(refusal.actor).toBe(`process 4242, listening on HTTP port ${HTTP_PORT}`);
    expect(refusal.state).toContain("is bound to the IPv4 wildcard (0.0.0.0)");
    expect(refusal.remedy).toBe("Bind Harper's HTTP listener to 127.0.0.1 and point this command at 127.0.0.1, then re-run it.");
    expect(calls).toEqual([]);
  });

  test("with an agent key, the request goes out signed and the Basic header never does", async () => {
    resetCommandInstanceGuards({ io: hub().darwin() });
    const calls = recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    const home = tempDir("flair-3232-1b-home-");
    process.env.HOME = home;
    writeAgentKey(join(home, ".flair", "keys"), "agent-a");
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    await authedRequest("GET", "/Agent", undefined, { ...LOCAL, agentId: "agent-a", agentIdSource: "env", keysDir: join(home, ".flair", "keys") });
    expect(calls.map((c) => scheme(c.authorization))).toEqual(["TPS-Ed25519"]);
  });
});

describe("[::1] is a loopback destination", () => {
  test("the ops endpoint for an [::1] base keeps [::1] and takes FLAIR_OPS_PORT", () => {
    process.env.FLAIR_OPS_PORT = "29000";
    expect(credentialOpsUrl("http://[::1]:19926")).toBe("http://[::1]:29000");
    expect(credentialOpsUrl("http://127.0.0.1:19926")).toBe("http://127.0.0.1:29000");
    expect(credentialOpsUrl("https://host-a.example")).toBe("https://host-a.example:9925");
  });

  test("a configured ops port pairs only with its own HTTP port; another loopback base derives its port minus one", () => {
    const home = tempDir("flair-3232-1b-pair-home-");
    mkdirSync(join(home, ".flair"), { recursive: true });
    writeFileSync(join(home, ".flair", "config.yaml"), "port: 19926\nopsPort: 19000\n");
    process.env.HOME = home;
    expect(credentialOpsUrl("http://127.0.0.1:19926")).toBe("http://127.0.0.1:19000");
    expect(credentialOpsUrl("http://127.0.0.1:29926")).toBe("http://127.0.0.1:29925");
  });

  test("the local admin-pass file is used for an [::1] base, through the proof", async () => {
    const host = new FakeHost().start(4242, HARPER).listen(4242, HTTP_PORT, "::1", 6).listen(4242, OPS_PORT, "::1", 6);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const home = tempDir("flair-3232-1b-home-");
    process.env.HOME = home;
    mkdirSync(join(home, ".flair"), { recursive: true });
    writeFileSync(join(home, ".flair", "admin-pass"), "stub-pass\n", { mode: 0o600 });
    await authedRequest("GET", "/Agent", undefined, {
      baseUrl: `http://[::1]:${HTTP_PORT}`, opsUrl: `http://[::1]:${OPS_PORT}`, keysDir: tempDir("flair-3232-1b-keys-"),
    });
    expect(calls.map((c) => [c.url, scheme(c.authorization)])).toEqual([[`http://[::1]:${HTTP_PORT}/Agent`, "Basic"]]);
    expect(host.count(LSOF_PATH)).toBe(3);
  });
});

// ─── runFederationSyncOnce: the ops endpoint its own options name ─────────────

describe("runFederationSyncOnce checks the ops endpoint its own options name", () => {
  // FLAIR_OPS_PORT names a port no process serves; the call's own --ops-target
  // or --ops-port names the instance's ops port, as its own ops calls use.
  test.each([
    { option: "--ops-target", opts: { opsTarget: LOCAL.opsUrl } },
    { option: "--ops-port", opts: { opsPort: String(OPS_PORT) } },
  ])("$option: the admin credential reaches the instance", async ({ opts }) => {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    process.env.HOME = tempDir("flair-3232-1b-sync-home-");
    process.env.FLAIR_OPS_PORT = String(OPS_PORT + 10);
    const calls: Array<{ url: string; scheme: string }> = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), scheme: scheme(headers.authorization ?? headers.Authorization) });
      return Response.json({ peers: [] });
    }) as typeof fetch;
    const result = await runFederationSyncOnce({ target: LOCAL.baseUrl, adminPass: "stub-pass", adminUser: "admin", ...opts });
    expect(calls).toEqual([{ url: `${LOCAL.baseUrl}/FederationPeers`, scheme: "Basic" }]);
    expect(result.error?.message).toContain("No hub peer configured");
  });
});

// ─── a refused ambient credential with no pinned agent: the keys directory ────

describe("with no pinned agent, a refused ambient credential yields to the keys directory", () => {
  test("a key from the keys directory signs the request; no Basic header is sent", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env.HOME = tempDir("flair-3232-1b-home-");
    const keysDir = tempDir("flair-3232-1b-keys-");
    writeAgentKey(keysDir, "agent-a");
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    await authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir });
    expect(calls.map((c) => [c.url, scheme(c.authorization)])).toEqual([[`${LOCAL.baseUrl}/Agent`, "TPS-Ed25519"]]);
    const warned = stderr.mock.calls.map((c) => String(c[0])).join("");
    expect(warned).toContain("is sent with an agent key's Ed25519 signature instead");
    expect(warned).not.toContain("stub-pass");
  });

  test("when the instance rejects every key in the keys directory, the refusal is the error", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    spyOn(process.stderr, "write").mockImplementation(() => true);
    const sent: string[] = [];
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      sent.push(scheme(headers.authorization ?? headers.Authorization));
      return Response.json({ error: "unknown_agent" }, { status: 401 });
    }) as typeof fetch;
    process.env.HOME = tempDir("flair-3232-1b-home-");
    const keysDir = tempDir("flair-3232-1b-keys-");
    writeAgentKey(keysDir, "agent-a");
    writeAgentKey(keysDir, "agent-b");
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir }));
    expect(refusal.code).toBe("unproven_local_instance");
    expect(refusal.destination).toBe(LOCAL.baseUrl);
    expect(sent).toEqual(["TPS-Ed25519", "TPS-Ed25519"]);
  });
});

describe("a refused ambient credential whose signed requests cannot connect", () => {
  test("every key's signed request fails to connect: that connect failure is thrown, not the refusal", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    spyOn(process.stderr, "write").mockImplementation(() => true);
    const sent: string[] = [];
    const connectFailure = () => Object.assign(new Error("fixture: connect refused"), { cause: { code: "ECONNREFUSED" } });
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      sent.push(scheme(new Headers(init?.headers).get("authorization") ?? undefined));
      throw connectFailure();
    }) as unknown as typeof fetch;
    process.env.HOME = tempDir("flair-3232-r3-home-");
    const keysDir = tempDir("flair-3232-r3-keys-");
    writeAgentKey(keysDir, "agent-a");
    writeAgentKey(keysDir, "agent-b");
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    let thrown: unknown;
    try {
      await authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(thrown instanceof InstanceGuardRefusal).toBe(false);
    expect(isConnectPhaseFailure(thrown)).toBe(true);
    expect(sent).toEqual(["TPS-Ed25519", "TPS-Ed25519"]);
  });

  test("one key's request connects and is rejected, another's cannot connect: the refusal is the error", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    spyOn(process.stderr, "write").mockImplementation(() => true);
    let n = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      if (n++ === 0) return Response.json({ error: "unknown_agent" }, { status: 401 });
      throw Object.assign(new Error("fixture: connect refused"), { cause: { code: "ECONNREFUSED" } });
    }) as unknown as typeof fetch;
    process.env.HOME = tempDir("flair-3232-r3-home-");
    const keysDir = tempDir("flair-3232-r3-keys-");
    writeAgentKey(keysDir, "agent-a");
    writeAgentKey(keysDir, "agent-b");
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir }));
    expect(refusal.code).toBe("unproven_local_instance");
    expect(n).toBe(2);
  });
});

// ─── the ops endpoint the command derives ─────────────────────────────────────

describe("the ops port in Harper's config pairs only with that config's HTTP port", () => {
  test.each(["127.0.0.1:19001", "19001"])("operationsApi.network.port %s", (opsValue) => {
    const home = tempDir("flair-3232-1b-harper-home-");
    mkdirSync(join(home, ".flair", "data"), { recursive: true });
    writeFileSync(
      join(home, ".flair", "data", "harper-config.yaml"),
      `http:\n  port: ${HTTP_PORT}\noperationsApi:\n  network:\n    port: ${opsValue}\n`,
    );
    process.env.HOME = home;
    expect(credentialOpsUrl(`http://127.0.0.1:${HTTP_PORT}`)).toBe("http://127.0.0.1:19001");
    expect(credentialOpsUrl("http://127.0.0.1:29926")).toBe("http://127.0.0.1:29925");
  });
});

describe("the launchd checks' ops endpoint comes from Harper's ops bind", () => {
  test.each([
    ["127.0.0.1:19001", "http://127.0.0.1:19001"],
    ["[::1]:19001", "http://[::1]:19001"],
    ["::1:19001", "http://[::1]:19001"],
    ["0.0.0.0:19001", "http://127.0.0.1:19001"],
    ["19001", "http://127.0.0.1:19001"],
  ])("%s -> %s", (bind, url) => {
    expect(loopbackOpsUrl(bind)).toBe(url);
  });

  test.each([undefined, "", "ops", "127.0.0.1:", "127.0.0.1:0", "127.0.0.1:65536", "19001.5"])("%p names no ops endpoint", (bind) => {
    expect(loopbackOpsUrl(bind)).toBeUndefined();
  });
});

// ─── doctor --fix: the credential step of a launchd repair ────────────────────

describe("doctor --fix proves the environment credential before writing the pass file", () => {
  test("a refused instance is reported as a refusal, and no pass file is written", async () => {
    const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const home = tempDir("flair-3232-1b-repair-home-");
    process.env.HOME = home;
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const result = await materializeRepairAdminPass(HTTP_PORT, { operationsApi: { network: { port: `127.0.0.1:${OPS_PORT}` } } }, "/fixture/flair.plist");
    expect(result).toMatchObject({ kind: "refused", reason: "missing-credential", plistPath: "/fixture/flair.plist" });
    const detail = (result as { detail: string }).detail;
    expect(detail).toStartWith("refusing to repair the launchd plist: unproven_local_instance: refusing to send the admin credential to http://127.0.0.1:19926");
    expect(detail).toEndWith("Nothing was stopped, unloaded or rewritten.");
    expect(detail).not.toContain("stub-pass");
    expect(existsSync(join(home, ".flair", "admin-pass"))).toBe(false);
    expect(calls).toEqual([]);
  });

  test("a provable instance that accepts the credential gets the pass file", async () => {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const home = tempDir("flair-3232-1b-repair-home-");
    mkdirSync(join(home, ".flair"), { recursive: true });
    process.env.HOME = home;
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const result = await materializeRepairAdminPass(HTTP_PORT, { operationsApi: { network: { port: `127.0.0.1:${OPS_PORT}` } } }, "/fixture/flair.plist");
    expect(result).toBeNull();
    expect(calls.map((c) => [c.url, scheme(c.authorization)])).toEqual([[`${LOCAL.baseUrl}/FederationPeers`, "Basic"]]);
    expect(existsSync(join(home, ".flair", "admin-pass"))).toBe(true);
  });
});

// ─── a command that changes which process serves the instance ─────────────────

/** A loopback port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}


describe("a command checks the instance afresh after it stops or starts it", () => {
  test("after flair restart, the next credentialed request proves the process that now serves and is sent", async () => {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      if (!String(input).startsWith(LOCAL.baseUrl)) throw Object.assign(new Error("refused"), { cause: { code: "ECONNREFUSED" } });
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push(scheme(headers.authorization ?? headers.Authorization));
      return Response.json({});
    }) as typeof fetch;
    spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "error").mockImplementation(() => {});
    const home = tempDir("flair-3232-1b-restart-home-");
    const dataDir = join(home, ".flair", "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    process.env.HOME = home;
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const keysDir = tempDir("flair-3232-1b-keys-");
    await authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      await restartFlair(await freePort(), dataDir, {
        waitForExit: async () => {},
        startReplacement: async () => replaceInstance(host, 4343),
      });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    await authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir });
    expect(calls).toEqual(["Basic", "Basic"]);
    expect(host.count(PS_PATH, "command=")).toBe(2);
  });

  test("each flair federation watch cycle proves the process that serves then", async () => {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "error").mockImplementation(() => {});
    process.env.HOME = tempDir("flair-3232-1b-watch-home-");
    const peers: string[] = [];
    let secondCycle: () => void = () => {};
    const sawSecondCycle = new Promise<void>((resolve) => { secondCycle = resolve; });
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      if (String(input) === `${LOCAL.baseUrl}/FederationPeers`) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        peers.push(scheme(headers.authorization ?? headers.Authorization));
        // The instance restarts between the two cycles.
        if (peers.length === 1) replaceInstance(host, 4343);
        else secondCycle();
      }
      return Response.json({ peers: [] });
    }) as typeof fetch;
    const before = new Set(process.listeners("SIGTERM"));
    const watch = runFederationWatch({ interval: "5", target: LOCAL.baseUrl, opsTarget: LOCAL.opsUrl, adminPass: "stub-pass" });
    const stop = process.listeners("SIGTERM").find((l) => !before.has(l))!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([sawSecondCycle, new Promise<void>((resolve) => { timer = setTimeout(resolve, 9_000); })]);
    clearTimeout(timer);
    (stop as () => void)();
    await watch;
    expect(peers).toEqual(["Basic", "Basic"]);
    expect(host.count(PS_PATH, "command=")).toBe(2);
  }, 20_000);
});

// ─── round 2: each restart and stop path drops the command's guards ───────────

describe("after a restart or stop this command ran, the next credentialed request proves the process that serves then", () => {
  /** A command that sent once to the instance (pid 4242): its guard holds that process. */
  async function sentOnce() {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      if (!String(input).startsWith(LOCAL.baseUrl)) throw Object.assign(new Error("refused"), { cause: { code: "ECONNREFUSED" } });
      calls.push(scheme(new Headers(init?.headers).get("authorization") ?? undefined));
      return Response.json({});
    }) as typeof fetch;
    spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "error").mockImplementation(() => {});
    const home = tempDir("flair-3232-r2-lifecycle-home-");
    const dataDir = join(home, ".flair", "data");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    process.env.HOME = home;
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const keysDir = tempDir("flair-3232-r2-keys-");
    const send = () => authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir });
    await send();
    return { host, calls, dataDir, send };
  }

  test.each(["systemd", "direct"] as const)("restartFlair on Linux, restarted %s", async (how) => {
    const { host, calls, dataDir, send } = await sentOnce();
    await restartFlair(await freePort(), dataDir, {
      platform: "linux",
      restartOnLinux: async () => {
        replaceInstance(host, 4343);
        return how;
      },
    });
    await send();
    expect(calls).toEqual(["Basic", "Basic"]);
    expect(host.count(PS_PATH, "command=")).toBe(2);
  });

  test("restartFlair on Linux whose restart throws after the process was replaced (a health wait that times out)", async () => {
    const { host, calls, dataDir, send } = await sentOnce();
    await expect(restartFlair(await freePort(), dataDir, {
      platform: "linux",
      restartOnLinux: async () => {
        replaceInstance(host, 4343);
        throw new Error("fixture: health wait timed out after the unit restarted");
      },
    })).rejects.toThrow("fixture: health wait timed out");
    await send();
    expect(calls).toEqual(["Basic", "Basic"]);
    expect(host.count(PS_PATH, "command=")).toBe(2);
  });

  test("stopFlairProcess, then another process serves the ports", async () => {
    const { host, calls, dataDir, send } = await sentOnce();
    await stopFlairProcess(await freePort(), dataDir, { waitForExit: async () => {} });
    replaceInstance(host, 4343);
    await send();
    expect(calls).toEqual(["Basic", "Basic"]);
    expect(host.count(PS_PATH, "command=")).toBe(2);
  });

  test("flair upgrade's systemd restart and rollback (restartTreeUnits)", async () => {
    const { host, calls, send } = await sentOnce();
    restartTreeUnits([], () => replaceInstance(host, 4343));
    await send();
    expect(calls).toEqual(["Basic", "Basic"]);
    expect(host.count(PS_PATH, "command=")).toBe(2);
  });

  test.each([0, 1])("flair upgrade's restart through the newly installed CLI, which exits %d", async (code) => {
    const { host, calls, dataDir, send } = await sentOnce();
    const cliPath = join(tempDir("flair-3232-r2-newcli-"), "cli.js");
    writeFileSync(cliPath, `process.exit(${code});\n`);
    // The new CLI's restart replaces the process that serves the ports.
    replaceInstance(host, 4343);
    const restart = restartAfterUpgrade(await freePort(), dataDir, { cliPath, version: "0.0.0-fixture" });
    if (code === 0) expect(await restart).toBe(true);
    else await expect(restart).rejects.toThrow("failed to restart Flair");
    await send();
    expect(calls).toEqual(["Basic", "Basic"]);
    expect(host.count(PS_PATH, "command=")).toBe(2);
  });
});

// ─── round 2: the ops bind the launchd credential check is given ──────────────

describe("the launchd credential check uses the ops bind it is given, and refuses one that names no port", () => {
  test("doctor's credential step: an ops port that is not HTTP-1, with no FLAIR_OPS_PORT, is the one proved", async () => {
    const host = new FakeHost().start(4242, HARPER).listen(4242, HTTP_PORT, "127.0.0.1", 4).listen(4242, 19001, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const home = tempDir("flair-3232-r2-repair-home-");
    mkdirSync(join(home, ".flair"), { recursive: true });
    process.env.HOME = home;
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const result = await materializeRepairAdminPass(HTTP_PORT, { operationsApi: { network: { port: "127.0.0.1:19001" } } }, "/fixture/flair.plist");
    expect(result).toBeNull();
    expect(calls.map((c) => [c.url, scheme(c.authorization)])).toEqual([[`${LOCAL.baseUrl}/FederationPeers`, "Basic"]]);
    expect(existsSync(join(home, ".flair", "admin-pass"))).toBe(true);
  });

  test.each(["ops", "", "127.0.0.1:", "127.0.0.1:65536", true])("doctor's credential step: recorded bind %p -> refused; no OS read, request or pass file", async (bind) => {
    const host = FakeHost.harper();
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const home = tempDir("flair-3232-r2-repair-home-");
    process.env.HOME = home;
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const result = await materializeRepairAdminPass(HTTP_PORT, { operationsApi: { network: { port: bind } } }, "/fixture/flair.plist");
    expect(result).toMatchObject({ kind: "refused", reason: "missing-credential", plistPath: "/fixture/flair.plist" });
    const detail = (result as { detail: string }).detail;
    expect(detail).toStartWith("refusing to repair the launchd plist: Harper's recorded ops bind (operationsApi.network.port) is not a port or host:port");
    expect(detail).toContain("Set operationsApi.network.port in the instance's harper-config.yaml to its ops port");
    expect(detail).toEndWith("Nothing was stopped, unloaded or rewritten.");
    expect(host.runs).toEqual([]);
    expect(calls).toEqual([]);
    expect(existsSync(join(home, ".flair", "admin-pass"))).toBe(false);
  });
});
