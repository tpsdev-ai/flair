/**
 * doctor-roster-probed-instance-2483.test.ts — flair#2483, against TWO real
 * Harpers.
 *
 * `flair doctor` probes one instance over HTTP (`--port` / `FLAIR_URL` / the
 * config) and reads the Agent roster and home rows through the ops API.
 * Resolving the two independently let doctor probe instance A while it read the
 * roster from instance B, so it reported B's rows as A's. src/cli.ts's
 * `verifyDoctorRosterInstance` picks the ops endpoint with the pairing rule
 * `flair agent stamp-home` uses (flair#2474/#2491), then, before either read,
 * runs the pair check the local delete paths use (src/lib/local-instance-pair.ts):
 * the endpoint's configuration must record that ops port and the HTTP port
 * doctor actually probed, bound on loopback or on all interfaces, and the OS
 * listener table must show one process listening on both, with a recognized
 * Harper command line and the same pid and start time on two reads
 * (flair#2526). After that check passes, two different Instance ids on the two
 * endpoints also refuse. A refused pair check reports both checks NOT RUN
 * (counted as an issue) and reads no Agent row; a pair check that cannot start
 * for want of an admin credential reports them skipped and reads no Agent row.
 * The pair proof runs before any credentialed HTTP request; the Basic
 * identity read on the probed HTTP port follows only a proven pair; doctor
 * then holds its later diagnostic requests to that port until the pair is
 * proven, with one exception: with no usable admin credential to check the
 * pair, a listener that passes the listener-only check gets requests with no
 * Authorization header or an Ed25519 signature, never a Basic or Bearer
 * header. The "listener-only fallback" block tests that exception, and the
 * last block a configured client URL on the probed port.
 *
 * The first block runs with NO Instance row on either instance, as on a fresh
 * install: the default paired case must run, and every refusal there comes
 * from the pair check alone, except recorded-pair PID drift, which the pairing
 * rule refuses earlier. Its stale-configuration case also plants a live, wrong
 * PID file: B's configuration names A's HTTP port and B's `hdb.pid` names A's
 * live process, which is also the process id B's own `system_information`
 * then reports, so neither is evidence. The second block seeds one Instance
 * row on each instance: the paired case still runs, and the stale
 * configuration is refused by the pair check. The third calls the pair check
 * directly against both instances. The fourth runs doctor against a listener
 * that answers 200 but is not A, with A's ops port and FLAIR_ADMIN_PASS (the
 * real one, then a wrong one that the ops endpoint refuses), and asserts that
 * no Authorization header reaches it.
 *
 * Every doctor run executes dist/cli.js under Node (test/helpers/node-runtime.ts),
 * the runtime the published CLI runs on; a run that needs a preload module gets
 * it through `node --import`.
 *
 * Build prerequisite: dist/cli.js and dist/resources/*.js
 * (`bun run build && bun run build:cli`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startHarper, stopHarpers, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { nodeBin } from "../helpers/node-runtime";
import { proveLocalInstancePair } from "../../src/lib/local-instance-pair";

const CLI = join(process.cwd(), "dist", "cli.js");
const ADMIN_PASS = "test123"; // matches harper-lifecycle's seeded admin pass

let a: HarperInstance;
let b: HarperInstance;
let home: string;

const httpPort = (h: HarperInstance) => new URL(h.httpURL).port;
const opsPort = (h: HarperInstance) => new URL(h.opsURL).port;

/** Refuse to talk to anything but this test's own ephemeral instances. */
function assertOwnInstance(h: HarperInstance): void {
  const http = new URL(h.httpURL);
  const ops = new URL(h.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !h.process?.pid || !h.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${h.httpURL} / ${h.opsURL} is not an instance this test started`);
  }
}

/** A free loopback port that nothing is listening on (for the drift fixture). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** The pid currently LISTENing on `port`, via lsof (the tool doctor's discovery uses). */
function listeningPidOn(port: number): number | null {
  try {
    const out = execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf-8", timeout: 5000 });
    for (const line of out.split("\n")) {
      const n = Number(line.trim());
      if (Number.isInteger(n) && n > 0) return n;
    }
  } catch { /* no listener */ }
  return null;
}

/** Run `flair doctor` under Node with an isolated HOME; returns the process's code + streams. */
function runDoctor(opts: {
  args: string[];
  opsPort?: string;
  adminPass?: string;
  /** Extra environment; an `undefined` value removes the variable. */
  env?: Record<string, string | undefined>;
  /** A module the doctor process loads with `node --import`, before dist/cli.js runs. */
  preload?: string;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      FLAIR_URL: "",
      FLAIR_TOKEN: "",
      FLAIR_ADMIN_PASS: opts.adminPass ?? ADMIN_PASS,
      HDB_ADMIN_PASSWORD: undefined,
      NO_COLOR: "1",
      ...opts.env,
    };
    if (opts.opsPort === undefined) delete env.FLAIR_OPS_PORT;
    else env.FLAIR_OPS_PORT = opts.opsPort;
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
    const args = [...(opts.preload ? ["--import", pathToFileURL(opts.preload).href] : []), CLI, "doctor", ...opts.args];
    const child = spawn(nodeBin({ env }), args, { env: env as Record<string, string>, timeout: 60_000 });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal !== null) { reject(new Error(`flair doctor overran: ${signal}`)); return; }
      resolve({ code, stdout, stderr });
    });
  });
}

/** Run one operation against an instance's operations API. */
async function ops(h: HarperInstance, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(h.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${h.admin.username}:${h.admin.password}`) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`${String(body.operation)} returned ${res.status}: ${await res.text()}`);
  return res.json();
}

/** Seed rows straight through an instance's operations API. */
async function seed(h: HarperInstance, table: string, records: Record<string, unknown>[]): Promise<void> {
  await ops(h, { operation: "insert", database: "flair", table, records });
}

/** The admin `Authorization` header for an instance. */
const authOf = (h: HarperInstance) => "Basic " + btoa(`${h.admin.username}:${h.admin.password}`);

/**
 * Make B stale in the way flair#2526 names, run `fn`, then restore B: B's
 * configuration FILE records A's HTTP port (no restart, so B keeps serving its
 * own), and B's `hdb.pid` names A's live process. Returns A's pid.
 */
async function withStaleConfigAndWrongPidFile<T>(fn: (aPid: number) => Promise<T>): Promise<T> {
  const aRoot = String(((await ops(a, { operation: "get_configuration" })) as any).rootPath);
  const bRoot = String(((await ops(b, { operation: "get_configuration" })) as any).rootPath);
  const aPid = Number(readFileSync(join(aRoot, "hdb.pid"), "utf-8").trim());
  const bPidFile = readFileSync(join(bRoot, "hdb.pid"), "utf-8");
  expect(Number.isInteger(aPid) && aPid > 0, "A's hdb.pid names no process").toBe(true);
  await ops(b, { operation: "set_configuration", http_port: Number(httpPort(a)) });
  writeFileSync(join(bRoot, "hdb.pid"), `${aPid}`);
  try {
    // B's own operations API now reports A's live process: Harper reads that id
    // from its hdb.pid, so it is PID-file evidence, not the serving process.
    const info = (await ops(b, { operation: "system_information", attributes: ["harperdb_processes"] })) as any;
    expect(info?.harperdb_processes?.core?.[0]?.pid, "B's system_information did not follow the planted PID file").toBe(aPid);
    return await fn(aPid);
  } finally {
    writeFileSync(join(bRoot, "hdb.pid"), bPidFile);
    await ops(b, { operation: "set_configuration", http_port: Number(httpPort(b)) });
  }
}

const INST_A = "inst-a-2483";
const INST_B = "inst-b-2483";
const BAD_ID_ON_A = "a.roster.bad";
const BAD_ID_ON_B = "b.roster.bad";
const HOMELESS_ON_A = "a-homeless-row";
const HOMELESS_ON_B = "b-homeless-row";

/** `~/.flair/config.yaml` — the per-user file `writeConfig` writes and `readPortFromConfig` reads. */
function writeHomeConfig(body: string): void {
  mkdirSync(join(home, ".flair"), { recursive: true });
  writeFileSync(join(home, ".flair", "config.yaml"), body);
}

/** `~/.flair/data/hdb.pid` — the PID file doctor's port discovery reads. */
function writeHomePid(pid: number): void {
  mkdirSync(join(home, ".flair", "data"), { recursive: true });
  writeFileSync(join(home, ".flair", "data", "hdb.pid"), `${pid}\n`);
}

beforeAll(async () => {
  [a, b] = await Promise.all([startHarper(), startHarper()]);
  assertOwnInstance(a);
  assertOwnInstance(b);
  home = mkdtempSync(join(tmpdir(), "flair-2483-doctor-home-"));
  // A REAL per-user config pairing A's two ports — the file `flair` itself writes.
  writeHomeConfig(`port: ${httpPort(a)}\nopsPort: ${opsPort(a)}\n`);
  // NO Instance row yet: the first block runs as a fresh install does. The
  // second block seeds one each (seedInstanceRows).
  // Rows that only ever appear if doctor reads that instance: an id outside the
  // shared agent-ID rule (the roster check) and a home-less row (the homes check).
  await seed(a, "Agent", [
    { id: BAD_ID_ON_A, name: BAD_ID_ON_A, role: "agent", status: "active", publicKey: "seed-a-2483", originatorInstanceId: "inst-fixture-2483", createdAt: new Date().toISOString() },
    { id: HOMELESS_ON_A, name: HOMELESS_ON_A, role: "agent", status: "active", publicKey: "seed-a-homeless-2483", createdAt: new Date().toISOString() },
  ]);
  await seed(b, "Agent", [
    { id: BAD_ID_ON_B, name: BAD_ID_ON_B, role: "agent", status: "active", publicKey: "seed-b-2483", originatorInstanceId: "inst-fixture-2483", createdAt: new Date().toISOString() },
    { id: HOMELESS_ON_B, name: HOMELESS_ON_B, role: "agent", status: "active", publicKey: "seed-b-homeless-2483", createdAt: new Date().toISOString() },
  ]);
}, 300_000);

afterAll(async () => {
  // flair#2568: stop both instances concurrently so neither stop's deadline
  // waits on the other, and remove the temp home even when a stop fails.
  try {
    await stopHarpers([a, b]);
  } finally {
    if (home) rmSync(home, { recursive: true, force: true });
  }
}, HARPER_STOP_BUDGET_MS);

/** True when a section ran (it printed neither NOT RUN line). */
function bothChecksRan(stdout: string): boolean {
  return !stdout.includes("Agent IDs: NOT RUN") && !stdout.includes("Agent homes: NOT RUN");
}

let instanceRowsSeeded = false;
/** One Instance row on each instance, for the second block. */
async function seedInstanceRows(): Promise<void> {
  if (instanceRowsSeeded) return;
  await seed(a, "Instance", [{ id: INST_A, publicKey: "seed-pub-a-2483", role: "hub", status: "active", createdAt: new Date().toISOString() }]);
  await seed(b, "Instance", [{ id: INST_B, publicKey: "seed-pub-b-2483", role: "hub", status: "active", createdAt: new Date().toISOString() }]);
  instanceRowsSeeded = true;
}

describe("flair#2483 — no Instance row on either instance (a fresh install): no Instance id to compare", () => {
  test("the default paired config with no Instance row: both checks run and read the probed instance's rows", async () => {
    // The shape of the clean-VM gate's doctor step: `flair doctor --port P`, the
    // per-user config `flair init` writes, no FLAIR_OPS_PORT, no Instance row.
    writeHomeConfig(`port: ${httpPort(a)}\nopsPort: ${opsPort(a)}\n`);
    const r = await runDoctor({ args: ["--port", httpPort(a)] });
    expect(bothChecksRan(r.stdout), r.stdout).toBe(true);
    expect(r.stdout, "A's out-of-rule row was not reported").toContain(BAD_ID_ON_A);
    expect(r.stdout, "A's home-less row was not reported").toContain(HOMELESS_ON_A);
    expect(r.stdout, "B's roster row was reported while reading A").not.toContain(BAD_ID_ON_B);
    expect(r.stdout, "B's home-less row was reported while reading A").not.toContain(HOMELESS_ON_B);
  }, 90_000);

  test("--port A with FLAIR_OPS_PORT=B and no complete pair in config: both checks are NOT RUN", async () => {
    // Only the ops port is configured, so the pairing rule has no complete pair
    // to complete — it accepts the two ports the caller named. B's own
    // configuration names B's HTTP port, not the probed one, so the
    // configuration check refuses.
    writeHomeConfig(`opsPort: ${opsPort(b)}\n`);
    const r = await runDoctor({ args: ["--port", httpPort(a)], opsPort: opsPort(b) });
    expect(r.stdout, r.stdout).toContain("Agent IDs: NOT RUN");
    expect(r.stdout, r.stdout).toContain("Agent homes: NOT RUN");
    expect(r.stdout, r.stdout).toContain(`is configured with HTTP port ${httpPort(b)}, not the probed HTTP port ${httpPort(a)}`);
    expect(r.stdout, "another instance's roster row was reported").not.toContain(BAD_ID_ON_B);
    expect(r.stdout, "another instance's home-less row was reported").not.toContain(HOMELESS_ON_B);
  }, 90_000);

  test("two named ports matching neither side of the configured pair: both checks are NOT RUN", async () => {
    const otherHttp = await freePort();
    const otherOps = await freePort();
    writeHomeConfig(`port: ${otherHttp}\nopsPort: ${otherOps}\n`);
    const r = await runDoctor({ args: ["--port", httpPort(a)], opsPort: opsPort(b) });
    expect(r.stdout, r.stdout).toContain("Agent IDs: NOT RUN");
    expect(r.stdout, r.stdout).toContain("Agent homes: NOT RUN");
    expect(r.stdout).not.toContain(BAD_ID_ON_B);
    expect(r.stdout).not.toContain(HOMELESS_ON_B);
  }, 90_000);

  test("PID-discovery drift: the check uses the port actually probed, not the recorded one", async () => {
    // The recorded HTTP port is dead; the PID file names the process actually
    // serving A, so doctor probes A's HTTP port. Both ports are named and the
    // config records no complete pair, so the pairing rule accepts them and the
    // configuration check decides against A's port.
    const dead = await freePort();
    const pid = listeningPidOn(Number(httpPort(a)));
    expect(pid, "could not find the pid listening on A's HTTP port").not.toBeNull();
    writeHomePid(pid!);

    // FLAIR_OPS_PORT names B: B's configuration names B's HTTP port, not the
    // probed one (A's), so both checks are refused.
    writeHomeConfig(`opsPort: ${opsPort(b)}\n`);
    const refused = await runDoctor({ args: ["--port", String(dead)], opsPort: opsPort(b) });
    expect(refused.stdout, refused.stdout).toContain(`responding on port ${httpPort(a)}`);
    expect(refused.stdout, refused.stdout).toContain("Agent IDs: NOT RUN");
    expect(refused.stdout, refused.stdout).toContain("Agent homes: NOT RUN");
    expect(refused.stdout, refused.stdout).toContain(`not the probed HTTP port ${httpPort(a)}`);
    expect(refused.stdout).not.toContain(BAD_ID_ON_B);
    expect(refused.stdout).not.toContain(HOMELESS_ON_B);

    // FLAIR_OPS_PORT names A: A's configuration names the probed port, so both
    // checks run on A's rows (checked against the dead port, this would refuse).
    writeHomeConfig(`opsPort: ${opsPort(a)}\n`);
    const ran = await runDoctor({ args: ["--port", String(dead)], opsPort: opsPort(a) });
    expect(bothChecksRan(ran.stdout), ran.stdout).toBe(true);
    expect(ran.stdout, "A's out-of-rule row was not reported").toContain(BAD_ID_ON_A);
    expect(ran.stdout, "A's home-less row was not reported").toContain(HOMELESS_ON_A);
    expect(ran.stdout).not.toContain(BAD_ID_ON_B);
  }, 120_000);

  test("PID-discovery drift against a recorded pair: refused until --fix re-records it", async () => {
    // The config pairs a dead HTTP port with A's ops port. Doctor re-probes and
    // finds A's HTTP port, which conflicts with the recorded pair, so the
    // pairing rule refuses both checks.
    const dead = await freePort();
    writeHomeConfig(`port: ${dead}\nopsPort: ${opsPort(a)}\n`);
    const pid = listeningPidOn(Number(httpPort(a)));
    expect(pid, "could not find the pid listening on A's HTTP port").not.toBeNull();
    writeHomePid(pid!);

    const refused = await runDoctor({ args: ["--port", String(dead)] });
    expect(refused.stdout, refused.stdout).toContain("Agent IDs: NOT RUN");
    expect(refused.stdout, refused.stdout).toContain("Agent homes: NOT RUN");
    expect(refused.stdout).not.toContain(BAD_ID_ON_A);

    // --fix re-records the coordinates (preserving the ops port), so the pair
    // now names the probed port and both checks run on A's rows.
    const fixedRun = await runDoctor({ args: ["--port", String(dead), "--fix"] });
    expect(fixedRun.stdout, fixedRun.stdout).toContain("Updated config to port");
    expect(bothChecksRan(fixedRun.stdout), fixedRun.stdout).toBe(true);
    expect(fixedRun.stdout, "A's out-of-rule row was not reported").toContain(BAD_ID_ON_A);
    expect(fixedRun.stdout, "A's home-less row was not reported").toContain(HOMELESS_ON_A);
    expect(fixedRun.stdout).not.toContain(BAD_ID_ON_B);
    expect(fixedRun.stdout).not.toContain(HOMELESS_ON_B);
    rmSync(join(home, ".flair", "data", "hdb.pid"), { force: true });
  }, 120_000);

  test("a stale configuration naming the probed HTTP port, with a live wrong PID file, while another process serves it: both checks are NOT RUN", async () => {
    // B's config FILE records A's HTTP port and B's hdb.pid names A's live
    // process. The configured ports agree with the probe, but the OS lists
    // different processes on B's ops port and A's HTTP port. No Instance row
    // exists yet, so the pair check is what refuses.
    await withStaleConfigAndWrongPidFile(async () => {
      writeHomeConfig(`opsPort: ${opsPort(b)}\n`);
      const r = await runDoctor({ args: ["--port", httpPort(a)], opsPort: opsPort(b) });
      expect(r.stdout, r.stdout).toContain("Agent IDs: NOT RUN");
      expect(r.stdout, r.stdout).toContain("Agent homes: NOT RUN");
      expect(r.stdout, r.stdout).toContain("not the same running instance");
      expect(r.stdout, "A's out-of-rule row was read through the stale endpoint").not.toContain(BAD_ID_ON_A);
      expect(r.stdout, "another instance's roster row was reported").not.toContain(BAD_ID_ON_B);
      expect(r.stdout, "another instance's home-less row was reported").not.toContain(HOMELESS_ON_B);
    });
  }, 90_000);
});

describe("flair#2483 — one Instance row on each instance", () => {
  test("a probed HTTP port with its paired ops port: both checks run on the probed instance's rows", async () => {
    await seedInstanceRows();
    writeHomeConfig(`port: ${httpPort(a)}\nopsPort: ${opsPort(a)}\n`);
    const r = await runDoctor({ args: ["--port", httpPort(a)], opsPort: opsPort(a) });
    expect(bothChecksRan(r.stdout), r.stdout).toBe(true);
    expect(r.stdout, "A's out-of-rule row was not reported").toContain(BAD_ID_ON_A);
    expect(r.stdout, "A's home-less row was not reported").toContain(HOMELESS_ON_A);
    expect(r.stdout, "B's roster row was reported while reading A").not.toContain(BAD_ID_ON_B);
    expect(r.stdout, "B's home-less row was reported while reading A").not.toContain(HOMELESS_ON_B);
  }, 90_000);

  test("an ops endpoint whose configuration names the probed port while another instance serves it: both checks are NOT RUN", async () => {
    await seedInstanceRows();
    // B's config FILE now records A's HTTP port (no restart, so B keeps serving
    // its own). The OS lists different processes on B's ops port and A's HTTP
    // port, so the pair check refuses before any Instance-id comparison.
    await ops(b, { operation: "set_configuration", http_port: Number(httpPort(a)) });
    try {
      writeHomeConfig(`opsPort: ${opsPort(b)}\n`);
      const r = await runDoctor({ args: ["--port", httpPort(a)], opsPort: opsPort(b) });
      expect(r.stdout, r.stdout).toContain("Agent IDs: NOT RUN");
      expect(r.stdout, r.stdout).toContain("Agent homes: NOT RUN");
      expect(r.stdout, r.stdout).toContain("not the same running instance");
      expect(r.stdout, "another instance's roster row was reported").not.toContain(BAD_ID_ON_B);
      expect(r.stdout, "another instance's home-less row was reported").not.toContain(HOMELESS_ON_B);
    } finally {
      await ops(b, { operation: "set_configuration", http_port: Number(httpPort(b)) });
    }
  }, 90_000);
});

describe("flair#2526 — the pair check itself against two real Harpers", () => {
  test("a matched pair (A's ops port, A's HTTP port) is proven from the listener table", async () => {
    expect(await proveLocalInstancePair(Number(opsPort(a)), authOf(a))).toEqual({ kind: "proven", httpPort: Number(httpPort(a)), httpListener: { kind: "own", pid: a.process!.pid! } });
  }, 60_000);

  test("B's configuration names A's HTTP port while B's PID file names A's live process: refused, naming both listeners", async () => {
    await withStaleConfigAndWrongPidFile(async () => {
      const bListener = listeningPidOn(Number(opsPort(b)));
      const aListener = listeningPidOn(Number(httpPort(a)));
      const proof = await proveLocalInstancePair(Number(opsPort(b)), authOf(b));
      expect(proof.kind, JSON.stringify(proof)).toBe("unproven");
      if (proof.kind !== "unproven") return;
      expect(proof.detail).toContain("not the same running instance");
      if (bListener !== null && aListener !== null) {
        expect(proof.detail).toBe(
          `the process listening on ops port ${opsPort(b)} is ${bListener} and the process listening on HTTP port ${httpPort(a)} is ${aListener}, so they are not the same running instance`,
        );
      }
    });
  }, 60_000);
});

/**
 * A child process that answers HTTP 200 (`{}`) to every request on a loopback
 * port and records each request's URL and headers — a listener that is not the
 * instance, standing where doctor's probed HTTP port points.
 */
async function startHeaderCapture(opts: { harperShaped?: boolean } = {}): Promise<{ port: number; requests: () => Array<{ url: string; headers: Record<string, string> }>; stop: () => Promise<void> }> {
  const script = `
    const http = require("node:http");
    const srv = http.createServer((req, res) => {
      process.stdout.write(JSON.stringify({ url: req.url, headers: req.headers }) + "\\n");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    srv.listen(0, "127.0.0.1", () => process.stdout.write(JSON.stringify({ listening: srv.address().port }) + "\\n"));
  `;
  // A Harper-shaped listener runs the same server from a file at a Harper
  // entry path, so its command line matches isHarperProcessCommandLine and it
  // passes doctor's listener-only proof. It is not Harper.
  let entry: string | null = null;
  let dir: string | null = null;
  if (opts.harperShaped) {
    dir = mkdtempSync(join(tmpdir(), "flair-2526-harper-shaped-"));
    mkdirSync(join(dir, "node_modules", "harper", "dist", "bin"), { recursive: true });
    entry = join(dir, "node_modules", "harper", "dist", "bin", "harper.js");
    writeFileSync(entry, script);
  }
  const child = spawn(nodeBin(), entry ? [entry] : ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const lines: string[] = [];
  let buffered = "";
  const port = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`header-capture child exited ${code} before listening`)));
    child.stdout!.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        const parsed = JSON.parse(line);
        if (typeof parsed.listening === "number") resolve(parsed.listening);
        else lines.push(line);
      }
    });
  });
  child.removeAllListeners("exit");
  return {
    port,
    requests: () => lines.map((l) => JSON.parse(l)),
    stop: () => new Promise<void>((resolve) => {
      const done = () => {
        if (dir) rmSync(dir, { recursive: true, force: true });
        resolve();
      };
      if (child.exitCode !== null || child.signalCode !== null) return done();
      child.once("exit", done);
      child.kill("SIGTERM");
    }),
  };
}

describe("flair#2526 — doctor sends no credential to an unproven HTTP port", () => {
  test("doctor probing a 200-answering listener that is not A, with A's ops port and FLAIR_ADMIN_PASS: no Authorization header reaches it", async () => {
    const capture = await startHeaderCapture();
    try {
      writeHomeConfig(`opsPort: ${opsPort(a)}\n`);
      const r = await runDoctor({ args: ["--port", String(capture.port)], opsPort: opsPort(a) });
      const seen = capture.requests();
      expect(seen.length, "doctor never reached the listener, so the test proves nothing").toBeGreaterThan(0);
      const credentialed = seen.filter((q) => "authorization" in q.headers).map((q) => q.url);
      expect(credentialed, `credentialed requests reached the unproven port:\n${r.stdout}`).toEqual([]);
      // The credentialed sections say why they did not run.
      expect(r.stdout, r.stdout).toContain(`Embeddings: NOT RUN — the configured HTTP/ops pair does not match`);
      expect(r.stdout, r.stdout).toContain("Agent IDs: NOT RUN");
      expect(r.stdout, "A's rows were read through the unproven port").not.toContain(BAD_ID_ON_A);
    } finally {
      await capture.stop();
    }
  }, 90_000);

  test("with an unusable admin credential, the fallback proves the HTTP port's own listener: a listener that is not Harper still receives no Authorization header", async () => {
    // The ops endpoint refuses the wrong password (HTTP 401), so the pair is
    // never checked; doctor then proves the probed port's listener without a
    // credential. A 200-answering listener that is not Harper fails that proof.
    const capture = await startHeaderCapture();
    try {
      writeHomeConfig(`opsPort: ${opsPort(a)}\n`);
      const r = await runDoctor({ args: ["--port", String(capture.port)], opsPort: opsPort(a), adminPass: `${ADMIN_PASS}-wrong` });
      const seen = capture.requests();
      expect(seen.length, "doctor never reached the listener, so the test proves nothing").toBeGreaterThan(0);
      const credentialed = seen.filter((q) => "authorization" in q.headers).map((q) => q.url);
      expect(credentialed, `credentialed requests reached the unproven port:\n${r.stdout}`).toEqual([]);
      expect(r.stdout, r.stdout).toContain("the configuration request answered HTTP 401");
      expect(r.stdout, r.stdout).toContain("nor is the HTTP port's own listener proven");
    } finally {
      await capture.stop();
    }
  }, 90_000);
});

/**
 * A CommonJS module, loaded into the doctor process with `node --import`, that
 * records every fetch the process makes: its URL and only the Authorization
 * scheme. It replaces `globalThis.fetch` before dist/cli.js runs and passes each
 * call through unchanged.
 */
function fetchRecorder(): { preload: string; log: string; calls: () => Array<{ url: string; scheme: string | null }>; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "flair-2526-fetch-log-"));
  const log = join(dir, "fetches.jsonl");
  const preload = join(dir, "record-fetch.cjs");
  writeFileSync(log, "");
  writeFileSync(preload, `
    const fs = require("node:fs");
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      try {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        let auth = null;
        const h = init && init.headers;
        if (h) auth = typeof h.get === "function" ? h.get("authorization") : (h.Authorization ?? h.authorization ?? null);
        else if (input && typeof input === "object" && input.headers && typeof input.headers.get === "function") auth = input.headers.get("authorization");
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url, scheme: auth ? String(auth).split(" ")[0] : null }) + "\\n");
      } catch {}
      return original(input, init);
    };
  `);
  return {
    preload,
    log,
    calls: () => readFileSync(log, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("flair#2526 — the listener-only fallback sends no Basic and no Bearer credential", () => {
  for (const [name, env] of [
    ["HDB_ADMIN_PASSWORD", { HDB_ADMIN_PASSWORD: "hdb-admin-pass-not-a-secret" }],
    ["FLAIR_TOKEN", { FLAIR_TOKEN: "bearer-token-not-a-secret" }],
  ] as const) {
    test(`no admin credential, ${name} set, a Harper-shaped listener on the probed port: no Authorization header reaches it`, async () => {
      // No FLAIR_ADMIN_PASS and no ~/.flair/admin-pass: the pair cannot be
      // checked, the listener passes the listener-only proof (its command line
      // has Harper's shape), and doctor runs its HTTP reads signed-only.
      const capture = await startHeaderCapture({ harperShaped: true });
      try {
        writeHomeConfig(`port: ${capture.port}\n`);
        const r = await runDoctor({ args: ["--port", String(capture.port)], adminPass: "", env: { ...env, FLAIR_ADMIN_PASS: undefined } });
        const seen = capture.requests();
        expect(seen.length, "doctor never reached the listener, so the test proves nothing").toBeGreaterThan(0);
        // No admin credential, and the listener-only proof passed, so the
        // redirect read ran rather than being held.
        expect(r.stdout, r.stdout).toContain("Skipped: no admin credentials to read the stored Agent roster");
        expect(r.stdout, r.stdout).not.toContain("MCP OAuth redirect: NOT RUN");
        const credentialed = seen.filter((q) => "authorization" in q.headers).map((q) => `${q.url} ${q.headers.authorization.split(" ")[0]}`);
        expect(credentialed, `credentialed requests reached the unpaired listener:\n${r.stdout}`).toEqual([]);
      } finally {
        await capture.stop();
      }
    }, 90_000);
  }

  test("A's ops endpoint refuses a password that B accepts; doctor probing B's HTTP port with A's ops port sends nothing credentialed to B", async () => {
    // A's admin password is changed for this test, so the shared test password
    // is refused by A's ops endpoint (HTTP 401) and still accepted by B.
    const changed = `${ADMIN_PASS}-a-only`;
    await ops(a, { operation: "alter_user", username: a.admin.username, password: changed, active: true });
    const original = a.admin.password;
    a.admin.password = changed;
    const recorder = fetchRecorder();
    try {
      writeHomeConfig(`opsPort: ${opsPort(a)}\n`);
      const r = await runDoctor({ args: ["--port", httpPort(b)], opsPort: opsPort(a), preload: recorder.preload });
      expect(r.stdout, r.stdout).toContain("the configuration request answered HTTP 401");
      const calls = recorder.calls();
      expect(calls.length, `the --import recorder logged no fetch, so it did not run in the doctor process:\n${r.stdout}\n${r.stderr}`).toBeGreaterThan(0);
      for (const call of calls) {
        expect(typeof call.url, JSON.stringify(call)).toBe("string");
        expect(call.scheme === null || typeof call.scheme === "string", JSON.stringify(call)).toBe(true);
      }
      const toB = calls.filter((c) => new URL(c.url).port === httpPort(b));
      expect(toB.length, "doctor never reached B, so the test proves nothing").toBeGreaterThan(0);
      const shared = toB.filter((c) => c.scheme === "Basic" || c.scheme === "Bearer").map((c) => `${new URL(c.url).pathname} ${c.scheme}`);
      expect(shared, `a Basic or Bearer credential reached B's HTTP port:\n${r.stdout}`).toEqual([]);
      expect(r.stdout, "B's rows were read through an unpaired ops endpoint").not.toContain(BAD_ID_ON_B);
    } finally {
      await ops(a, { operation: "alter_user", username: a.admin.username, password: original, active: true });
      a.admin.password = original;
      recorder.cleanup();
    }
  }, 90_000);
});

describe("flair#2526 — a configured client URL on the probed port is held whatever its host", () => {
  test("a refused pair, and ~/.claude.json naming the probed port with the wildcard host 0.0.0.0: the client registration read is NOT RUN and no Authorization header reaches the listener", async () => {
    // A REAL client config file and a REAL agent key in the test HOME. The
    // listener on the probed port is not Harper and the pair check refuses
    // (A's configuration names A's HTTP port), so every credentialed request
    // to that port is held, including the signed registration read a client
    // block makes, whatever host its FLAIR_URL names.
    const capture = await startHeaderCapture();
    const agentId = "client-2526";
    const keyFile = join(home, ".flair", "keys", `${agentId}.key`);
    const claudeJson = join(home, ".claude.json");
    mkdirSync(join(home, ".flair", "keys"), { recursive: true });
    writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
    writeFileSync(claudeJson, JSON.stringify({
      mcpServers: {
        flair: {
          command: "npx",
          args: ["-y", "@tpsdev-ai/flair-mcp"],
          env: { FLAIR_URL: `http://0.0.0.0:${capture.port}`, FLAIR_AGENT_ID: agentId },
        },
      },
    }, null, 2));
    try {
      writeHomeConfig(`opsPort: ${opsPort(a)}\n`);
      const r = await runDoctor({ args: ["--port", String(capture.port)], opsPort: opsPort(a) });
      expect(r.stdout, "doctor did not read the client config file").toContain("MCP server configured");
      const credentialed = capture.requests()
        .filter((q) => "authorization" in q.headers)
        .map((q) => `${q.url} ${q.headers.authorization.split(" ")[0]}`);
      expect(credentialed, `credentialed requests reached the unproven port:\n${r.stdout}`).toEqual([]);
      expect(r.stdout, r.stdout).toContain(`agent '${agentId}' registration: NOT RUN`);
    } finally {
      rmSync(claudeJson, { force: true });
      rmSync(keyFile, { force: true });
      await capture.stop();
    }
  }, 90_000);
});
