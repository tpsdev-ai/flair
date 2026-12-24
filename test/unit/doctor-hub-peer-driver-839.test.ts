/**
 * When `flair doctor` can read the peers, a hub's own spokes and its identity key do
 * not make it ask for the federation sync driver (flair#839): sync picks a peer whose
 * role is `hub`. When it cannot read them, the identity key counts. The real command
 * (`src/cli.ts doctor`) in a scratch HOME, against a stand-in that answers
 * `GET /FederationPeers`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI = resolve(import.meta.dirname, "..", "..", "src", "cli.ts");
const NOT_INSTALLED = "Federation sync driver: not installed — nothing will run federation sync";
const NOTHING_TO_RUN = "Federation sync: not configured";

const fronts = harperShapedFronts();
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  await fronts.stopAll();
  for (const server of servers.splice(0)) await server.stop(true);
});

/** The "Scheduled drivers" section of `flair doctor` on an instance that answers `peers`. */
async function driversSection(peers: () => Response): Promise<string> {
  let asked = 0;
  let ports = { http: 0, ops: 0 };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      // Doctor sends no credential until the operations API names this very pair of ports.
      if (req.method === "POST" && (await req.json()).operation === "get_configuration") {
        return Response.json({ http: { port: ports.http }, operationsApi: { network: { port: ports.ops } } });
      }
      if (pathname === "/FederationPeers") { asked++; return peers(); }
      return pathname === "/Health" ? Response.json({ ok: true }) : new Response("{}", { status: 404 });
    },
  });
  servers.push(server);
  const upstream = `http://127.0.0.1:${server.port}`;
  const front = await fronts.pair(upstream, upstream);
  ports = { http: Number(new URL(front.url).port), ops: Number(new URL(front.opsUrl).port) };

  const home = tempDir("flair-839-doctor-home-");
  mkdirSync(join(home, ".flair", "keys"), { recursive: true });
  writeFileSync(join(home, ".flair", "admin-pass"), "stand-in-pass\n", { mode: 0o600 });
  writeFileSync(join(home, ".flair", "config.yaml"), `port: ${ports.http}\nopsPort: ${ports.ops}\n`);
  // The key every instance with a federation identity has.
  writeFileSync(join(home, ".flair", "keys", "flair_0a1b2c3d.key"), Buffer.alloc(32, 7), { mode: 0o600 });
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const [name, exit] of [["launchctl", 113], ["systemctl", 3]] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexit ${exit}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(FLAIR_|HDB_|HARPER_)/.test(name)) env[name] = value;
  }
  Object.assign(env, { HOME: home, USERPROFILE: home, PATH: `${bin}:${process.env.PATH ?? ""}`, NO_COLOR: "1" });

  const child = Bun.spawn([process.execPath, CLI, "doctor", "--port", String(ports.http)], {
    cwd: home, env, stdout: "pipe", stderr: "pipe", timeout: 40_000, killSignal: "SIGKILL",
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  const at = stdout.indexOf("Scheduled drivers");
  expect(at, `${stdout.slice(-1500)}\n${stderr.slice(-1500)}`).toBeGreaterThan(-1);
  expect(asked, stdout).toBeGreaterThan(0);
  return stdout.slice(at);
}

const listed = (...peers: unknown[]) => () => Response.json({ peers });

describe("flair doctor — when the peers can be read, the sync driver is asked for where a hub peer exists (flair#839)", () => {
  for (const [name, peers] of [
    ["a hub that has not been paired with yet", listed()],
    ["a hub with a paired spoke", listed({ id: "flair_spoke", role: "spoke", status: "paired" })],
    ["a hub peer that was revoked", listed({ id: "flair_hub", role: "hub", status: "revoked" })],
    ["a peer without a role", listed({ id: "flair_other", status: "paired" })],
  ] as const) {
    test(`not asked for: ${name}`, async () => {
      const section = await driversSection(peers);
      expect(section).toContain(NOTHING_TO_RUN);
      expect(section).toContain("No hub peer configured.");
      expect(section).not.toContain(NOT_INSTALLED);
    }, 60_000);
  }

  for (const [name, peers] of [
    ["a spoke paired with a hub", listed({ id: "flair_hub", role: "hub", status: "paired" })],
    ["a hub that is itself a spoke of another hub", listed({ id: "flair_spoke", role: "spoke", status: "paired" }, { id: "flair_hub", role: "hub", status: "connected" })],
    ["peers that cannot be read, with an identity key present", () => Response.json({ error: "peers_unreadable" }, { status: 503 })],
    ["an answer without a list of peers, with an identity key present", () => Response.json({ ok: true })],
  ] as const) {
    test(`asked for: ${name}`, async () => {
      const section = await driversSection(peers);
      expect(section).toContain(NOT_INSTALLED);
      expect(section).toContain("flair federation sync enable");
      expect(section).not.toContain(NOTHING_TO_RUN);
    }, 60_000);
  }
});
