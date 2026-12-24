/**
 * flair#3466 — every `flair mcp` subcommand that takes an issuer refuses a
 * non-origin value before the MCP command handler makes a request, and prints
 * none of its userinfo, path, query or fragment.
 *
 * Cases marked "command" run the registered command (commander wiring and the
 * `.action()` handler) in this process. Two cases call refreshMcpOAuthFlag
 * directly. A real HTTP server on 127.0.0.1 counts only requests that reach it;
 * a recorder wrapped around globalThis.fetch records every attempt, including
 * ones Node's Request rejects before transport. Accepted enable dry runs assert
 * zero requests and zero attempts. Output is captured from console.log,
 * console.error, console.warn, process.stdout.write and process.stderr.write
 * (console.info and console.debug are not captured). Each case pins the
 * command, issuer source and options its title names; other source and option
 * combinations are follow-ups in #3477.
 */
import { afterAll, beforeAll, beforeEach, afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { bindCli, register } from "../../src/commands/mcp.ts";
import { refreshMcpOAuthFlag } from "../../src/lib/mcp-enable.ts";
import { simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { setInstancePairOsReadsForTests } from "../../src/lib/local-instance-pair.ts";

const MARKER = "http://u:SECRETUSER@127.0.0.1:PORT/SECRETPATH?q=SECRETQ#SECRETF";
const MARKERS = ["SECRETUSER", "SECRETPATH", "SECRETQ", "SECRETF"];
const ENV_NAMES = [
  "HOME", "TMPDIR", "FLAIR_MCP_ISSUER", "FLAIR_PUBLIC_URL", "FLAIR_URL",
  "FLAIR_ADMIN_PASS", "FLAIR_ADMIN_USER", "FLAIR_KEY_DIR",
  "FLAIR_MCP_CLIENT_ASSERTION_AUDIENCE",
];

let server: Server;
let port = 0;
let requests: string[] = [];
let home = "";
let savedEnv: Record<string, string | undefined> = {};
let attempts: string[] = [];
const realFetch = globalThis.fetch;

function origin(): string {
  return `http://127.0.0.1:${port}`;
}

/** An issuer value that is not an origin and carries no userinfo: a
 *  path-only value that can reach the server when fetched. */
function localPathIssuer(): string {
  return `${origin()}/SECRETPATH`;
}

/** A public issuer value that is not an origin and carries no userinfo. */
function externalPathIssuer(): string {
  return "https://host-a.example.com/SECRETPATH";
}

/** A non-origin http value that carries userinfo, a path, a query and a
 *  fragment. */
function combinedIssuer(): string {
  return MARKER.replace("PORT", String(port));
}

function attemptUrl(input: any): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === "string") return input.url;
  return String(input);
}

/** Record every fetch attempt, then delegate. A Request that rejects the
 *  credential-bearing fixture never reaches the server, so the server count
 *  alone cannot fail; this recorder sees the attempt. */
function startAttempts(base: typeof fetch = realFetch): void {
  attempts = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    attempts.push(attemptUrl(input));
    return base(input, init);
  }) as typeof fetch;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url ?? ""}`);
    if (req.url === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        issuer: origin(),
        token_endpoint: `${origin()}/oauth/mcp/token`,
        client_id_metadata_document_supported: true,
        token_endpoint_auth_methods_supported: ["none"],
      }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server port");
  port = address.port;
  bindCli({
    resolveOpsPort: (opts) => Number(opts.opsPort ?? port),
    privKeyPath: (id) => join(home, `${id}.priv`),
    pubKeyPath: (id) => join(home, `${id}.pub`),
    b64url: () => "",
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  home = mkdtempSync(join(tmpdir(), "flair-3466-issuer-"));
  mkdirSync(join(home, "keys"), { recursive: true, mode: 0o700 });
  savedEnv = {};
  for (const name of ENV_NAMES) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  process.env.HOME = home;
  process.env.TMPDIR = home;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(home, { recursive: true, force: true });
});

/** Record a process stream write as text; the stream receives nothing. */
function captureWrite(sink: string[]): typeof process.stdout.write {
  return ((chunk: unknown, ...rest: unknown[]) => {
    sink.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    const done = rest.find((value) => typeof value === "function");
    if (typeof done === "function") done();
    return true;
  }) as typeof process.stdout.write;
}

async function runCli(
  args: string[],
  base: typeof fetch = realFetch,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // 2c-i: a grant proves the loopback HTTP/operations pair before it writes.
  const restoreGuards = simulateProvableInstances();
  setInstancePairOsReadsForTests({
    listeners: (_port: number) => ({ kind: "listeners" as const, pids: [5252] }),
    birth: (_pid: number) => ({ kind: "birth" as const, id: "5252@100" }),
    commandLine: (_pid: number) => "node /tmp/x/node_modules/harper/dist/bin/harper.js",
  });
  const exit = process.exit;
  const log = console.log;
  const error = console.error;
  const warn = console.warn;
  const writeOut = process.stdout.write;
  const writeErr = process.stderr.write;
  const stdout: string[] = [];
  const stderr: string[] = [];
  let code: number | null = null;
  startAttempts(base);
  process.exit = ((value?: number) => {
    code = value ?? 0;
    throw new Error(`exit ${code}`);
  }) as typeof process.exit;
  console.log = (...parts: unknown[]) => {
    stdout.push(parts.join(" "));
  };
  console.error = (...parts: unknown[]) => {
    stderr.push(parts.join(" "));
  };
  console.warn = (...parts: unknown[]) => {
    stderr.push(parts.join(" "));
  };
  process.stdout.write = captureWrite(stdout);
  process.stderr.write = captureWrite(stderr);
  try {
    const program = new Command();
    register(program);
    await program.parseAsync(["node", "flair", ...args]);
  } catch (err) {
    if (!(err instanceof Error) || !/^exit \d+$/.test(err.message)) throw err;
    code = Number(err.message.slice("exit ".length));
  } finally {
    process.exit = exit;
    console.log = log;
    console.error = error;
    console.warn = warn;
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
    setInstancePairOsReadsForTests(null);
    restoreGuards();
    globalThis.fetch = realFetch;
  }
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

function both(res: { stdout: string; stderr: string }): string {
  return `${res.stdout}\n${res.stderr}`;
}

function expectNoMarker(output: string): void {
  for (const marker of MARKERS) expect(output).not.toContain(marker);
}

function expectPartsNamed(output: string): void {
  expect(output).toContain("--issuer must be an absolute http(s) origin with no path");
  expect(output).toContain("userinfo");
  expect(output).toContain("a path");
  expect(output).toContain("a query");
  expect(output).toContain("a fragment");
}

function expectPathOnlyNamed(output: string): void {
  expect(output).toContain("--issuer must be an absolute http(s) origin with no path");
  expect(output).toContain("with a path");
  expect(output).not.toContain("userinfo");
}

test("command: enable refuses a path-prefixed --instance at the target check", async () => {
  const res = await runCli([
    "mcp", "enable", "--instance", externalPathIssuer(), "--admin-pass", "fixture", "--dry-run",
  ]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expect(res.stderr).toContain("Target must be a canonical http:// or https:// origin");
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: enable --json refuses a path-prefixed FLAIR_URL on stderr", async () => {
  process.env.FLAIR_URL = externalPathIssuer();
  const res = await runCli(["mcp", "enable", "--admin-pass", "fixture", "--dry-run", "--json"]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expect(res.stderr).toContain("Target must be a canonical http:// or https:// origin");
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: enable --refresh-flag refuses a path-prefixed --instance at the target check", async () => {
  const res = await runCli([
    "mcp", "enable", "--instance", externalPathIssuer(), "--refresh-flag", "--admin-pass", "fixture",
  ]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expect(res.stderr).toContain("Target must be a canonical http:// or https:// origin");
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: enable --refresh-flag --json refuses a path-prefixed FLAIR_URL on stderr", async () => {
  process.env.FLAIR_URL = externalPathIssuer();
  const res = await runCli(["mcp", "enable", "--refresh-flag", "--admin-pass", "fixture", "--json"]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expect(res.stderr).toContain("Target must be a canonical http:// or https:// origin");
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: enable --json prints the issuer refusal as JSON", async () => {
  const res = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--issuer", externalPathIssuer(),
    "--admin-pass", "fixture", "--dry-run", "--json",
  ]);
  expect(res.code).toBe(1);
  expectNoMarker(both(res));
  const body = JSON.parse(res.stdout);
  expect(body.ok).toBe(false);
  expect(body.dryRun).toBe(true);
  expect(body.failedStep).toBe("issuer-origin-check");
  expect(body.refused.message).toContain("must be an absolute http(s) origin");
  expect(body.steps).toEqual([
    { step: "issuer-origin-check", ok: false, detail: body.refused.message },
  ]);
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: enable --refresh-flag --json prints the issuer refusal as JSON", async () => {
  const res = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--refresh-flag",
    "--issuer", externalPathIssuer(), "--admin-pass", "fixture", "--json",
  ]);
  expect(res.code).toBe(1);
  expectNoMarker(both(res));
  const body = JSON.parse(res.stdout);
  expect(body.failedStep).toBe("issuer-origin-check");
  expect(body.refused.message).toContain("must be an absolute http(s) origin");
  expect(body.steps).toEqual([
    { step: "issuer-origin-check", ok: false, detail: body.refused.message },
  ]);
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: enable --refresh-flag prints the issuer refusal and names the parts", async () => {
  const res = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--refresh-flag",
    "--issuer", combinedIssuer(), "--admin-pass", "fixture",
  ], (async () => {
    throw new Error("unexpected request");
  }) as unknown as typeof fetch);
  expect(res.code).toBe(1);
  expectPartsNamed(res.stdout);
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("direct: refreshMcpOAuthFlag returns a refusal without an attempt", async () => {
  startAttempts((async () => {
    throw new Error("unexpected request");
  }) as unknown as typeof fetch);
  const result = await refreshMcpOAuthFlag({
    instance: "https://host-a.example.com",
    issuer: externalPathIssuer(),
    adminUser: "admin",
    adminPass: "fixture",
    fabric: false,
    dryRun: false,
    secretsStagingPath: join(home, "secrets.env"),
  });
  expect(result.ok).toBe(false);
  expect(result.dryRun).toBe(false);
  expect(result.failedStep).toBe("issuer-origin-check");
  const message = result.refused?.message ?? "";
  expect(message).toContain("--issuer must be an absolute http(s) origin with no path");
  expectNoMarker(message);
  expect(result.steps).toEqual([
    { step: "target-shape-check", ok: true, detail: "https://host-a.example.com: target shape accepted" },
    { step: "issuer-origin-check", ok: false, detail: message },
  ]);
  expect(attempts).toEqual([]);
});

test("direct: accepted refresh dry run reports its provisioning step", async () => {
  startAttempts((async () => {
    throw new Error("unexpected request");
  }) as unknown as typeof fetch);
  const result = await refreshMcpOAuthFlag({
    instance: "https://host-a.example.com",
    adminUser: "admin",
    adminPass: "fixture",
    fabric: false,
    dryRun: true,
  });
  expect(result.ok).toBe(true);
  expect(result.dryRun).toBe(true);
  expect(result.steps.at(-1)?.step).toBe("secrets-provisioning");
  expect(result.steps.at(-1)?.detail).toContain("would attempt an encrypted FLAIR_MCP_OAUTH=true update");
  expect(attempts).toEqual([]);
});

test("command: grant prints its refusal to stderr and nothing to stdout", async () => {
  const res = await runCli(["mcp", "grant", "agent-a", "--issuer", externalPathIssuer()]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expectPathOnlyNamed(res.stderr);
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: revoke refuses an issuer from FLAIR_PUBLIC_URL before any attempt", async () => {
  process.env.FLAIR_PUBLIC_URL = externalPathIssuer();
  const res = await runCli(["mcp", "revoke", "agent-a"]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expectPathOnlyNamed(res.stderr);
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: grant refuses an issuer from FLAIR_MCP_ISSUER before any attempt", async () => {
  process.env.FLAIR_MCP_ISSUER = localPathIssuer();
  const res = await runCli(["mcp", "grant", "agent-a"]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expectPathOnlyNamed(res.stderr);
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: revoke refuses a path-only --issuer before any attempt", async () => {
  const res = await runCli(["mcp", "revoke", "agent-a", "--issuer", localPathIssuer()]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expectPathOnlyNamed(res.stderr);
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: token refuses a non-origin environment issuer before any attempt", async () => {
  writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
  process.env.FLAIR_MCP_ISSUER = localPathIssuer();
  const res = await runCli(["mcp", "token", "--agent-id", "agent-a", "--keys-dir", join(home, "keys")]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expectPathOnlyNamed(res.stderr);
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: enable refuses a combined-marker issuer, showing its origin and naming its userinfo, path, query and fragment", async () => {
  const res = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--issuer", combinedIssuer(),
    "--admin-pass", "fixture", "--dry-run",
  ]);
  expect(res.code).toBe(1);
  expectNoMarker(both(res));
  expectPartsNamed(res.stdout);
  expect(res.stdout).toContain(`got ${origin()} with userinfo, a path, a query and a fragment`);
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: token refuses a path-only --issuer before any attempt", async () => {
  writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
  const res = await runCli([
    "mcp", "token", "--agent-id", "agent-a", "--keys-dir", join(home, "keys"),
    "--issuer", localPathIssuer(), "--assertion-audience", "issuer",
    "--client-id", `${origin()}/MCPClientMetadata/agent-a`,
    "--token-endpoint", `${origin()}/oauth/mcp/token`,
    "--dry-run",
  ]);
  expect(res.code).toBe(1);
  expect(res.stdout).toBe("");
  expectPathOnlyNamed(res.stderr);
  expectNoMarker(both(res));
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test.each(["explicit", "environment"] as const)(
  "command: token refuses an invalid %s primary issuer when --client-id, --token-endpoint and --resource are passed",
  async (source) => {
    writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
    if (source === "environment") process.env.FLAIR_MCP_ISSUER = localPathIssuer();
    const issuerFlag = source === "explicit" ? ["--issuer", localPathIssuer()] : [];
    const res = await runCli([
      "mcp", "token", "--agent-id", "agent-a", "--keys-dir", join(home, "keys"), ...issuerFlag,
      "--client-id", `${origin()}/MCPClientMetadata/agent-a`,
      "--token-endpoint", `${origin()}/oauth/mcp/token`,
      "--resource", `${origin()}/mcp`,
      "--dry-run",
    ]);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expectPathOnlyNamed(res.stderr);
    expectNoMarker(both(res));
    expect(attempts).toEqual([]);
    expect(requests).toEqual([]);
  },
);

test("command: token refuses a bad environment issuer when a derived default is not passed", async () => {
  writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
  const explicit: Array<[string, string[]]> = [
    ["--client-id", ["--client-id", `${origin()}/MCPClientMetadata/agent-a`]],
    ["--token-endpoint", ["--token-endpoint", `${origin()}/oauth/mcp/token`]],
    ["--resource", ["--resource", `${origin()}/mcp`]],
  ];
  for (const [omit] of explicit) {
    process.env.FLAIR_MCP_ISSUER = localPathIssuer();
    const flags = explicit.filter(([flag]) => flag !== omit).flatMap(([, pair]) => pair);
    const res = await runCli([
      "mcp", "token", "--agent-id", "agent-a", "--keys-dir", join(home, "keys"),
      "--issuer", origin(), "--dry-run", ...flags,
    ]);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expectPathOnlyNamed(res.stderr);
    expectNoMarker(both(res));
    expect(attempts).toEqual([]);
    expect(requests).toEqual([]);
  }
});

test("command: token dry run reports the explicit values in the proposed request, not the environment defaults", async () => {
  writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
  const explicit = "https://host-c.example.com";
  for (const envIssuer of [localPathIssuer(), "https://host-b.example.com"]) {
    process.env.FLAIR_MCP_ISSUER = envIssuer;
    const res = await runCli([
      "mcp", "token", "--agent-id", "agent-a", "--keys-dir", join(home, "keys"),
      "--issuer", explicit,
      "--client-id", `${explicit}/MCPClientMetadata/agent-a`,
      "--token-endpoint", `${explicit}/oauth/mcp/token`,
      "--resource", `${explicit}/mcp`,
      "--dry-run", "--json",
    ]);
    expect(res.code).toBe(null);
    expect(res.stderr).toBe("");
    expectNoMarker(both(res));
    const body = JSON.parse(res.stdout);
    expect(body.wouldSendForm.client_id).toBe(`${explicit}/MCPClientMetadata/agent-a`);
    expect(body.claims.iss).toBe(`${explicit}/MCPClientMetadata/agent-a`);
    expect(body.tokenEndpoint).toBe(`${explicit}/oauth/mcp/token`);
    expect(body.claims.aud).toBe(`${explicit}/oauth/mcp/token`);
    expect(body.wouldSendForm.resource).toBe(`${explicit}/mcp`);
    expect(attempts).toEqual([]);
  }
});

test("command: token accepts a whitespace-padded FLAIR_MCP_ISSUER origin and derives the defaults from it", async () => {
  writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
  process.env.FLAIR_MCP_ISSUER = "  https://host-b.example.com  ";
  const res = await runCli([
    "mcp", "token", "--agent-id", "agent-a", "--keys-dir", join(home, "keys"), "--dry-run", "--json",
  ]);
  expect(res.code).toBe(null);
  expect(res.stderr).toBe("");
  const body = JSON.parse(res.stdout);
  expect(body.wouldSendForm.client_id).toBe("https://host-b.example.com/MCPClientMetadata/agent-a");
  expect(body.tokenEndpoint).toBe("https://host-b.example.com/oauth/mcp/token");
  expect(body.wouldSendForm.resource).toBe("https://host-b.example.com/mcp");
  expect(attempts).toEqual([]);
});

test("command: token with an empty --resource and the other two values passed omits the resource", async () => {
  writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
  process.env.FLAIR_MCP_ISSUER = localPathIssuer();
  const res = await runCli([
    "mcp", "token", "--agent-id", "agent-a", "--keys-dir", join(home, "keys"),
    "--issuer", origin(),
    "--client-id", `${origin()}/MCPClientMetadata/agent-a`,
    "--token-endpoint", `${origin()}/oauth/mcp/token`,
    "--resource", "",
    "--dry-run", "--json",
  ]);
  expect(res.code).toBe(null);
  expect(res.stderr).toBe("");
  expectNoMarker(both(res));
  const body = JSON.parse(res.stdout);
  expect(body.wouldSendForm.client_id).toBe(`${origin()}/MCPClientMetadata/agent-a`);
  expect(body.tokenEndpoint).toBe(`${origin()}/oauth/mcp/token`);
  expect(body.wouldSendForm).not.toHaveProperty("resource");
  expect(attempts).toEqual([]);
});

test("command: enable accepts an origin issuer in a dry run", async () => {
  const res = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--issuer", "https://host-a.example.com",
    "--idp-client-id", "fixture-id", "--idp-client-secret", "fixture-secret", "--idp-subject", "fixture-subject",
    "--admin-pass", "fixture", "--dry-run",
  ]);
  expect(res.code).toBe(null);
  expect(res.stdout).toContain("issuer https://host-a.example.com is an absolute http(s) origin");
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: enable --refresh-flag accepts an origin issuer in a dry run", async () => {
  const res = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--refresh-flag",
    "--issuer", "https://host-a.example.com", "--admin-pass", "fixture", "--dry-run",
  ]);
  expect(res.code).toBe(null);
  expect(res.stdout).not.toContain("must be an absolute http(s) origin");
  expect(attempts).toEqual([]);
  expect(requests).toEqual([]);
});

test("command: accepted grant --json prints parseable entry and config", async () => {
  const fake = (async (input: any, init?: any) => {
    if (attemptUrl(input).endsWith("/.well-known/oauth-authorization-server")) {
      return new Response(
        JSON.stringify({
          issuer: origin(),
          token_endpoint: `${origin()}/oauth/mcp/token`,
          client_id_metadata_document_supported: true,
          token_endpoint_auth_methods_supported: ["none"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.operation === "get_configuration") {
      return new Response(JSON.stringify({ http: { port: "8123" }, operationsApi: { network: { port: String(port) } } }), { status: 200 });
    }
    if (body.operation === "search_by_value") return new Response("[]", { status: 200 });
    if (body.op === "prepare") {
      return new Response(JSON.stringify({ op: "prepare", for: body.for, id: body.id, protocol: 1, mode: "mcpClient", version: null }), { status: 200 });
    }
    if (body.op === "insertAgent") {
      const at = "2026-01-02T03:04:05.000Z";
      return new Response(JSON.stringify({
        op: "insertAgent", effect: "inserted", inserted_hashes: [body.id], skipped_hashes: [], version: "1",
        stored: { id: body.id, name: body.id, displayName: body.id, type: "agent", kind: "agent", status: "active",
          admin: false, defaultTrustTier: "unverified", publicKey: body.publicKey, runtime: "headless",
          createdAt: at, updatedAt: at, originatorInstanceId: null },
      }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const res = await runCli([
    "mcp", "grant", "agent-a", "--issuer", origin(), "--admin-pass", "fixture",
    "--keys-dir", join(home, "keys"), "--manifest", join(home, "clients.json"),
    "--ops-port", String(port), "--json",
  ], fake);
  expect(res.code).toBe(null);
  expect(res.stderr).toBe("");
  const body = JSON.parse(res.stdout);
  expect(body.entry.name).toBe("agent-a");
  expect(body.entry.clientId).toBe(`${origin()}/MCPClientMetadata/agent-a`);
  expect(body.config).toBeDefined();
  expect(attempts[0]).toBe(`${origin()}/.well-known/oauth-authorization-server`);
});

test("command: revoke accepts an origin issuer and probes its metadata", async () => {
  const res = await runCli([
    "mcp", "revoke", "agent-a", "--issuer", origin(), "--admin-pass", "fixture",
    "--manifest", join(home, "clients.json"), "--ops-port", String(port),
  ]);
  expect(res.code).toBe(1);
  expect(res.stdout + res.stderr).not.toContain("must be an absolute http(s) origin");
  expect(requests[0]).toBe("GET /.well-known/oauth-authorization-server");
});

test("command: token accepts an origin issuer and reads its metadata", async () => {
  writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
  const res = await runCli([
    "mcp", "token", "--agent-id", "agent-a", "--issuer", origin(),
    "--client-id", `${origin()}/MCPClientMetadata/agent-a`,
    "--token-endpoint", `${origin()}/oauth/mcp/token`,
    "--assertion-audience", "issuer", "--keys-dir", join(home, "keys"), "--dry-run",
  ]);
  expect(res.code).toBe(null);
  expect(res.stdout + res.stderr).not.toContain("must be an absolute http(s) origin");
  expect(res.stdout).toContain("client_assertion");
  expect(requests[0]).toBe("GET /.well-known/oauth-authorization-server");
});
