/**
 * flair#3466 — every `flair mcp` subcommand that takes an issuer refuses a
 * non-origin value before it builds a URL from it or makes a request.
 *
 * Each case runs the COMMAND (commander wiring and the `.action()` handler) in
 * this process, with a real HTTP server on 127.0.0.1. The server counts requests,
 * so the refusal cases prove zero requests reached it, and the accepted cases
 * prove the command got past the check and sent the request it makes.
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

const MARKER = "http://u:SECRETUSER@127.0.0.1:PORT/SECRETPATH?q=SECRETQ#SECRETF";
const MARKERS = ["SECRETUSER", "SECRETPATH", "SECRETQ", "SECRETF"];
const ENV_NAMES = [
  "HOME", "TMPDIR", "FLAIR_MCP_ISSUER", "FLAIR_PUBLIC_URL", "FLAIR_URL",
  "FLAIR_ADMIN_PASS", "FLAIR_ADMIN_USER", "FLAIR_KEY_DIR",
];

let server: Server;
let port = 0;
let requests: string[] = [];
let home = "";
let savedEnv: Record<string, string | undefined> = {};

function origin(): string {
  return `http://127.0.0.1:${port}`;
}

function badIssuer(): string {
  return MARKER.replace("PORT", String(port));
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
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  home = mkdtempSync(join(tmpdir(), "flair-3466-issuer-"));
  mkdirSync(join(home, "keys"), { recursive: true });
  savedEnv = {};
  for (const name of ENV_NAMES) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  process.env.HOME = home;
  process.env.TMPDIR = home;
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(home, { recursive: true, force: true });
});

async function runCli(args: string[]): Promise<{ code: number | null; output: string }> {
  const exit = process.exit;
  const log = console.log;
  const error = console.error;
  const output: string[] = [];
  let code: number | null = null;
  process.exit = ((value?: number) => {
    code = value ?? 0;
    throw new Error(`exit ${code}`);
  }) as typeof process.exit;
  console.log = console.error = (...parts: unknown[]) => {
    output.push(parts.join(" "));
  };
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
  }
  return { code, output: output.join("\n") };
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

test("enable refuses before any request and names the parts", async () => {
  const { code, output } = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--issuer", badIssuer(),
    "--admin-pass", "fixture", "--dry-run",
  ]);
  expect(code).toBe(1);
  expectNoMarker(output);
  expectPartsNamed(output);
  expect(requests).toEqual([]);
});

test("enable --refresh-flag refuses before any request and names the parts", async () => {
  const { code, output } = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--refresh-flag",
    "--issuer", badIssuer(), "--admin-pass", "fixture",
  ]);
  expect(code).toBe(1);
  expectNoMarker(output);
  expectPartsNamed(output);
  expect(requests).toEqual([]);
});

test("refreshMcpOAuthFlag refuses a non-origin issuer before any request", async () => {
  let calls = 0;
  const result = await refreshMcpOAuthFlag(
    {
      instance: "https://host-a.example.com",
      issuer: badIssuer(),
      adminUser: "admin",
      adminPass: "fixture",
      fabric: false,
      dryRun: false,
      secretsStagingPath: join(home, "secrets.env"),
    },
    { fetchImpl: (async () => { calls++; throw new Error("unexpected request"); }) as unknown as typeof fetch },
  );
  expect(result.ok).toBe(false);
  expect(result.failedStep).toBe("issuer-origin-check");
  expect(result.steps.at(-1)?.detail).toContain("userinfo");
  expect(calls).toBe(0);
});

test("grant refuses before the metadata probe and names the parts", async () => {
  const { code, output } = await runCli(["mcp", "grant", "agent-a", "--issuer", badIssuer()]);
  expect(code).toBe(1);
  expectNoMarker(output);
  expectPartsNamed(output);
  expect(requests).toEqual([]);
});

test("revoke refuses before the metadata probe and names the parts", async () => {
  const { code, output } = await runCli(["mcp", "revoke", "agent-a", "--issuer", badIssuer()]);
  expect(code).toBe(1);
  expectNoMarker(output);
  expectPartsNamed(output);
  expect(requests).toEqual([]);
});

test("grant refuses an issuer from FLAIR_MCP_ISSUER before the metadata probe", async () => {
  process.env.FLAIR_MCP_ISSUER = badIssuer();
  const { code, output } = await runCli(["mcp", "grant", "agent-a"]);
  expect(code).toBe(1);
  expectNoMarker(output);
  expectPartsNamed(output);
  expect(requests).toEqual([]);
});

test("revoke refuses an issuer from FLAIR_PUBLIC_URL before the metadata probe", async () => {
  process.env.FLAIR_PUBLIC_URL = badIssuer();
  const { code, output } = await runCli(["mcp", "revoke", "agent-a"]);
  expect(code).toBe(1);
  expectNoMarker(output);
  expectPartsNamed(output);
  expect(requests).toEqual([]);
});

test("token refuses before reading a key and names the parts", async () => {
  const { code, output } = await runCli([
    "mcp", "token", "--agent-id", "agent-a", "--issuer", badIssuer(), "--dry-run",
  ]);
  expect(code).toBe(1);
  expectNoMarker(output);
  expectPartsNamed(output);
  expect(requests).toEqual([]);
});

test("enable accepts an origin issuer in a dry run", async () => {
  const { code, output } = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--issuer", "https://host-a.example.com",
    "--idp-client-id", "fixture-id", "--idp-client-secret", "fixture-secret", "--idp-subject", "fixture-subject",
    "--admin-pass", "fixture", "--dry-run",
  ]);
  expect(code).toBe(null);
  expect(output).toContain("issuer https://host-a.example.com is an absolute http(s) origin");
  expect(requests).toEqual([]);
});

test("enable --refresh-flag accepts an origin issuer in a dry run", async () => {
  const { code, output } = await runCli([
    "mcp", "enable", "--instance", "https://host-a.example.com", "--refresh-flag",
    "--issuer", "https://host-a.example.com", "--admin-pass", "fixture", "--dry-run",
  ]);
  expect(code).toBe(null);
  expect(output).not.toContain("must be an absolute http(s) origin");
  expect(requests).toEqual([]);
});

test("grant accepts an origin issuer and probes its metadata", async () => {
  const { code, output } = await runCli([
    "mcp", "grant", "agent-a", "--issuer", origin(), "--admin-pass", "fixture",
    "--keys-dir", join(home, "keys"), "--manifest", join(home, "clients.json"), "--ops-port", String(port),
  ]);
  expect(code).toBe(1);
  expect(output).not.toContain("must be an absolute http(s) origin");
  expect(requests[0]).toBe("GET /.well-known/oauth-authorization-server");
});

test("revoke accepts an origin issuer and probes its metadata", async () => {
  const { code, output } = await runCli([
    "mcp", "revoke", "agent-a", "--issuer", origin(), "--admin-pass", "fixture",
    "--manifest", join(home, "clients.json"), "--ops-port", String(port),
  ]);
  expect(code).toBe(1);
  expect(output).not.toContain("must be an absolute http(s) origin");
  expect(requests[0]).toBe("GET /.well-known/oauth-authorization-server");
});

test("token accepts an origin issuer and reads its metadata", async () => {
  writeFileSync(join(home, "keys", "agent-a.key"), randomBytes(32));
  const { code, output } = await runCli([
    "mcp", "token", "--agent-id", "agent-a", "--issuer", origin(),
    "--client-id", `${origin()}/MCPClientMetadata/agent-a`,
    "--token-endpoint", `${origin()}/oauth/mcp/token`,
    "--assertion-audience", "issuer", "--keys-dir", join(home, "keys"), "--dry-run",
  ]);
  expect(code).toBe(null);
  expect(output).not.toContain("must be an absolute http(s) origin");
  expect(output).toContain("client_assertion");
  expect(requests[0]).toBe("GET /.well-known/oauth-authorization-server");
});
