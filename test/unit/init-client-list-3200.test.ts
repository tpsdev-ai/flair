// flair#3200 — `flair init --client` takes one client or a comma-separated list.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLIENT_IDS, type ClientId, parseClientList } from "../../src/install/clients.js";

const VALID = "Valid: claude-code, codex, gemini, cursor, antigravity, pi, all, none";

/**
 * The child's env: an isolated HOME (also USERPROFILE), pi's agent dir inside it, and no inherited FLAIR_*
 * setting (credentials, targets, ports, key paths).
 */
function childEnv(home: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FLAIR_")));
  return { ...env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
}

describe("flair#3200: parseClientList", () => {
  test("one client is a list of one", () => {
    expect(parseClientList("codex")).toEqual({ clients: ["codex"] });
  });

  test("a comma-separated list keeps its order, trims each entry and keeps a repeated id once", () => {
    expect(parseClientList("claude-code, codex,pi,codex")).toEqual({ clients: ["claude-code", "codex", "pi"] });
    expect(parseClientList("pi,codex,pi,claude-code")).toEqual({ clients: ["pi", "codex", "claude-code"] });
  });

  test("every client id init documents is accepted", () => {
    const documented: ClientId[] = ["claude-code", "codex", "gemini", "cursor", "antigravity", "pi"];
    expect([...CLIENT_IDS]).toEqual(documented);
    expect(parseClientList(documented.join(","))).toEqual({ clients: documented });
  });

  test("an unknown entry is refused by name", () => {
    expect(parseClientList("claude-code,vscode")).toEqual({ error: `Unknown client: vscode. ${VALID}` });
  });

  test("an empty entry is refused", () => {
    expect(parseClientList("claude-code,")).toEqual({ error: `Unknown client: (empty entry). ${VALID}` });
  });

  test("all or none inside a list is refused", () => {
    for (const special of ["all", "none"]) {
      expect(parseClientList(`codex,${special}`)).toEqual({
        error: `Client "${special}" cannot be combined with other clients: pass flair init --client ${special} on its own.`,
      });
    }
  });
});

describe("flair#3200: flair init reads --client through parseClientList", () => {
  const isoHome = mkdtempSync(join(tmpdir(), "flair-3200-home-"));
  afterAll(() => rmSync(isoHome, { recursive: true, force: true }));

  test("a list with one unknown entry is refused, naming that entry", () => {
    const res = spawnSync(
      process.execPath,
      ["src/cli.ts", "init", "--client", "claude-code,vscode", "--skip-start", "--skip-soul"],
      { cwd: ".", env: childEnv(isoHome), encoding: "utf8", timeout: 60_000 },
    );
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}\n[child status=${res.status} signal=${res.signal} error=${res.error?.message ?? "none"}]`;
    expect(out).toContain(`Unknown client: vscode. ${VALID}`);
    expect(out).not.toContain("Unknown client: claude-code,vscode");
    expect(res.status).toBe(1);
  }, 90_000);

  test("an explicit empty --client is refused, not read as omitted", () => {
    const res = spawnSync(
      process.execPath,
      ["src/cli.ts", "init", "--client", "", "--skip-start", "--skip-soul"],
      { cwd: ".", env: childEnv(isoHome), encoding: "utf8", timeout: 60_000 },
    );
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}\n[child status=${res.status} signal=${res.signal} error=${res.error?.message ?? "none"}]`;
    expect(out).toContain(`Unknown client: (empty entry). ${VALID}`);
    expect(res.status).toBe(1);
  }, 90_000);
});

describe("flair#3200: flair init attempts wiring for every client in a list (this fixture wires all six)", () => {
  // Two stand-in servers for init's operations and HTTP ports, the same shape
  // as test/unit/init-pin-guard.test.ts: each answers 200 with an ok body.
  const home = mkdtempSync(join(tmpdir(), "flair-3200-wire-"));
  const servers: Server[] = [];
  let opsPort = 0;
  let httpPort = 0;

  beforeAll(async () => {
    for (const which of ["ops", "http"] as const) {
      const srv = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "ok", id: "listbot" }));
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      const port = (srv.address() as { port: number }).port;
      if (which === "ops") opsPort = port;
      else httpPort = port;
      servers.push(srv);
    }
  });

  afterAll(() => {
    for (const s of servers) s.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("--client with all six documented ids wires each of them", async () => {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          "src/cli.ts", "init",
          "--agent", "listbot",
          "--skip-start", "--skip-soul", "--skip-smoke", "--skip-hook", "--skip-claude-md",
          "--client", "claude-code,codex,gemini,cursor,antigravity,pi",
          "--port", String(httpPort), "--ops-port", String(opsPort),
          "--admin-pass", "test-admin-client-list",
        ],
        { cwd: ".", env: childEnv(home), timeout: 60_000 },
      );
      let out = "";
      child.stdout?.on("data", (d) => (out += d.toString()));
      child.stderr?.on("data", (d) => (out += d.toString()));
      child.on("close", (code, signal) => resolve({ code, signal, out }));
    });
    // The child's status rides along so a deadline kill reads as that.
    const report = `${result.out}\n[child status=${result.code} signal=${result.signal}]`;
    expect(report).toContain("✓ Claude Code wired in ~/.claude.json");
    expect(report).toContain("✓ Codex: wired ~/.codex/config.toml");
    expect(report).toContain("✓ Gemini: wired ~/.gemini/settings.json");
    expect(report).toContain("✓ Cursor: wired ~/.cursor/mcp.json");
    expect(report).toContain("✓ Antigravity: wired ~/.gemini/config/mcp_config.json");
    expect(report).toContain("✓ pi: wired ");
    expect(report).toContain("✓ Wired: Claude Code, Codex, Gemini, Cursor, Antigravity, pi");
    for (const file of [".claude.json", ".codex/config.toml", ".gemini/settings.json", ".cursor/mcp.json", ".gemini/config/mcp_config.json", ".pi/agent/settings.json"]) {
      expect(existsSync(join(home, file))).toBe(true);
    }
    expect(result.code).toBe(0);
  }, 90_000);
});
