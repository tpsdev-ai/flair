/**
 * instance-credential-send-3232.test.ts — flair#3232: the helper a direct
 * send uses (src/lib/instance-credential-send.ts) and the signed fallback it
 * shares with authedRequest (signInsteadOfAmbient, src/lib/auth-resolve.ts).
 *
 *   - An operations-API send goes through the command's guard; a refusal is
 *     thrown with nothing sent, and nothing else is tried.
 *   - A REST send whose ambient credential the guard refuses goes out with an
 *     agent signature instead; one whose credential this command was given
 *     does not. With `ownRecordsOf`, only the signer the caller names (`signer`,
 *     else the pinned `agentId`) signs, and only for that agent's own record.
 *   - The signed request never follows a redirect, and a signature the
 *     instance rejects ends in the guard's refusal.
 *   - A credential this command was given is named on stderr, by destination
 *     origin, before it goes to a destination that is not a loopback address.
 *
 * The guard reads a fake host (test/helpers/fake-listener-host.ts); the
 * redirect case sends to real local listeners.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import {
  ApiHttpError,
  applyAdminPassFile,
  authedRequest,
  resetIdentityOverrideNotices,
  resetOperatorAdminPasses,
} from "../../src/lib/auth-resolve.ts";
import { InstanceGuardRefusal, resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.ts";
import {
  instanceOpsFetch,
  instanceOpsFetcher,
  instanceRestRequest,
  SignedFallbackOtherAgent,
  type InstanceCredential,
} from "../../src/lib/instance-credential-send.ts";
import { tempDir } from "../helpers/temp-dir.ts";
import { DOCKER_PROXY, FakeHost, HARPER, HTTP_PORT, LOCAL, OPS_PORT } from "../helpers/fake-listener-host.ts";

const ENV = ["FLAIR_ADMIN_PASS", "HDB_ADMIN_PASSWORD", "FLAIR_TOKEN", "FLAIR_AGENT_ID", "FLAIR_OPS_PORT", "FLAIR_OPS_TARGET", "FLAIR_URL",
  "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HOME"] as const;
const saved = new Map<string, string | undefined>();
let realFetch: typeof fetch;
let stops: Array<() => void> = [];
beforeEach(() => {
  for (const name of ENV) saved.set(name, process.env[name]);
  for (const name of ENV) if (name !== "HOME") delete process.env[name];
  process.env.HOME = tempDir("flair-3232-helper-home-");
  realFetch = globalThis.fetch;
  resetCommandInstanceGuards();
  resetOperatorAdminPasses();
  resetIdentityOverrideNotices();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const stop of stops.splice(0)) stop();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetCommandInstanceGuards();
  resetOperatorAdminPasses();
  mock.restore();
});

const ENDPOINTS = { httpUrl: LOCAL.baseUrl, opsUrl: LOCAL.opsUrl };
const AMBIENT: InstanceCredential = { scheme: "basic", user: "admin", secret: "stub-pass", source: "FLAIR_ADMIN_PASS" };
const GIVEN: InstanceCredential = { ...AMBIENT, source: "--admin-pass-file" };
const BASIC = `Basic ${Buffer.from("admin:stub-pass").toString("base64")}`;

/** Both instance ports held by a process whose command line is not Harper's. */
const foreignHost = () => new FakeHost().start(700, DOCKER_PROXY).listen(700, HTTP_PORT, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);

type Call = { url: string; authorization: string | null };
/** Replace globalThis.fetch with a recorder answering `answer` (default 200 `{}`). */
function recordFetch(answer: (url: string) => Response = () => Response.json({})): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    return answer(String(input));
  }) as typeof fetch;
  return calls;
}

const scheme = (authorization: string | null) => (authorization ?? "").split(" ")[0];

/** A raw 32-byte Ed25519 seed under `<HOME>/.flair/keys`, the directory an agent key resolves from. */
function writeAgentKey(agentId: string): string {
  const dir = join(process.env.HOME!, ".flair", "keys");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agentId}.key`), randomBytes(32), { mode: 0o600 });
  return dir;
}

function stderrText(spy: ReturnType<typeof spyOn>): string {
  return spy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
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

// ─── operations-API sends ─────────────────────────────────────────────────────

describe("an operations-API send goes through the command's guard, and a refusal is final", () => {
  test("a provable instance receives the request with the Authorization value the helper sets", async () => {
    resetCommandInstanceGuards({ io: FakeHost.harper().darwin() });
    const calls = recordFetch();
    const res = await instanceOpsFetch(ENDPOINTS, AMBIENT, `${LOCAL.opsUrl}/`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ url: `${LOCAL.opsUrl}/`, authorization: BASIC }]);
  });

  test("a foreign listener: refused, nothing sent, and no signed request though an agent key is on hand", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const calls = recordFetch();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    writeAgentKey("agent-a");
    process.env.FLAIR_AGENT_ID = "agent-a";
    const refusal = await refusalOf(instanceOpsFetch(ENDPOINTS, AMBIENT, `${LOCAL.opsUrl}/`, { method: "POST", body: "{}" }));
    expect(refusal.code).toBe("unproven_local_instance");
    expect(calls).toEqual([]);
    expect(stderrText(stderr)).not.toContain("signature instead");
  });

  test("after a refusal, the helper tries no other ops endpoint and does not check the instance again", async () => {
    // Harper holds the HTTP port and the port below it; the ops endpoint the site resolved is another process's.
    const host = FakeHost.harper().start(700, DOCKER_PROXY).listen(700, 19001, "127.0.0.1", 4);
    resetCommandInstanceGuards({ io: host.darwin() });
    const calls = recordFetch();
    const send = instanceOpsFetcher({ httpUrl: LOCAL.baseUrl, opsUrl: "http://127.0.0.1:19001" }, AMBIENT);
    const first = await refusalOf(send("http://127.0.0.1:19001/", { method: "POST", body: "{}" }));
    expect(first.code).toBe("unproven_local_instance");
    expect(first.actor).toBe("process 700 (docker-proxy), listening on ops port 19001");
    const reads = host.runs.length;
    const second = await refusalOf(send("http://127.0.0.1:19001/", { method: "POST", body: "{}" }));
    expect(second.message).toBe(first.message);
    expect(host.runs.length).toBe(reads);
    expect(calls).toEqual([]);
  });

  test("a request that already names an Authorization header is refused before anything is sent", async () => {
    resetCommandInstanceGuards({ io: FakeHost.harper().darwin() });
    const calls = recordFetch();
    await expect(instanceOpsFetch(ENDPOINTS, AMBIENT, `${LOCAL.opsUrl}/`, { headers: { authorization: "Basic other" } }))
      .rejects.toThrow("the helper sets it from the credential");
    expect(calls).toEqual([]);
  });
});

// ─── REST sends ────────────────────────────────────────────────────────────────

describe("a REST send: a refused ambient credential yields to a signature, a given one never does", () => {
  test("ambient credential, foreign listener, agent key: the signed request is sent and no Basic one", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const calls = recordFetch();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const keysDir = writeAgentKey("agent-a");
    const body = await instanceRestRequest(ENDPOINTS, AMBIENT, "GET", "/HealthDetail", undefined, { agentId: "agent-a", keysDir });
    expect(body).toEqual({});
    expect(calls.map((c) => [c.url, scheme(c.authorization)])).toEqual([[`${LOCAL.baseUrl}/HealthDetail`, "TPS-Ed25519"]]);
    expect(stderrText(stderr)).toContain("is sent with an agent key's Ed25519 signature instead");
    expect(stderrText(stderr)).not.toContain("stub-pass");
  });

  test("ambient credential, no ops endpoint, a loadable agent key: the signed request is sent and no Basic one, though Harper holds the HTTP port", async () => {
    resetCommandInstanceGuards({ io: FakeHost.harper().darwin() });
    const calls = recordFetch();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const keysDir = writeAgentKey("agent-a");
    const body = await instanceRestRequest({ httpUrl: LOCAL.baseUrl, opsUrl: undefined }, AMBIENT, "GET", "/HealthDetail", undefined, { agentId: "agent-a", keysDir });
    expect(body).toEqual({});
    expect(calls.map((c) => [c.url, scheme(c.authorization)])).toEqual([[`${LOCAL.baseUrl}/HealthDetail`, "TPS-Ed25519"]]);
    expect(stderrText(stderr)).not.toContain("stub-pass");
  });

  test("a credential this command was given: refused and thrown, nothing sent, though an agent key is on hand", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const calls = recordFetch();
    const keysDir = writeAgentKey("agent-a");
    const refusal = await refusalOf(instanceRestRequest(ENDPOINTS, GIVEN, "GET", "/HealthDetail", undefined, { agentId: "agent-a", keysDir }));
    expect(refusal.code).toBe("unproven_local_instance");
    expect(calls).toEqual([]);
  });

  test("an HTTP port no visible process serves is refused without a signed request", async () => {
    resetCommandInstanceGuards({ io: new FakeHost().start(4242, HARPER).listen(4242, OPS_PORT, "127.0.0.1", 4).darwin() });
    const calls = recordFetch();
    const keysDir = writeAgentKey("agent-a");
    const refusal = await refusalOf(instanceRestRequest(ENDPOINTS, AMBIENT, "GET", "/HealthDetail", undefined, { agentId: "agent-a", keysDir }));
    expect(refusal.httpUnserved).toBe(true);
    expect(calls).toEqual([]);
  });

  test("a provable instance receives the Basic request; the caller gets the parsed body and its text", async () => {
    resetCommandInstanceGuards({ io: FakeHost.harper().darwin() });
    const calls = recordFetch(() => new Response('{"agentId":"agent-a"}', { status: 200, headers: { "content-type": "application/json" } }));
    let text = "";
    const body = await instanceRestRequest(ENDPOINTS, AMBIENT, "POST", "/BootstrapMemories", { agentId: "agent-a" }, {
      onBodyText: (t) => { text = t; },
    });
    expect(body).toEqual({ agentId: "agent-a" });
    expect(text).toBe('{"agentId":"agent-a"}');
    expect(calls).toEqual([{ url: `${LOCAL.baseUrl}/BootstrapMemories`, authorization: BASIC }]);
  });
});

// ─── what follows a signature the instance rejects ───────────────────────────

describe("authedRequest's onSignedFallback names the agent and key file whose signed request got a 2xx answer", () => {
  test("the pinned agent's key", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    const keysDir = writeAgentKey("agent-b");
    const reported: Array<{ agentId: string; keyPath: string }> = [];
    await authedRequest("GET", "/HealthDetail", undefined, { ...LOCAL, agentId: "agent-b", agentIdSource: "env", keysDir, onSignedFallback: (signer) => reported.push(signer) });
    expect(reported).toEqual([{ agentId: "agent-b", keyPath: join(keysDir, "agent-b.key") }]);
  });

  test("a keys-directory key, after an earlier key's signature is rejected", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    let seen = 0;
    recordFetch((url) => url.endsWith("/HealthDetail") && seen++ === 0
      ? Response.json({ error: "unknown_agent" }, { status: 401 })
      : Response.json({}));
    spyOn(process.stderr, "write").mockImplementation(() => true);
    writeAgentKey("agent-a");
    const keysDir = writeAgentKey("agent-b");
    const reported: Array<{ agentId: string; keyPath: string }> = [];
    await authedRequest("GET", "/HealthDetail", undefined, { ...LOCAL, keysDir, onSignedFallback: (signer) => reported.push(signer) });
    expect(reported).toEqual([{ agentId: "agent-b", keyPath: join(keysDir, "agent-b.key") }]);
  });

  test.each([401, 403])("the pinned agent's signed request answered %d: not called", async (status) => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const calls = recordFetch(() => Response.json({ error: status === 401 ? "unknown_agent" : "forbidden" }, { status }));
    spyOn(process.stderr, "write").mockImplementation(() => true);
    const keysDir = writeAgentKey("agent-b");
    const reported: Array<{ agentId: string; keyPath: string }> = [];
    await expect(authedRequest("GET", "/HealthDetail", undefined, { ...LOCAL, agentId: "agent-b", agentIdSource: "env", keysDir, onSignedFallback: (signer) => reported.push(signer) })).rejects.toThrow();
    expect(calls.map((c) => scheme(c.authorization))).toEqual(["TPS-Ed25519"]);
    expect(reported).toEqual([]);
  });
});

describe("ownRecordsOf: only the signer the caller names signs, and only for its own record", () => {
  /** Two loadable keys, agent-a and agent-b, in one keys directory. */
  function twoKeys(): string {
    writeAgentKey("agent-a");
    return writeAgentKey("agent-b");
  }
  const signedAs = (authorization: string | null) => (authorization ?? "").split(" ")[1]?.split(":")[0];

  test("a named signer that is not the first key by name: the owner's request is signed as that signer, and onSignedFallback names it", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const calls = recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    const keysDir = twoKeys();
    const reported: string[] = [];
    const body = await instanceRestRequest(ENDPOINTS, AMBIENT, "POST", "/BootstrapMemories", { agentId: "agent-b" }, {
      keysDir, ownRecordsOf: "agent-b", signer: { agentId: "agent-b", keyPath: join(keysDir, "agent-b.key") },
      onSignedFallback: (signer) => reported.push(signer),
    });
    expect(body).toEqual({});
    expect(calls.map((c) => [c.url, scheme(c.authorization), signedAs(c.authorization)])).toEqual([[`${LOCAL.baseUrl}/BootstrapMemories`, "TPS-Ed25519", "agent-b"]]);
    expect(reported).toEqual(["agent-b"]);
  });

  test("another agent's record: SignedFallbackOtherAgent names the signer, and nothing is sent", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const calls = recordFetch();
    const keysDir = twoKeys();
    const reported: string[] = [];
    let thrown: unknown;
    try {
      await instanceRestRequest(ENDPOINTS, AMBIENT, "POST", "/BootstrapMemories", { agentId: "agent-a" }, {
        keysDir, ownRecordsOf: "agent-a", signer: { agentId: "agent-b", keyPath: join(keysDir, "agent-b.key") },
        onSignedFallback: (signer) => reported.push(signer),
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SignedFallbackOtherAgent);
    expect((thrown as SignedFallbackOtherAgent).signer).toBe("agent-b");
    expect((thrown as SignedFallbackOtherAgent).owner).toBe("agent-a");
    expect(calls).toEqual([]);
    expect(reported).toEqual([]);
  });

  test("a pinned agent and no named signer: signed as the pinned agent for its own record", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const calls = recordFetch();
    spyOn(process.stderr, "write").mockImplementation(() => true);
    const keysDir = twoKeys();
    await instanceRestRequest(ENDPOINTS, AMBIENT, "POST", "/BootstrapMemories", { agentId: "agent-b" }, { keysDir, agentId: "agent-b", ownRecordsOf: "agent-b" });
    expect(calls.map((c) => [scheme(c.authorization), signedAs(c.authorization)])).toEqual([["TPS-Ed25519", "agent-b"]]);
  });

  test("no named signer and no pinned agent: the original refusal, and nothing is sent, though loadable keys are in the directory", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const calls = recordFetch();
    const keysDir = twoKeys();
    const refusal = await refusalOf(instanceRestRequest(ENDPOINTS, AMBIENT, "POST", "/BootstrapMemories", { agentId: "agent-a" }, { keysDir, ownRecordsOf: "agent-a" }));
    expect(refusal.message).toContain("refusing to send the admin credential");
    expect(calls).toEqual([]);
  });

  test("a named signer whose key file does not load: the original refusal, and nothing is sent", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const calls = recordFetch();
    const keysDir = tempDir("flair-3232-helper-keys-");
    writeFileSync(join(keysDir, "agent-a.key"), "not a key", { mode: 0o600 });
    const reported: string[] = [];
    const refusal = await refusalOf(instanceRestRequest(ENDPOINTS, AMBIENT, "POST", "/BootstrapMemories", { agentId: "agent-a" }, {
      keysDir, ownRecordsOf: "agent-a", signer: { agentId: "agent-a", keyPath: join(keysDir, "agent-a.key") },
      onSignedFallback: (signer) => reported.push(signer),
    }));
    expect(refusal.message).toContain("refusing to send the admin credential");
    expect(calls).toEqual([]);
    expect(reported).toEqual([]);
  });
});

describe("after a refusal, a signature the instance rejects ends in the refusal", () => {
  const viaAuthedRequest = (keysDir: string) =>
    authedRequest("GET", "/Agent", undefined, { ...LOCAL, agentId: "agent-a", agentIdSource: "env", keysDir });
  const viaHelper = (keysDir: string) =>
    instanceRestRequest(ENDPOINTS, AMBIENT, "GET", "/Agent", undefined, { agentId: "agent-a", keysDir });

  test.each([["authedRequest", viaAuthedRequest], ["the helper", viaHelper]] as const)(
    "%s: the pinned agent's signature rejected with a 401 -> the guard's refusal, after one signed attempt",
    async (_name, send) => {
      resetCommandInstanceGuards({ io: foreignHost().darwin() });
      spyOn(process.stderr, "write").mockImplementation(() => true);
      const calls = recordFetch(() => Response.json({ error: "unknown_agent" }, { status: 401 }));
      process.env.FLAIR_ADMIN_PASS = "stub-pass";
      const refusal = await refusalOf(send(writeAgentKey("agent-a")));
      expect(refusal.code).toBe("unproven_local_instance");
      expect(refusal.destination).toBe(LOCAL.baseUrl);
      expect(calls.map((c) => scheme(c.authorization))).toEqual(["TPS-Ed25519"]);
    },
  );

  test.each([["authedRequest", viaAuthedRequest], ["the helper", viaHelper]] as const)(
    "%s: a 403 for the signed request is thrown as itself",
    async (_name, send) => {
      resetCommandInstanceGuards({ io: foreignHost().darwin() });
      spyOn(process.stderr, "write").mockImplementation(() => true);
      recordFetch(() => Response.json({ error: "forbidden" }, { status: 403 }));
      process.env.FLAIR_ADMIN_PASS = "stub-pass";
      let caught: unknown;
      try {
        await send(writeAgentKey("agent-a"));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiHttpError);
      expect((caught as ApiHttpError).status).toBe(403);
    },
  );

  test("a keys directory holding only .key files that do not load: the refusal, no warning, nothing sent", async () => {
    resetCommandInstanceGuards({ io: foreignHost().darwin() });
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const calls = recordFetch();
    const keysDir = tempDir("flair-3232-helper-keys-");
    writeFileSync(join(keysDir, "agent-a.key"), "not a key", { mode: 0o600 });
    writeFileSync(join(keysDir, "agent-b.key"), Buffer.alloc(7, 1), { mode: 0o600 });
    process.env.FLAIR_ADMIN_PASS = "stub-pass";
    const refusal = await refusalOf(authedRequest("GET", "/Agent", undefined, { ...LOCAL, keysDir }));
    expect(refusal.code).toBe("unproven_local_instance");
    expect(stderrText(stderr)).not.toContain("This request is sent");
    expect(calls).toEqual([]);
  });
});

// ─── the signed request and redirects ────────────────────────────────────────

/** A real listener on 127.0.0.1 that records each request's path and Authorization scheme. */
async function listener(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; requests: Array<{ path: string; scheme: string }> }> {
  const requests: Array<{ path: string; scheme: string }> = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url ?? "", scheme: (req.headers.authorization ?? "").split(" ")[0] });
    req.resume();
    req.on("end", () => handle(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => { server.closeAllConnections(); server.close(); });
  return { port: (server.address() as { port: number }).port, requests };
}

describe("the signed request after a refusal never follows a redirect", () => {
  test.each([["the pinned agent's key", true], ["a key from the keys directory", false]] as const)(
    "%s: the 3xx is thrown with its status, and its location receives no request",
    async (_name, pinned) => {
      const destination = await listener((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
      const redirector = await listener((_req, res) => {
        res.writeHead(307, { location: `http://127.0.0.1:${destination.port}/Agent` });
        res.end();
      });
      // The guard sees a process that is not Harper's on the redirecting port.
      const host = new FakeHost().start(700, DOCKER_PROXY).listen(700, redirector.port, "127.0.0.1", 4).listen(700, OPS_PORT, "127.0.0.1", 4);
      resetCommandInstanceGuards({ io: host.darwin() });
      spyOn(process.stderr, "write").mockImplementation(() => true);
      process.env.FLAIR_ADMIN_PASS = "stub-pass";
      const keysDir = writeAgentKey("agent-a");
      let caught: unknown;
      try {
        await authedRequest("GET", "/Agent", undefined, {
          baseUrl: `http://127.0.0.1:${redirector.port}`, opsUrl: LOCAL.opsUrl, keysDir,
          ...(pinned ? { agentId: "agent-a", agentIdSource: "env" as const } : {}),
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiHttpError);
      expect((caught as ApiHttpError).status).toBe(307);
      expect(redirector.requests).toEqual([{ path: "/Agent", scheme: "TPS-Ed25519" }]);
      expect(destination.requests).toEqual([]);
    },
  );
});

// ─── a credential this command was given, to a remote destination ────────────

describe("a credential this command was given is named on stderr before it goes to a remote destination", () => {
  const REMOTE = { httpUrl: "https://host-a.example", opsUrl: "https://host-a.example:9925" };
  const NOTICE = "Notice: this command sends the admin credential given with --admin-pass-file to https://host-a.example, which is not a loopback address.\n";

  test("authedRequest: one line per destination origin, naming the origin and never the credential", async () => {
    const calls = recordFetch();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const file = join(tempDir("flair-3232-helper-pass-"), "admin-pass");
    writeFileSync(file, "stub-pass\n", { mode: 0o600 });
    const opts: { adminPass?: string; adminPassFile?: string } = { adminPassFile: file };
    applyAdminPassFile(opts);
    for (let i = 0; i < 2; i++) {
      await authedRequest("GET", "/Agent", undefined, { baseUrl: REMOTE.httpUrl, opsUrl: REMOTE.opsUrl, explicitAdminPass: opts.adminPass, keysDir: tempDir("flair-3232-helper-keys-") });
    }
    expect(calls.map((c) => scheme(c.authorization))).toEqual(["Basic", "Basic"]);
    expect(stderrText(stderr)).toBe(NOTICE);
  });

  test("the helper: the same line for a REST send", async () => {
    const calls = recordFetch();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    await instanceRestRequest(REMOTE, GIVEN, "GET", "/Agent", undefined);
    expect(calls.map((c) => [c.url, scheme(c.authorization)])).toEqual([["https://host-a.example/Agent", "Basic"]]);
    expect(stderrText(stderr)).toBe(NOTICE);
  });

  test("no line for a loopback destination, or for an ambient credential (which is refused)", async () => {
    resetCommandInstanceGuards({ io: FakeHost.harper().darwin() });
    const calls = recordFetch();
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    await instanceRestRequest(ENDPOINTS, GIVEN, "GET", "/Agent", undefined);
    await refusalOf(instanceOpsFetch(REMOTE, AMBIENT, "https://host-a.example:9925/", { method: "POST", body: "{}" }));
    expect(calls.map((c) => c.url)).toEqual([`${LOCAL.baseUrl}/Agent`]);
    expect(stderrText(stderr)).toBe("");
  });
});
