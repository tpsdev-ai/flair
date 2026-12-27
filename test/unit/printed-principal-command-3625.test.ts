/**
 * The `flair principal disable` and `recheck` commands that `flair agent remove`
 * prints, run by /bin/sh with the built CLI (flair#3625). A stub instance
 * records what arrives; the environment names another instance, administrator
 * and password.
 */
import { afterEach, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILD_TIMEOUT_MS, ensureCliBuild } from "../helpers/build-cli-once.ts";
import { startHarperShapedInstance } from "../helpers/harper-shaped-instance.ts";
import { nodeBin } from "../helpers/node-runtime.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const CLI = join(import.meta.dirname, "..", "..", "dist", "cli.js");
const PASS = "stub-pass-3625";

interface Arrived { path: string; body: any; credential: string | null }

const stops: Array<() => unknown> = [];
let node = "";
beforeAll(() => {
  ensureCliBuild();
  node = nodeBin();
}, 2 * BUILD_TIMEOUT_MS + 10_000);
afterEach(async () => {
  while (stops.length > 0) await stops.pop()!();
});

/** The paired stub confirms removal preparation, status and recheck, and returns `503 write_outcome_unknown` for removal. */
async function stubInstance(home: string): Promise<{ opsPort: number; arrived: Arrived[] }> {
  const arrived: Arrived[] = [];
  const answers: Record<string, (body: any) => Response> = {
    prepare: ({ id }) => Response.json({ op: "prepare", for: "remove", id, protocol: 1, mode: null, version: "1" }),
    remove: () => Response.json({ error: "write_outcome_unknown" }, { status: 503 }),
    status: ({ id, status }) => Response.json({
      op: "status", update_hashes: [id], skipped_hashes: [], stored: { id, status, updatedAt: "2026-12-20T12:00:00.000Z" },
    }),
    recheck: ({ id }) => Response.json({ op: "recheck", fence_cleared: true, stored: { id, status: "active" } }),
    get_configuration: () => Response.json({
      http: { port: `127.0.0.1:${instance.httpPort}` }, operationsApi: { network: { port: instance.opsPort } },
    }),
  };
  const stub = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const text = await req.text();
      const body = text === "" ? null : JSON.parse(text);
      const basic = /^Basic (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
      arrived.push({ path, body, credential: basic === undefined ? null : Buffer.from(basic, "base64").toString() });
      if (path === "/FederationPeers") return Response.json({ peers: [{ id: "flair_b", status: "paired" }] });
      return answers[body?.op ?? body?.operation]?.(body) ?? Response.json([]);
    },
  });
  stops.push(() => stub.stop(true));
  const instance = await startHarperShapedInstance(join(home, "instance"), {}, stub.url.origin, stub.url.origin);
  stops.push(instance.stop);
  return { opsPort: instance.opsPort, arrived };
}

/** Run a shell line whose `flair` is the built CLI. */
function runLine(home: string, line: string): Promise<{ code: number | null; out: string }> {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "flair"), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_CLI" "$@"\n', { mode: 0o755 });
  const script = join(home, "printed.sh");
  writeFileSync(script, `${line}\n`);
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", [script], {
      cwd: home,
      env: {
        PATH: `${bin}:${process.env.PATH}`, HOME: home, TEST_NODE: node, TEST_CLI: CLI,
        FLAIR_URL: "http://127.0.0.1:9", FLAIR_OPS_PORT: "9", FLAIR_ADMIN_USER: "other-admin", FLAIR_ADMIN_PASS: "other-pass",
      },
      timeout: 20_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
  });
}

for (const [name, user, id, filledIn] of [
  ["an administrator's name that the shell would change", "o'brien $HOME", "alice", true],
  ["an administrator's name that is an option of flair", "-v", "alice", true],
  ["an id that begins with a dash", "ops", "-alice", true],
  ["the placeholder left as it is", "ops", "alice", false],
] as const) {
  test(`the printed disable and recheck in a shell: ${name}`, async () => {
    const home = tempDir("flair-3625-printed-");
    const { opsPort, arrived } = await stubInstance(home);
    const passFile = join(home, "admin pass");
    writeFileSync(passFile, `${PASS}\n`, { mode: 0o600 });
    const removal = await runLine(home, `flair agent remove --force --ops-port ${opsPort} --admin-user='${user.replace("'", `'\\''`)}' --admin-pass-file '${passFile}' -- ${id}`);
    expect(removal.code, removal.out).toBe(1);

    for (const [printed, body] of [
      [/, use `(flair principal disable .+)` instead\./, { op: "status", id, status: "deactivated" }],
      [/: (flair principal recheck .+)\. If no row is stored/, { op: "recheck", id }],
    ] as const) {
      const command = printed.exec(removal.out)?.[1];
      expect(command, removal.out).toBeDefined();
      arrived.length = 0;
      const run = await runLine(home, filledIn ? command!.replace("<path>", () => passFile) : command!);
      if (filledIn) {
        expect(run.code, run.out).toBe(0);
        const credential = `${user}:${PASS}`;
        expect(arrived).toEqual([
          { path: "/", body: { operation: "get_configuration" }, credential },
          { path: "/AgentAdminMutation", body, credential },
        ]);
      } else {
        expect(run.code, run.out).toBe(1);
        expect(run.out).toContain("Error: --admin-pass-file path does not exist: <path>\n");
        expect(arrived.filter(({ credential }) => credential !== null)).toEqual([]);
      }
    }
  }, 90_000);
}
