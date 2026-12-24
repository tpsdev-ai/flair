/**
 * `flair federation token` makes the hub ready to pair before it writes a token
 * (flair#839). The requests it sends, their order, and what each answer leads to,
 * through the real command with a stand-in for the hub's two endpoints. Against a
 * real Harper: test/integration/federation-token-hub-ready-839.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { program } from "../../src/cli.js";
import { resetCommandInstanceGuards } from "../../src/lib/guarded-instance-fetch.js";
import { foreignLoopbackIo, provableLoopbackIo, simulateProvableInstances } from "../helpers/simulated-instance-guard.ts";
import { tempDir } from "../helpers/temp-dir.ts";

const HTTP = "http://127.0.0.1:18080";
const OPS = "http://127.0.0.1:18079";
const PASS = "hub-admin-839";
const NAME = "flair_pair_initiator";
const RIGHTS = { super_user: false, structure_user: false };
const roleRow = (permission?: unknown) => ({ id: "role-row-839", role: NAME, permission });
const IDENTITY = { id: "flair_hub", publicKey: "hub-key", role: "spoke" };
const HUB_ROW = { ...IDENTITY, role: "hub" };
const refusal = (status: number, body: unknown) => () => Response.json(body, { status });

/** What the hub answers, by request; a list is used up one answer per request. */
interface Hub {
  list_roles?: unknown[];
  add_role?: () => Response | Promise<Response>;
  identity?: () => Response | Promise<Response>;
  /** The identity rows, as the operations API holds them; `update` changes their role. */
  rows?: any[];
  /** Answers to the reads of those rows; after the last one the rows themselves answer. */
  sql?: Array<() => Response | Promise<Response>>;
  update?: () => Response | Promise<Response>;
}

interface Run { requests: string[]; urls: string[]; auths: Set<string | null>; bodies: any[]; stdout: string; stderr: string; exit: number | undefined; }

const ENV = ["FLAIR_URL", "FLAIR_TARGET", "FLAIR_OPS_PORT", "FLAIR_OPS_TARGET", "FLAIR_ADMIN_PASS", "FLAIR_ADMIN_USER", "FLAIR_AGENT_ID", "FLAIR_TOKEN", "HDB_ADMIN_PASSWORD", "HOME"];
let saved: Record<string, string | undefined>;
let restoreGuards: () => void;
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  for (const name of ENV) delete process.env[name];
  process.env.HOME = tempDir("flair-839-ready-home-");
  restoreGuards = simulateProvableInstances();
});
afterEach(() => {
  restoreGuards();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function mint(hub: Hub, target = HTTP, opsTarget = OPS, extra: string[] = []): Promise<Run> {
  const run: Run = { requests: [], urls: [], auths: new Set(), bodies: [], stdout: "", stderr: "", exit: undefined };
  const lists = [...(hub.list_roles ?? [[roleRow(RIGHTS)]])];
  const reads = [...(hub.sql ?? [])];
  const rows = (hub.rows ?? [HUB_ROW]).map((row) => ({ ...row }));
  const { fetch: realFetch } = globalThis;
  const { log, error } = console;
  const { exit } = process;
  globalThis.fetch = (async (url: any, init: any) => {
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    run.requests.push(body?.operation ?? `${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
    run.urls.push(String(url));
    run.auths.add(new Headers(init?.headers).get("authorization"));
    run.bodies.push(body);
    if (body === undefined) return (hub.identity ?? (() => Response.json(IDENTITY)))();
    if (body.operation === "list_roles") {
      const next = lists.shift();
      return typeof next === "function" ? next() : Response.json(next);
    }
    if (body.operation === "add_role" && hub.add_role) return hub.add_role();
    if (body.operation === "sql") return reads.length > 0 ? reads.shift()!() : Response.json(rows);
    if (body.operation === "update") {
      if (hub.update) return hub.update();
      const [record] = body.records;
      for (const row of rows) if (row.id === record.id) Object.assign(row, record);
      return Response.json({ update_hashes: [record.id], skipped_hashes: [] });
    }
    return Response.json({ message: "ok" });
  }) as unknown as typeof fetch;
  console.log = (...a: any[]) => { run.stdout += `${a.join(" ")}\n`; };
  console.error = (...a: any[]) => { run.stderr += `${a.join(" ")}\n`; };
  process.exit = ((code?: number) => { run.exit = code ?? 0; throw new Error("process.exit"); }) as typeof process.exit;
  try {
    await program.parseAsync(["node", "flair", "federation", "token", "--target", target, "--ops-target", opsTarget, "--admin-pass", PASS, ...extra]);
  } catch (err: any) {
    if (err?.message !== "process.exit") throw err;
  } finally {
    globalThis.fetch = realFetch;
    Object.assign(console, { log, error });
    process.exit = exit;
  }
  return run;
}

const IDENTITY_GET = "GET /FederationInstance";
/** Both endpoints are the same hub, and its row says `hub`: two reads, no write. */
const IS_HUB = ["sql", "sql"];
/** The row does not say `hub` yet: one update, then the read that confirms it. */
const BECOMES_HUB = [...IS_HUB, "update", "sql"];
const MINT = ["upsert", "add_user"];

function expectMinted(run: Run): void {
  expect(run.exit, run.stderr).toBeUndefined();
  expect(Object.keys(JSON.parse(run.stdout))).toEqual(["token", "user", "password", "expiresAt"]);
}

/** Refused before anything was minted: one error, naming what is missing and where. */
function expectRefused(run: Run, requests: string[], what: string, where: string): void {
  expect(run.requests, run.stderr).toEqual(requests);
  expect(run.exit).toBe(1);
  expect(run.stdout).toBe("");
  expect(run.stderr).toStartWith(`Error: this hub is not ready to pair: ${what} is not confirmed at ${where}: `);
  expect(run.stderr).toEndWith("No token was written. Once that is fixed, run `flair federation token` again with the hub's admin credential.\n");
}
const roleRefused = (run: Run, requests: string[]) => expectRefused(run, requests, `the role ${NAME}`, `${OPS}/`);
const identityRefused = (run: Run) => expectRefused(run, ["list_roles", IDENTITY_GET], "its identity", `${HTTP}/FederationInstance`);
const hubRoleRefused = (run: Run, requests: string[]) => expectRefused(run, ["list_roles", IDENTITY_GET, ...requests], "its role as a hub", `${OPS}/`);

describe("federation token — the hub is made ready before the token is written (flair#839)", () => {
  test("a hub with nothing: the role is added with pairing's rights, the identity asked for and marked as a hub's, then the token is written", async () => {
    const run = await mint({ list_roles: [[{ role: "super_user", permission: { super_user: true } }]], rows: [IDENTITY] });
    expect(run.requests).toEqual(["list_roles", "add_role", IDENTITY_GET, ...BECOMES_HUB, ...MINT]);
    expect(run.bodies[1]).toEqual({ operation: "add_role", role: NAME, permission: RIGHTS });
    // The one row's role, and nothing else of the identity.
    expect(run.bodies[5]).toEqual({
      operation: "update", database: "flair", table: "Instance",
      records: [{ id: IDENTITY.id, role: "hub", updatedAt: expect.any(String) }],
    });
    expect([...run.auths]).toEqual([`Basic ${btoa(`admin:${PASS}`)}`]);
    expectMinted(run);
  });

  test("a ready hub gets reads and no write before the token", async () => {
    const run = await mint({});
    expect(run.requests).toEqual(["list_roles", IDENTITY_GET, "sql", "sql", ...MINT]);
    expectMinted(run);
  });

  test("--admin-user goes with every request", async () => {
    const run = await mint({ list_roles: [[]], rows: [IDENTITY] }, HTTP, OPS, ["--admin-user", "cluster-admin"]);
    expect(run.requests).toEqual(["list_roles", "add_role", IDENTITY_GET, ...BECOMES_HUB, ...MINT]);
    expect([...run.auths]).toEqual([`Basic ${btoa(`cluster-admin:${PASS}`)}`]);
  });

  test("a hub behind https: the identity request goes to --target, everything else to --ops-target", async () => {
    const run = await mint({ list_roles: [[]], rows: [IDENTITY] }, "https://hub.example.com/", "https://hub.example.com:9925");
    const ops = "https://hub.example.com:9925/";
    expect(run.urls).toEqual([ops, ops, "https://hub.example.com/FederationInstance", ops, ops, ops, ops, ops, ops]);
    expectMinted(run);
  });

  test("a slash at the end of --target does not have the address checked twice", async () => {
    const checks = async (target: string): Promise<number> => {
      let count = 0;
      const io = provableLoopbackIo();
      resetCommandInstanceGuards({ io: { ...io, run: (file, args) => { count++; return io.run!(file, args); } }, env: {} });
      expectMinted(await mint({}, target));
      return count;
    };
    const plain = await checks(HTTP);
    expect(plain).toBeGreaterThan(0);
    expect(await checks(`${HTTP}/`)).toBe(plain);
  });
});

describe("federation token — a role of that name with other rights (flair#839)", () => {
  for (const [name, permission] of Object.entries({
    "keys in another order": { structure_user: false, super_user: false },
    "one flag left out": { super_user: false },
    "a further false flag and a table with no rights": { ...RIGHTS, cluster_user: false, flair: { tables: { Memory: { read: false, insert: false, attribute_permissions: [] } } } },
  })) {
    test(`the same rights written differently are accepted and left alone: ${name}`, async () => {
      const run = await mint({ list_roles: [[roleRow(permission)]] });
      expect(run.requests).toEqual(["list_roles", IDENTITY_GET, ...IS_HUB, ...MINT]);
      expectMinted(run);
    });
  }

  test("a role the hub lists under `name` is the same role", async () => {
    const run = await mint({ list_roles: [[{ id: "role-row-839", name: NAME, permission: RIGHTS }]] });
    expect(run.requests).toEqual(["list_roles", IDENTITY_GET, ...IS_HUB, ...MINT]);
    expectMinted(run);
  });

  for (const [name, permission] of Object.entries({
    "super_user": { ...RIGHTS, super_user: true },
    "structure_user for one database": { ...RIGHTS, structure_user: ["flair"] },
    "one table right": { ...RIGHTS, flair: { tables: { Memory: { read: true, insert: false, attribute_permissions: [] } } } },
    "no permission in the answer": undefined,
  })) {
    test(`other rights are refused and not changed: ${name}`, async () => {
      const run = await mint({ list_roles: [[roleRow(permission)]] });
      roleRefused(run, ["list_roles"]);
      expect(run.stderr).toContain("exists with other rights than pairing gives it, and it was not changed");
      expect(run.stderr).toContain("drop the users that hold it, unused pairing users (pair-bootstrap-...) included, with the operations API's drop_user, " +
        'then the role with drop_role (id "role-row-839"). Harper keeps a role that has active users');
    });
  }

  test("the refusal says so when the answer gives the role no id", async () => {
    const run = await mint({ list_roles: [[{ role: NAME, permission: { super_user: true } }]] });
    roleRefused(run, ["list_roles"]);
    expect(run.stderr).toContain("then the role with drop_role (id not in the answer).");
  });

  for (const [name, second] of [["with other rights", { ...RIGHTS, super_user: true }], ["with the same rights", RIGHTS]] as const) {
    test(`a second role of that name ${name} is refused, both are named, and none is changed`, async () => {
      const run = await mint({ list_roles: [[roleRow(RIGHTS), { id: "role-row-second", role: NAME, permission: second }]] });
      roleRefused(run, ["list_roles"]);
      expect(run.stderr).toContain("2 roles of that name exist, and none was changed. If nothing else uses them, drop the users that hold them, ");
      expect(run.stderr).toContain('then the roles with drop_role (id "role-row-839", id "role-row-second").');
    });
  }
});

describe("federation token — an unanswered check mints nothing (flair#839)", () => {
  for (const [name, answer, said] of [
    ["a refused credential", refusal(401, { error: "Login failed" }), "list_roles via ops API failed (401)"],
    ["an answer that is no list", { roles: "none" }, "list_roles did not return a list of roles"],
    ["an answer that is no JSON", () => new Response("<html>"), "list_roles did not return a list of roles"],
    ["no connection", () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }, "ECONNREFUSED"],
    ["no answer in time", () => { throw new DOMException("raw text", "TimeoutError"); }, `${OPS}/: TimeoutError.`],
    ["a request that was cut off", () => { throw new DOMException("raw text", "AbortError"); }, `${OPS}/: AbortError.`],
  ] as const) {
    test(`the roles cannot be read: ${name}. No role is added`, async () => {
      const run = await mint({ list_roles: [answer] });
      roleRefused(run, ["list_roles"]);
      expect(run.stderr).toContain(said);
    });
  }

  const taken = refusal(409, { error: "Role already exists" });
  test("another command added the role meanwhile: its role counts", async () => {
    const run = await mint({ list_roles: [[], [roleRow(RIGHTS)]], add_role: taken });
    expect(run.requests).toEqual(["list_roles", "add_role", "list_roles", IDENTITY_GET, ...IS_HUB, ...MINT]);
    expectMinted(run);
  });

  test("two roles were there after the failed add_role: refused", async () => {
    const run = await mint({ list_roles: [[], [roleRow(RIGHTS), { ...roleRow(RIGHTS), id: "role-row-second" }]], add_role: taken });
    roleRefused(run, ["list_roles", "add_role", "list_roles"]);
    expect(run.stderr).toContain("2 roles of that name exist");
  });

  test("another command added a role with other rights meanwhile: refused", async () => {
    const run = await mint({ list_roles: [[], [roleRow({ super_user: true })]], add_role: taken });
    roleRefused(run, ["list_roles", "add_role", "list_roles"]);
    expect(run.stderr).toContain("exists with other rights");
  });

  test("the role cannot be added and is still absent: refused with the hub's answer to add_role", async () => {
    const run = await mint({ list_roles: [[], []], add_role: refusal(500, { error: "disk full at http://relay:relay-pass@127.0.0.1/" }) });
    roleRefused(run, ["list_roles", "add_role", "list_roles"]);
    expect(run.stderr).toContain("add_role via ops API failed (500)");
    expect(run.stderr).toContain("disk full at http://127.0.0.1/");
    expect(run.stderr).not.toContain("relay-pass");
  });

  test("the credential may not go to that address: the refusal is printed as it is, and nothing is sent", async () => {
    resetCommandInstanceGuards({ io: foreignLoopbackIo(), env: {} });
    const run = await mint({});
    expect(run.requests).toEqual([]);
    expect(run.exit).toBe(1);
    expect(run.stderr).toStartWith("Error: unproven_local_instance: refusing to send the admin credential to ");
  });

  for (const [name, identity, said] of [
    ["the table cannot be read", refusal(503, { error: "instance_identity_unreadable" }), "instance_identity_unreadable"],
    ["several rows", refusal(409, { error: "multiple_instance_rows", detail: "…" }), "multiple_instance_rows; keep one row with flair federation instance prune --keep <id> (dry run; add --apply to delete)."],
    ["no public key", () => Response.json({ id: "flair_hub", role: "spoke" }), "names no id and public key"],
    ["no id", () => Response.json({ publicKey: "hub-key" }), "names no id and public key"],
    ["no connection", () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }, `Cannot reach the Flair instance at ${HTTP}`],
  ] as const) {
    test(`the identity is not given: ${name}`, async () => {
      const run = await mint({ identity });
      identityRefused(run);
      expect(run.stderr).toContain(said);
      expect(run.stderr.includes("instance prune")).toBe(name === "several rows");
    });
  }

  // The writer creates a missing row, so these must stop before it.
  for (const [name, rows] of [
    ["no row at all", []],
    ["another instance's row", [{ ...HUB_ROW, id: "flair_other" }]],
  ] as const) {
    test(`the two addresses are different instances: ${name}. No identity is stored on either`, async () => {
      const run = await mint({ rows: [...rows] });
      hubRoleRefused(run, ["sql"]);
      expect(run.stderr).toContain(`it has no identity row flair_hub, which ${HTTP}/ answered with. Pass both --target and --ops-target, for the same hub`);
    });
  }

  const answered = (rows: unknown) => () => Response.json(rows);
  const second = { ...IDENTITY, id: "flair_second" };
  for (const [name, hub, requests, said] of [
    ["the rows cannot be read", { sql: [refusal(500, { error: "disk error" })] }, ["sql"], "Instance read via ops API failed (500)"],
    ["the answer is no list of rows", { sql: [answered({ message: "ok" })] }, ["sql"], "UNREADABLE"],
    ["a second row appeared", { sql: [answered([IDENTITY]), answered([IDENTITY, second])] }, IS_HUB, "this instance has 2 Instance rows"],
    ["the update is refused", { update: refusal(403, { error: "not allowed" }) }, [...IS_HUB, "update"], "Instance role update for flair_hub via ops API failed (403)"],
    ["the update changed no row", { update: answered({ update_hashes: [], skipped_hashes: [IDENTITY.id] }) }, [...IS_HUB, "update"], "changed no row"],
    ["the row does not say hub afterwards", { update: answered({ update_hashes: [IDENTITY.id], skipped_hashes: [] }) }, BECOMES_HUB, "the write is not confirmed"],
  ] as Array<[string, Hub, string[], string]>) {
    test(`the row is not marked as a hub's: ${name}`, async () => {
      const run = await mint({ rows: [IDENTITY], ...hub });
      hubRoleRefused(run, requests);
      expect(run.stderr).toContain(said);
      expect(run.stderr).not.toContain("init --remote");
    });
  }
});
