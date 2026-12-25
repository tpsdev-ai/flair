import { beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureCliBuild } from "../helpers/build-cli-once.ts";
import { EXISTING_SIDECAR, HTTP_PORT, OPS_PORT, runPlain } from "../helpers/init-plain-attribution-fixture.ts";

beforeAll(() => ensureCliBuild(), 120_000);

for (const port of [HTTP_PORT, OPS_PORT]) {
  test(`a live child with a real decoy on port ${port} refuses credentials to the decoy`, () => {
    const { result, home, events, actions } = runPlain("real-decoy", port);
    expect(result.error).toBeUndefined();
    expect(actions).toEqual(["install", "run"]);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    if (port === HTTP_PORT) {
      expect(result.stderr).toContain(`port ${port}`);
      expect(result.stderr).toContain("attribution to this data directory was not confirmed");
    } else {
      expect(result.stderr).toContain("the using-flair skill seed was refused");
      expect(result.stderr).toContain("unproven_local_instance");
      expect(result.stderr).toContain("are held by different processes");
    }
    expect(events.some(e => e.url?.endsWith("/AgentAdminMutation"))).toBe(false);
    expect(existsSync(join(home, ".flair", "keys", "canary.key"))).toBe(false);
    expect(events.some(e => e.kind === "child-alive")).toBe(true);
    // Neither the decoy nor the other port receives an authenticated request.
    expect(events.filter(e => e.kind === "auth")).toEqual([]);
  }, 30_000);
}

test("a matching listener pair reaches bootstrap preparation", () => {
  const { result, events, home } = runPlain("creation-pair");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("bootstrap_roster_not_empty");
  expect(mutations(events)).toEqual([["auth", { op: "prepare", id: "canary", for: "bootstrap" }]]);
  expect(existsSync(join(home, ".flair", "keys"))).toBe(false);
  expect(result.stdout).not.toContain("Generating Ed25519 keypair");
}, 30_000);

function expectStopped({ result, home, events }: ReturnType<typeof runPlain>) {
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(readFileSync(join(home, ".flair", "keys", "canary.key"))).toEqual(Buffer.alloc(32, 9));
  expect(events.some(e => e.method === "GET" && e.url?.endsWith("/Agent/canary"))).toBe(false);
  expect(result.stdout).not.toContain("Verifying Ed25519 auth");
  expect(result.stdout).not.toContain("Flair initialized successfully");
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
}

function agentLookups(events: ReturnType<typeof runPlain>["events"]) {
  return events.filter(e => e.lookupIds).map(e => [e.kind, e.url, e.lookupIds]);
}

function mutations(events: ReturnType<typeof runPlain>["events"]) {
  return events.filter(e => e.url?.endsWith("/AgentAdminMutation")).map(e => [e.kind, e.mutation]);
}

function expectVerifiedRequest(events: ReturnType<typeof runPlain>["events"]) {
  expect(events.filter(e => e.verification).map(e => [e.url, e.verification])).toEqual([
    [`http://127.0.0.1:${HTTP_PORT}/Agent/canary`, { signedBy: "canary", wired: false }],
  ]);
}

test("a matching re-run sends no Agent prepare or insert command", () => {
  const { result, events, home } = runPlain("reuse-agent");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("Reusing existing key");
  expect(result.stderr).not.toContain("bootstrap_roster_not_empty");
  expect(agentLookups(events)).toEqual([["auth", `http://127.0.0.1:${OPS_PORT}/`, ["canary"]]]);
  expect(mutations(events)).toEqual([]);
  expectVerifiedRequest(events);
  expect(result.stdout).toContain("Ed25519 auth verified");
  expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers.flair.env.FLAIR_AGENT_ID).toBe("canary");
}, 30_000);

test("a matching re-run stops before client wiring on verification HTTP 403", () => {
  const { result, events, home } = runPlain("reuse-verify-403");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(agentLookups(events)).toEqual([["auth", `http://127.0.0.1:${OPS_PORT}/`, ["canary"]]]);
  expect(mutations(events)).toEqual([]);
  expectVerifiedRequest(events);
  expect(result.stderr).toContain("Ed25519 auth verification failed: 403");
  expect(result.stdout).not.toContain("Flair initialized successfully");
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
}, 30_000);

for (const scenario of ["reuse-other-key", "reuse-other-id", "reuse-503"] as const) {
  test(`a re-run attempts bootstrap and stops on a populated roster (${scenario})`, () => {
    const run = runPlain(scenario);
    expectStopped(run);
    expect(agentLookups(run.events)).toEqual([["auth", `http://127.0.0.1:${OPS_PORT}/`, ["canary"]]]);
    expect(mutations(run.events)).toEqual([["auth", { op: "prepare", id: "canary", for: "bootstrap" }]]);
    expect(run.result.stderr).toContain("bootstrap_roster_not_empty");
  }, 30_000);
}

test("a re-run with different listener PIDs stops before the requested agent's `search_by_id` reuse lookup and registration", () => {
  const run = runPlain("reuse-split");
  expectStopped(run);
  expect(run.result.stderr).toContain("unproven_local_instance");
  expect(run.result.stderr).toContain("are held by different processes");
  expect(agentLookups(run.events)).toEqual([]);
  expect(mutations(run.events)).toEqual([]);
}, 30_000);

test.skipIf(process.platform === "win32")("a matching re-run tightens the keys directory", () => {
  const { result, home } = runPlain("reuse-loose-dir");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(statSync(join(home, ".flair", "keys")).mode & 0o777).toBe(0o700);
}, 30_000);

for (const [scenario, reason] of [
  ["reuse-dir-link", "keys is a symlink"],
  ["reuse-key-link", "canary.key is a symlink"],
  ["reuse-unsafe-prefix", "has ancestor"],
  ["reuse-parent-sync-error", "could not sync parent directory"],
  ["reuse-sync-error", "could not sync keys directory"],
] as const) {
  test.skipIf(process.platform === "win32")(`a re-run stops before the requested agent's \`search_by_id\` reuse lookup on ${scenario}`, () => {
    const run = runPlain(scenario);
    expectStopped(run);
    expect(run.result.stderr).toContain(reason);
    if (scenario.endsWith("sync-error")) expect(run.result.stderr).toContain("fixture reuse sync failed");
    expect(agentLookups(run.events)).toEqual([]);
    expect(mutations(run.events)).toEqual([]);
  }, 30_000);
}

test("init publishes one sidecar record after hdb.pid appears during the health wait", () => {
  const { result, home, events, actions } = runPlain("sidecar-publish");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(actions).toEqual(["install", "run"]);
  expect(events.some(event => event.kind === "pidfile")).toBe(true);
  const dataDir = join(home, ".flair", "data");
  const record = JSON.parse(readFileSync(join(dataDir, "flair-daemon.json"), "utf-8"));
  const pidfilePid = Number(readFileSync(join(dataDir, "hdb.pid"), "utf-8").trim());
  expect(record.pid).toBe(pidfilePid);
  expect(record.pid).toBeGreaterThan(0);
  expect(record.port).toBe(HTTP_PORT);
  expect(record.startTimeMs).toBeGreaterThan(0);
  expect(record.flairVersion).toEqual(expect.any(String));
  expect(readdirSync(dataDir).filter(name => name.endsWith(".tmp"))).toEqual([]);
}, 30_000);

test("an unreadable birth publishes nothing and keeps the prior record", () => {
  const { result, home, events } = runPlain("sidecar-unknown-birth");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(events.some(event => event.kind === "pidfile")).toBe(true);
  const dataDir = join(home, ".flair", "data");
  const record = JSON.parse(readFileSync(join(dataDir, "flair-daemon.json"), "utf-8"));
  expect(record.pid).toBe(1111);
  expect(result.stderr).toContain("Flair could not write its process record of this server, so stop and restart can refuse it: ");
  expect(readdirSync(dataDir).filter(name => name.endsWith(".tmp"))).toEqual([]);
}, 30_000);

test("init publishes after a rejecting health wait and the health error is what surfaces", () => {
  const { result, home } = runPlain("sidecar-health-reject");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("fixture health rejection");
  expect(result.stderr).not.toContain("fixture publication failure");
  const dataDir = join(home, ".flair", "data");
  const record = JSON.parse(readFileSync(join(dataDir, "flair-daemon.json"), "utf-8"));
  const pidfilePid = Number(readFileSync(join(dataDir, "hdb.pid"), "utf-8").trim());
  expect(record.pid).toBe(pidfilePid);
  expect(record.port).toBe(HTTP_PORT);
  expect(readdirSync(dataDir).filter(name => name.endsWith(".tmp"))).toEqual([]);
}, 30_000);

test("init makes no final publication attempt after its spawned child is killed during the health wait", () => {
  const { result, home, events } = runPlain("sidecar-health-reject-exit");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(events.some(event => event.kind === "child-exited")).toBe(true);
  // One attempt right after spawn; none after the health wait.
  expect(events.filter(event => event.kind === "publish-attempt")).toHaveLength(1);
  expect(result.stderr).toContain("fixture health rejection");
  expect(result.stderr).not.toContain("fixture publication failure");
  const dataDir = join(home, ".flair", "data");
  expect(existsSync(join(dataDir, "flair-daemon.json"))).toBe(false);
  expect(readdirSync(dataDir).filter(name => name.endsWith(".tmp"))).toEqual([]);
}, 30_000);

test("init keeps the health error when the final publication throws", () => {
  const { result, events } = runPlain("sidecar-health-reject-throw");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("fixture health rejection");
  expect(result.stderr).not.toContain("fixture publication failure");
  expect(events.filter(event => event.kind === "publish-throw")).toHaveLength(1);
}, 30_000);

test("init that adopts an already-running instance leaves an existing sidecar unchanged", () => {
  const { result, home } = runPlain("own-sidecar");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const dataDir = join(home, ".flair", "data");
  expect(readFileSync(join(dataDir, "flair-daemon.json"), "utf-8")).toBe(EXISTING_SIDECAR);
}, 30_000);
