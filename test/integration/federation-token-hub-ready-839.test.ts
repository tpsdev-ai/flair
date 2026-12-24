// `flair federation token` makes the hub ready to pair before it writes a token
// (flair#839): the flair_pair_initiator role its bootstrap user holds, the
// identity row the hub answers a pairing with, and that row's role `hub`. Two
// instances set up by `flair init`, each in its own HOME, paired with the commands
// of docs/federation.md and nothing else.
//
// Isolation: HOME is a fresh temp dir per instance; the ports are free ephemeral
// ports; PATH starts with a `launchctl` stub; teardown signals only the pid in
// this HOME's hdb.pid. The CLI runs under Node, so its Harper does too.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureCliBuild } from "../helpers/build-cli-once.js";
import { nodeBin } from "../helpers/node-runtime.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const CLI = join(ROOT, "dist", "cli.js");
const ROLE = "flair_pair_initiator";
const PAIR_RIGHTS = { super_user: false, structure_user: false };

interface Install { home: string; http: string; ops: string; passFile: string; }
let hub: Install;
let spoke: Install;
const homes: string[] = [];

/** Two distinct free ports: both listeners stay open until both ports are known. */
async function freePorts(): Promise<number[]> {
  const servers = [createServer(), createServer()];
  const ports: number[] = [];
  for (const server of servers) {
    await new Promise<void>((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", () => done()));
    const address = server.address();
    ports.push(typeof address === "object" && address ? address.port : 0);
  }
  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  for (const port of ports) expect([0, 9925, 9926, 19925, 19926]).not.toContain(port);
  return ports;
}

/** Run the built CLI in `home`, as its operator would. */
function flair(home: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(FLAIR_|HARPER_|HDB_|FABRIC_)/.test(name)) env[name] = value;
  }
  env.HOME = home;
  env.PATH = `${join(home, "test-bin")}:${process.env.PATH ?? ""}`;
  env.FLAIR_MODELS_DIR = process.env.FLAIR_MODELS_DIR ?? join(ROOT, "models");
  const run = spawnSync(nodeBin(), [CLI, ...args], { cwd: home, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

async function install(name: string): Promise<Install> {
  // Short prefix: <HOME>/.flair/data/operations-server must fit the 103-byte socket limit.
  const home = mkdtempSync(join(tmpdir(), "fth-"));
  homes.push(home);
  mkdirSync(join(home, "test-bin"));
  const stub = join(home, "test-bin", "launchctl");
  writeFileSync(stub, '#!/bin/sh\necho "Could not find service (test stub)" >&2\nexit 113\n');
  chmodSync(stub, 0o755);
  const [http, ops] = await freePorts();
  const run = flair(home, ["init", "--agent-id", name, "--port", String(http), "--ops-port", String(ops),
    "--skip-soul", "--no-mcp", "--skip-smoke", "--skip-claude-md", "--skip-hook"]);
  expect(run.status, `init ${name}:\n${run.stdout.slice(-1500)}\n${run.stderr.slice(-1500)}`).toBe(0);
  return { home, http: `http://127.0.0.1:${http}`, ops: `http://127.0.0.1:${ops}`, passFile: join(home, ".flair", "admin-pass") };
}

/** One operations-API request to `at`, read or set up outside the CLI. */
async function ops(at: Install, body: Record<string, unknown>): Promise<any> {
  const pass = readFileSync(at.passFile, "utf8").trim();
  const res = await fetch(`${at.ops}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`admin:${pass}`) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${String(body.operation)} answered ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
const rows = (at: Install, table: string): Promise<any[]> => ops(at, { operation: "sql", sql: `SELECT * FROM flair.${table}` });
const role = async (at: Install): Promise<any> => (await ops(at, { operation: "list_roles" })).find((r: any) => r.role === ROLE);
const bootstrapUsers = async (at: Install): Promise<string[]> =>
  (await ops(at, { operation: "list_users" })).map((u: any) => u.username).filter((name: string) => name.startsWith("pair-bootstrap-"));

/** What a mint leaves behind: token ids and bootstrap users. */
const minted = async (at: Install) => ({ tokens: (await rows(at, "PairingToken")).map((r) => r.id).sort(), users: (await bootstrapUsers(at)).sort() });

/** The mint as docs/federation.md prints it. */
const mint = (extra: string[] = []) => flair(hub.home, ["federation", "token", "--admin-pass-file", hub.passFile, ...extra]);

/** What `flair doctor` prints, and the number of issues it counts. */
function doctor(at: Install): { said: string; issues: number } {
  const run = flair(at.home, ["doctor"]);
  expect(run.status, run.stdout + run.stderr).toBeNumber();
  const counted = /(\d+) issues? found/.exec(run.stdout);
  if (!counted && !run.stdout.includes("No issues found")) throw new Error(`doctor printed no result: ${run.stdout.slice(-1500)}${run.stderr.slice(-1500)}`);
  return { said: run.stdout, issues: Number(counted?.[1] ?? 0) };
}
const ROLE_FINDING = `the ${ROLE} role exists while this instance is not a hub`;
const DRIVER_FINDING = "Federation sync driver: not installed";

/** stdout is the triple and nothing else. */
function triple(run: ReturnType<typeof flair>): { token: string; user: string; password: string; expiresAt: string } {
  expect(run.status, run.stderr).toBe(0);
  const parsed = JSON.parse(run.stdout);
  expect(Object.keys(parsed)).toEqual(["token", "user", "password", "expiresAt"]);
  expect(run.stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}

/** A refused mint: exit 1, nothing on stdout, one error line, no token and no user written. */
async function expectRefused(before: Awaited<ReturnType<typeof minted>>): Promise<string> {
  const run = mint();
  expect(run.status, run.stderr).toBe(1);
  expect(run.stdout).toBe("");
  expect(run.stderr.split("\n").filter((line) => line.startsWith("Error: ")), run.stderr).toHaveLength(1);
  expect(run.stderr).toContain("Error: this hub is not ready to pair: ");
  expect(run.stderr).toContain("No token was written.");
  expect(run.stderr).toContain("run `flair federation token` again");
  expect(await minted(hub)).toEqual(before);
  return run.stderr;
}

async function stop(home: string): Promise<void> {
  let pid = NaN;
  try { pid = Number(readFileSync(join(home, ".flair", "data", "hdb.pid"), "utf8").trim()); } catch { /* never started */ }
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  if (Number.isInteger(pid) && pid > 1 && alive()) {
    process.kill(pid, "SIGTERM");
    const deadline = Date.now() + 15_000;
    while (alive() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 200));
    if (alive()) process.kill(pid, "SIGKILL");
  }
  rmSync(home, { recursive: true, force: true });
}

describe("flair federation token makes the hub ready to pair (flair#839)", () => {
  beforeAll(async () => {
    ensureCliBuild();
    hub = await install("hub-agent");
    spoke = await install("spoke-agent");
    // The CLI installs the Harper of node_modules. Each running instance names its own version.
    const { version } = JSON.parse(readFileSync(join(ROOT, "node_modules", "harper", "package.json"), "utf8"));
    const engines: string[] = [];
    for (const at of [hub, spoke]) engines.push((await ops(at, { operation: "registration_info" })).version);
    console.log(`running Harper: hub ${engines[0]}, spoke ${engines[1]}`);
    expect(engines).toEqual([version, version]);
  }, 400_000);

  afterAll(async () => {
    for (const home of homes) await stop(home);
  }, 60_000);

  test("a fresh hub and a fresh spoke pair with the documented commands alone", async () => {
    // The premise: `flair init` leaves the hub with neither.
    expect(await role(hub)).toBeUndefined();
    expect(await rows(hub, "Instance")).toEqual([]);
    const fresh = doctor(hub);

    const minting = mint();
    const { token, user } = triple(minting);
    expect((await role(hub)).permission).toEqual(PAIR_RIGHTS);
    const [identity, ...others] = await rows(hub, "Instance");
    expect(others).toEqual([]);
    expect(identity.role).toBe("hub");
    expect(await minted(hub)).toEqual({ tokens: [token], users: [user] });

    const file = join(spoke.home, "triple.json");
    writeFileSync(file, minting.stdout, { mode: 0o600 });
    const paired = flair(spoke.home, ["federation", "pair", hub.http, "--admin-pass-file", spoke.passFile, "--token-from", file]);
    expect(paired.status, paired.stdout + paired.stderr).toBe(0);
    expect(paired.stdout).toContain(`Paired with hub: ${identity.id}`);
    const [spokeIdentity] = await rows(spoke, "Instance");
    expect((await rows(spoke, "Peer")).map((p) => [p.id, p.publicKey])).toEqual([[identity.id, identity.publicKey]]);
    expect((await rows(hub, "Peer")).map((p) => [p.id, p.publicKey])).toEqual([[spokeIdentity.id, spokeIdentity.publicKey]]);
    expect(await bootstrapUsers(hub)).toEqual([]);

    const settled = doctor(hub);
    expect(settled.said).toContain("Instance identity: one row, role=hub");
    expect(settled.said).toContain("Federation sync: not configured");
    expect(settled.said).not.toContain(ROLE_FINDING);
    expect(settled.said).not.toContain(DRIVER_FINDING);
    expect(settled.issues, settled.said).toBe(fresh.issues);
  }, 320_000);

  test("a spoke that mints a token is marked as a hub, and still syncs to its own hub", async () => {
    // The premise, from the case above: this instance is paired as a spoke.
    const peers = await rows(spoke, "Peer");
    expect(peers.map((p) => p.role)).toEqual(["hub"]);
    const [before] = await rows(spoke, "Instance");
    expect(before.role).toBe("spoke");

    triple(flair(spoke.home, ["federation", "token", "--admin-pass-file", spoke.passFile]));
    const [after, ...others] = await rows(spoke, "Instance");
    expect(others).toEqual([]);
    expect([after.id, after.publicKey, after.role]).toEqual([before.id, before.publicKey, "hub"]);
    expect(await rows(spoke, "Peer")).toEqual(peers);

    const content = "written on the spoke after it minted a token";
    const added = flair(spoke.home, ["memory", "add", "--agent", "spoke-agent", "--content", content, "--visibility", "shared"]);
    expect(added.status, added.stdout + added.stderr).toBe(0);
    const synced = flair(spoke.home, ["federation", "sync", "--admin-pass-file", spoke.passFile]);
    expect(synced.status, synced.stdout + synced.stderr).toBe(0);
    expect(synced.stdout).toContain(`Syncing to hub: ${peers[0].id}`);
    expect((await rows(hub, "Memory")).filter((row) => row.content === content).map((row) => row.agentId)).toEqual(["spoke-agent"]);
    expect((await rows(hub, "Peer")).map((p) => [p.id, p.role])).toEqual([[before.id, "spoke"]]);

    // It has a hub to push to, so doctor goes on asking for the sync driver there.
    const { said } = doctor(spoke);
    expect(said).toContain(DRIVER_FINDING);
    expect(said).not.toContain(ROLE_FINDING);
  }, 320_000);

  test("a second token, minted through --target and --ops-target, writes neither the role nor the identity again", async () => {
    triple(mint());
    const before = { role: await role(hub), instance: await rows(hub, "Instance"), minted: await minted(hub) };
    expect(before.role).toBeDefined();
    expect(before.instance.map((row) => row.role)).toEqual(["hub"]);

    const { token, user } = triple(mint(["--target", hub.http, "--ops-target", hub.ops]));

    // Whole rows, Harper's own write timestamps included.
    expect(await role(hub)).toEqual(before.role);
    expect(await rows(hub, "Instance")).toEqual(before.instance);
    expect(await minted(hub)).toEqual({ tokens: [...before.minted.tokens, token].sort(), users: [...before.minted.users, user].sort() });
  }, 200_000);

  test("a role of that name with other rights is refused and left alone; the named remedy helps", async () => {
    for (const username of await bootstrapUsers(hub)) await ops(hub, { operation: "drop_user", username });
    const present = await role(hub);
    if (present) await ops(hub, { operation: "drop_role", id: present.id });
    await ops(hub, { operation: "add_role", role: ROLE, permission: { ...PAIR_RIGHTS, structure_user: true } });
    const other = await role(hub);
    // Such a hub can still hold a pairing user, and Harper keeps a role with active users.
    await ops(hub, { operation: "add_user", username: "pair-bootstrap-left0839", password: "left-over-839", role: ROLE, active: true });

    const said = await expectRefused(await minted(hub));
    expect(said).toContain(`the role ${ROLE} is not confirmed at ${hub.ops}/: `);
    expect(said).toContain("exists with other rights than pairing gives it, and it was not changed");
    expect(said).toContain(`drop_role (id ${JSON.stringify(other.id)})`);
    expect(await role(hub)).toEqual(other);

    expect(said).toContain("drop the users that hold it");
    await expect(ops(hub, { operation: "drop_role", id: other.id })).rejects.toThrow("answered 409");
    for (const username of await bootstrapUsers(hub)) await ops(hub, { operation: "drop_user", username });
    await ops(hub, { operation: "drop_role", id: other.id });
    triple(mint());
    expect((await role(hub)).permission).toEqual(PAIR_RIGHTS);
  }, 200_000);

  test("a hub without one identity to give is refused; the named remedy helps", async () => {
    triple(mint());
    const [identity] = await rows(hub, "Instance");
    const second = { id: "flair_second_row", publicKey: "second-row-key", role: "spoke", status: "active", createdAt: new Date().toISOString() };
    await ops(hub, { operation: "insert", database: "flair", table: "Instance", records: [second] });
    const both = (await rows(hub, "Instance")).map((r) => r.id).sort();
    expect(both).toEqual([identity.id, second.id].sort());

    const said = await expectRefused(await minted(hub));
    expect(said).toContain(`its identity is not confirmed at ${hub.http}/FederationInstance: `);
    expect(said).toContain("flair federation instance prune --keep <id>");
    expect((await rows(hub, "Instance")).map((r) => r.id).sort()).toEqual(both);

    const pruned = flair(hub.home, ["federation", "instance", "prune", "--keep", identity.id, "--apply", "--admin-pass-file", hub.passFile]);
    expect(pruned.status, pruned.stdout + pruned.stderr).toBe(0);
    triple(mint());
    expect(await rows(hub, "Instance")).toEqual([identity]);
  }, 320_000);
});
