/**
 * admin-pass-file-wired-2889.test.ts — flair#2889
 *
 * Behavioural proof that the admin-password pair is applied by the option
 * helper before the action runs. Each command below drives the built CLI
 * against a counting stub: a 0644 file exits 1 with the permission text and no
 * request; a 0600 file sends the file's password as Basic auth. `principal
 * disable` and `principal enable` are the pair the review demonstrated could
 * drop the call unnoticed; `idp list` and `federation instance list` had no
 * wire test.
 *
 * flair#3232: `federation instance list` sends its operations API reads
 * through the credential guard, so its stub sits behind a Harper-shaped front
 * (HTTP port and ops port held by one Harper-shaped process) that the guard
 * proves; the front relays every request to the stub unchanged.
 */

import { describe, expect, test, afterAll, afterEach } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnCli } from "../helpers/build-cli-once.js";
import { harperShapedFronts } from "../helpers/harper-shaped-instance.ts";

const PASS = "fixture-admin-pass-2889";
const ADMIN_USER = "admin";
const CASES = [
  { name: "principal disable", args: ["principal", "disable", "principal-a"], front: true },
  { name: "principal enable", args: ["principal", "enable", "principal-a"], front: true },
  { name: "idp list", args: ["idp", "list"] },
  { name: "federation instance list", args: ["federation", "instance", "list"], front: true, portFlag: true },
] as const;

const fronts = harperShapedFronts();
afterEach(async () => {
  await fronts.stopAll();
});

/** The endpoint flags for `stub`: its port as --ops-port, or a Harper-shaped front's ports relaying to it. */
async function endpointArgs(stub: Stub, front: boolean, portFlag = false): Promise<string[]> {
  if (!front) return ["--ops-port", String(stub.port)];
  const stubUrl = `http://127.0.0.1:${stub.port}`;
  const { url, opsUrl } = await fronts.pair(stubUrl, stubUrl);
  stub.config.http = Number(new URL(url).port);
  stub.config.ops = Number(new URL(opsUrl).port);
  return portFlag
    ? ["--port", new URL(url).port, "--ops-port", new URL(opsUrl).port]
    : ["--ops-port", new URL(opsUrl).port];
}

const homes: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

afterAll(() => {
  for (const server of servers) server.stop(true);
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

interface Stub {
  port: number;
  requests: { auth: string; body: any }[];
  /** The ports the configuration answer reports (the Harper-shaped front's). */
  config: { http: number; ops: number };
}

function startStub(): Stub {
  let principalStatus = "active";
  const requests: { auth: string; body: any }[] = [];
  const config = { http: 0, ops: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json().catch(() => ({}));
      requests.push({ auth: req.headers.get("authorization") ?? "", body });
      if (new URL(req.url).pathname === "/AgentAdminMutation") {
        principalStatus = body.status ?? principalStatus;
        return Response.json({
          op: body.op,
          update_hashes: [body.id],
          skipped_hashes: [],
          stored: { id: body.id, status: principalStatus, updatedAt: new Date().toISOString() },
        });
      }
      if (body.operation === "get_configuration") {
        return Response.json({
          http: { port: `127.0.0.1:${config.http}` },
          operationsApi: { network: { port: config.ops } },
        });
      }
      if (body.operation === "update") {
        principalStatus = body.records?.[0]?.status ?? principalStatus;
        return Response.json({ update_hashes: [body.records[0].id] });
      }
      if (body.operation === "search_by_value" && body.table === "Agent") {
        return Response.json([{ id: body.search_value, status: principalStatus }]);
      }
      return Response.json([]);
    },
  });
  servers.push(server);
  return { port: Number(server.port), requests, config };
}

function run(args: string[], passFile: string, endpoint: string[]) {
  const home = mkdtempSync(join(tmpdir(), "flair-2889-wired-"));
  homes.push(home);
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(key) && key !== "ROOTPATH"),
  );
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawnCli([...args, ...endpoint, "--admin-pass-file", passFile], {
      env: { ...env, HOME: home, USERPROFILE: home },
      timeout: 20_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal !== null) reject(new Error(`CLI overran 20000 ms (${args.join(" ")})`));
      else resolve({ code, stdout, stderr });
    });
  });
}

function passFile(mode: number): string {
  const home = mkdtempSync(join(tmpdir(), "flair-2889-pass-"));
  homes.push(home);
  const path = join(home, "admin-pass");
  writeFileSync(path, `${PASS}\n`, "utf-8");
  chmodSync(path, mode);
  return path;
}

describe("flair#2889 — the pair is applied before the action for the sampled wired commands", () => {
  for (const testCase of CASES) {
    test(`${testCase.name}: a 0644 file exits 1 with the permission text and sends nothing`, async () => {
      const stub = startStub();
      const result = await run([...testCase.args], passFile(0o644), await endpointArgs(stub, "front" in testCase, "portFlag" in testCase));
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("permissions 644 are too open");
      expect(result.stderr).toContain("chmod 600");
      expect(result.stdout).toBe("");
      expect(stub.requests).toEqual([]);
    }, 60_000);

    test(`${testCase.name}: a 0600 file sends its password as Basic auth`, async () => {
      const stub = startStub();
      const result = await run([...testCase.args], passFile(0o600), await endpointArgs(stub, "front" in testCase, "portFlag" in testCase));
      if (result.code !== 0) throw new Error(`${testCase.name} failed:\n${result.stdout}\n${result.stderr}`);
      expect(result.code).toBe(0);
      expect(stub.requests.length).toBeGreaterThan(0);
      const expected = `Basic ${Buffer.from(`${ADMIN_USER}:${PASS}`).toString("base64")}`;
      for (const request of stub.requests) expect(request.auth).toBe(expected);
      expect(result.stdout).not.toContain(PASS);
      expect(result.stderr).not.toContain(PASS);
    }, 60_000);
  }
});
