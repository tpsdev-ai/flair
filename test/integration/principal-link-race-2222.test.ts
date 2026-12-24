// ─── flair#2222 — a concurrent change between preflight and write refuses ────
//
// Re-read Agent presence and canonicalized fields of principal-bearing IdP rows
// before each write. Valid comparison differences refuse with mapping-changed-underneath;
// invalid changed rows can fail earlier validation with missing-or-invalid-credential-field.
// Both fail closed.
//
// Every command talks only to this test's own ephemeral instance: the numeric
// ops port it was started on, checked before the first call.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarper, stopHarper, type HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import {
  enableMcp,
  linkPrincipalMapping,
  listPrincipalMappings,
  unlinkPrincipalMapping,
  provisionIdpIdentityMapping,
} from "../../src/lib/mcp-enable";

const sfx = Date.now().toString(36);
const SUBJECT = "octocat";
const PROVIDER = "github";
const PRINCIPAL = `race-alice-${sfx}`;
const OTHER = `race-bob-${sfx}`;
const THIRD = `race-carl-${sfx}`;

let harper: HarperInstance;
let opsPort: number;

function basicHeader(): string {
  return "Basic " + Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString("base64");
}

/** One raw ops call against THIS instance. */
async function adminOp(op: Record<string, any>): Promise<any> {
  const res = await fetch(harper.opsURL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: basicHeader() },
    body: JSON.stringify(op),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`admin ${op.operation} ${op.table} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** The subject's Credential rows, read straight from storage. */
async function subjectCreds(): Promise<any[]> {
  const res = await adminOp({
    operation: "search_by_conditions",
    database: "flair",
    table: "Credential",
    operator: "and",
    conditions: [
      { search_attribute: "kind", search_type: "equals", search_value: "idp" },
      { search_attribute: "idpSubject", search_type: "equals", search_value: SUBJECT },
    ],
    get_attributes: ["*"],
  });
  return Array.isArray(res) ? res : [];
}

function rowFor(rows: any[], id: string): any {
  const row = rows.find((r) => r.id === id);
  if (!row) throw new Error(`no Credential '${id}' among ${rows.map((r) => r.id).join(", ")}`);
  return row;
}

/** Inject after the first subject read, or (afterAgentInsert) after the IdP principal command's answer. */
function racingFetch(
  inject: () => Promise<void>,
  afterAgentInsert = false,
  base: typeof fetch = fetch,
  commands?: any[],
): typeof fetch {
  let injected = false;
  return (async (url: any, init?: any) => {
    const res = await base(url, init);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (commands && String(url).endsWith("/AgentAdminMutation")) commands.push(body);
    if (!injected && (afterAgentInsert
      ? body.op === "insertIdpPrincipal"
      : body.operation === "search_by_conditions" && body.table === "Credential")) {
      injected = true;
      await inject();
    }
    return res;
  }) as unknown as typeof fetch;
}

const mappingParams = { opsPortOrUrl: 0, adminUser: "admin", adminPass: "test123", principal: PRINCIPAL, idpSubject: SUBJECT, idpProvider: PROVIDER };

beforeAll(async () => {
  harper = await startHarper();
  const http = new URL(harper.httpURL);
  const ops = new URL(harper.opsURL);
  for (const u of [http, ops]) {
    const port = Number(u.port);
    if (u.hostname !== "127.0.0.1" || !(port > 0) || port === 9925 || port === 9926) {
      throw new Error(`refusing to run against ${u.href}: not this test's ephemeral instance`);
    }
  }
  if (http.port === ops.port || !harper.process?.pid || !harper.installDir.startsWith(tmpdir())) {
    throw new Error(`refusing to run: ${harper.httpURL} / ${harper.opsURL} is not an instance this test started`);
  }
  opsPort = Number(ops.port);

  // Real Agent rows through the ops API, the same table the commands validate.
  for (const id of [PRINCIPAL, OTHER, THIRD]) {
    await adminOp({
      operation: "insert",
      database: "flair",
      table: "Agent",
      records: [{ id, name: id, displayName: id, kind: "human", type: "human", status: "active", publicKey: "pending", createdAt: new Date().toISOString() }],
    });
  }
}, 300_000);

afterAll(async () => {
  if (harper) await stopHarper(harper);
}, HARPER_STOP_BUDGET_MS);

/** Seed exactly one active mapping: subject → (principalId, provider). */
async function seedMapping(principalId: string, provider = PROVIDER): Promise<string> {
  const existing = await subjectCreds();
  for (const row of existing) {
    await adminOp({ operation: "update", database: "flair", table: "Credential", records: [{ id: row.id, status: "revoked", updatedAt: new Date().toISOString() }] });
  }
  const credentialId = `cred_race_${principalId}_${provider}_${Date.now().toString(36)}`;
  await adminOp({
    operation: "insert",
    database: "flair",
    table: "Credential",
    records: [{ id: credentialId, kind: "idp", principalId, idpProvider: provider, idpSubject: SUBJECT, status: "active", createdAt: new Date().toISOString() }],
  });
  return credentialId;
}

describe("flair#2222 — principal link/unlink refuse a concurrent change (real Harper)", () => {
  test("link --replace refuses when the Credential row moved after the preflight", async () => {
    const credentialId = await seedMapping(OTHER);
    const params = { ...mappingParams, opsPortOrUrl: opsPort, replace: true };

    const err = await linkPrincipalMapping(params, {
      fetchImpl: racingFetch(async () => {
        await adminOp({ operation: "update", database: "flair", table: "Credential", records: [{ id: credentialId, principalId: THIRD, updatedAt: new Date().toISOString() }] });
      }),
    }).then(() => null, (e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("mapping-changed-underneath");
    const rows = await subjectCreds();
    const active = rows.filter((r) => r.status !== "revoked");
    expect(rowFor(rows, credentialId), "the row the preflight validated was not overwritten").toMatchObject({ id: credentialId, principalId: THIRD, status: "active" });
    expect(active.length, "no second mapping was created").toBe(1);
  }, 120_000);

  test("unlink refuses when the Credential row moved after the preflight", async () => {
    const credentialId = await seedMapping(PRINCIPAL);

    const err = await unlinkPrincipalMapping(
      { ...mappingParams, opsPortOrUrl: opsPort },
      {
        fetchImpl: racingFetch(async () => {
          await adminOp({ operation: "update", database: "flair", table: "Credential", records: [{ id: credentialId, principalId: OTHER, updatedAt: new Date().toISOString() }] });
        }),
      },
    ).then(() => null, (e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("mapping-changed-underneath");
    const rows = await subjectCreds();
    expect(rows.filter((r) => r.status !== "revoked").length, "nothing was revoked").toBe(1);
    expect(rowFor(rows, credentialId)).toMatchObject({ id: credentialId, principalId: OTHER, status: "active" });
  }, 120_000);

  test("the provisioner refuses when a concurrent link adds a subject row after the preflight", async () => {
    const credentialId = await seedMapping(PRINCIPAL);

    const err = await provisionIdpIdentityMapping(
      { ...mappingParams, opsPortOrUrl: opsPort, principalKind: "human" },
      {
        fetchImpl: racingFetch(async () => {
          await adminOp({
            operation: "insert",
            database: "flair",
            table: "Credential",
            records: [{ id: `cred_race_new_${sfx}`, kind: "idp", principalId: THIRD, idpProvider: "okta", idpSubject: SUBJECT, status: "active", createdAt: new Date().toISOString() }],
          });
        }),
      },
    ).then(() => null, (e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("mapping-changed-underneath");
    const rows = await subjectCreds();
    expect(rows.filter((r) => r.status !== "revoked").length, "both active rows survive; nothing was superseded by the refused write").toBe(2);
    expect(rowFor(rows, credentialId)).toMatchObject({ principalId: PRINCIPAL, status: "active" });
  }, 120_000);

  for (const change of ["repoint", "add"] as const) {
    test(`missing-Agent provisioner refuses ${change} after insert without a Credential write`, async () => {
      const credentialId = await seedMapping(OTHER);
      const principal = `race-new-${change}-${sfx}`;
      const writes: string[] = [];
      const commands: any[] = [];
      const inner = racingFetch(async () => {
        await adminOp(change === "repoint"
          ? { operation: "update", database: "flair", table: "Credential", records: [{ id: credentialId, principalId: THIRD }] }
          : { operation: "insert", database: "flair", table: "Credential", records: [{ id: `cred_after_insert_${sfx}`, kind: "idp", principalId: THIRD, idpProvider: "okta", idpSubject: SUBJECT, status: "active", createdAt: new Date().toISOString() }] });
      }, true, globalThis.fetch, commands);
      const fetchImpl = (async (url: any, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        if (["insert", "upsert", "update", "delete"].includes(body.operation)) writes.push(`${body.operation}:${body.table}`);
        return inner(url, init);
      }) as typeof fetch;
      const original = globalThis.fetch;
      globalThis.fetch = inner;
      let err: Error | null;
      try {
        err = await provisionIdpIdentityMapping(
          { ...mappingParams, opsPortOrUrl: opsPort, servedOrigin: harper.httpURL, principal, principalKind: "human" }, { fetchImpl },
        ).then(() => null, (e: Error) => e);
      } finally {
        globalThis.fetch = original;
      }
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toContain("mapping-changed-underneath");
      expect(err!.message).toContain(`Agent '${principal}' was created; no rollback was attempted`);
      expect(err!.message).not.toContain("Nothing was written");
      expect(writes).toEqual([]);
      expect(commands.map((command) => command.op)).toEqual(["prepare", "insertIdpPrincipal"]);
      expect(commands[1]).toEqual({ op: "insertIdpPrincipal", id: principal, kind: "human", idpProvider: PROVIDER, idpSubject: SUBJECT });
      const agents = await adminOp({ operation: "search_by_value", database: "flair", table: "Agent", search_attribute: "id", search_value: principal, get_attributes: ["id", "admin"] });
      expect(agents).toEqual([{ id: principal, admin: false }]);
      const rows = await subjectCreds();
      expect(rowFor(rows, credentialId)).toMatchObject({ principalId: change === "repoint" ? THIRD : OTHER, status: "active" });
      expect(rows.filter(r => r.status !== "revoked")).toHaveLength(change === "repoint" ? 1 : 2);
    }, 120_000);
  }

  test("missing-Agent provisioner accepts its own insert when the mapping is unchanged", async () => {
    const credentialId = await seedMapping(OTHER);
    const principal = `race-new-unchanged-${sfx}`;
    const result = await provisionIdpIdentityMapping({ ...mappingParams, opsPortOrUrl: opsPort, servedOrigin: harper.httpURL, principal, principalKind: "human" });
    expect(result.principalCreated).toBe(true);
    expect(result.credentialId).toBe(credentialId);
    expect(rowFor(await subjectCreds(), credentialId)).toMatchObject({ principalId: principal, status: "active" });
  }, 120_000);

});

// flair#2084: the callable provisioner checks the kind it gives a created
// principal before any read or write and writes the kind it checked; "human"
// and an omitted kind still create the principal.
describe("flair#2084 — the IdP provisioner refuses a principal kind that may not act (real Harper)", () => {
  async function provision(
    principal: string, principalKind: string | undefined, onFirstCall?: (params: { principal: string; principalKind?: string }) => void,
  ): Promise<{ calls: number; result?: any; error?: Error }> {
    let calls = 0;
    const params = { ...mappingParams, opsPortOrUrl: opsPort, servedOrigin: harper.httpURL, principal, principalKind: principalKind as "human" | undefined };
    // When `onFirstCall` is given, the first request is sent after it changes the caller's object: a change while the call is pending.
    const fetchImpl = (async (url: any, init?: any) => { if (calls++ === 0) onFirstCall?.(params); return fetch(url, init); }) as unknown as typeof fetch;
    try {
      const result = await provisionIdpIdentityMapping(params, { fetchImpl });
      return { calls, result };
    } catch (error) {
      return { calls, error: error as Error };
    }
  }
  const agentRow = async (id: string): Promise<any> =>
    (await adminOp({ operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["*"] }))[0];

  test("idp-provision:reject-surface-kind", async () => {
    const credentialId = await seedMapping(OTHER);
    const principal = `kind-provision-r-${sfx}`;
    const outcome = await provision(principal, "surface");
    expect(outcome.error?.message).toContain('Identity mapping: invalid_agent_kind: the supplied Agent kind "surface"');
    expect(outcome.calls, "the refused provisioner sent a request").toBe(0);
    expect(await agentRow(principal), "the refused provisioner created a principal").toBeUndefined();
    expect(rowFor(await subjectCreds(), credentialId)).toMatchObject({ principalId: OTHER, status: "active" });
  }, 120_000);

  test("idp-provision:create-human", async () => {
    const credentialId = await seedMapping(OTHER);
    const principal = `kind-provision-c-${sfx}`;
    const outcome = await provision(principal, "human");
    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.principalCreated).toBe(true);
    expect((await agentRow(principal))?.kind).toBe("human");
    expect(rowFor(await subjectCreds(), credentialId)).toMatchObject({ principalId: principal, status: "active" });
  }, 120_000);

  test("idp-provision:write-the-checked-kind", async () => {
    await seedMapping(OTHER);
    const principal = `kind-provision-pending-${sfx}`;
    const outcome = await provision(principal, "human", (params) => { params.principalKind = "surface"; params.principal = THIRD; });
    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.principalCreated).toBe(true);
    expect(await agentRow(principal)).toMatchObject({ kind: "human", type: "human" });
    expect(rowFor(await subjectCreds(), outcome.result.credentialId)).toMatchObject({ principalId: principal, status: "active" });
  }, 120_000);

  // The kind is read once: an accessor answering "agent" first and "human" afterwards provisions "agent".
  test("idp-provision:reads-the-kind-once", async () => {
    await seedMapping(OTHER);
    const principal = `kind-provision-once-${sfx}`;
    let reads = 0;
    const params = {
      ...mappingParams, opsPortOrUrl: opsPort, servedOrigin: harper.httpURL, principal,
      get principalKind() { reads++; return (reads === 1 ? "agent" : "human") as "human"; },
    };
    const result = await provisionIdpIdentityMapping(params, { fetchImpl: fetch });
    expect(result.principalCreated).toBe(true);
    expect(reads).toBe(1);
    expect(await agentRow(principal)).toMatchObject({ kind: "agent", type: "agent" });
  }, 120_000);

  test("idp-provision:create-omitted-kind", async () => {
    const credentialId = await seedMapping(OTHER);
    const principal = `kind-provision-omitted-${sfx}`;
    const outcome = await provision(principal, undefined);
    expect(outcome.error).toBeUndefined();
    expect(outcome.result?.principalCreated).toBe(true);
    const row = await agentRow(principal);
    expect(row?.id).toBe(principal);
    expect(row?.kind).toBe("human");
    expect(rowFor(await subjectCreds(), credentialId)).toMatchObject({ principalId: principal, status: "active" });
  }, 120_000);
});

describe("flair#2084 — a link checks the stored kind of its destination (real Harper)", () => {
  const readAgent = async (id: string, get_attributes: string[]) =>
    (await adminOp({ operation: "search_by_value", database: "flair", table: "Agent", search_attribute: "id", search_value: id, get_attributes }))[0];
  const setSurface = (id: string) => adminOp({ operation: "update", database: "flair", table: "Agent", records: [{ id, kind: "surface" }] });
  let created = 0;
  /** A principal row as stored before the kind checks existed: a raw operations insert. */
  async function storedPrincipal(kind?: string | null): Promise<string> {
    const id = `dest-${created++}-${sfx}`;
    await adminOp({ operation: "insert", database: "flair", table: "Agent", records: [{ id, name: id, status: "active", publicKey: "pending", createdAt: new Date().toISOString(), ...(kind === undefined ? {} : { kind }) }] });
    return id;
  }
  /** Run one call from a mapping to OTHER: its result or error, the operations it sent, and the subject's rows around it. */
  async function run<T>(call: (deps: { fetchImpl: typeof fetch }) => Promise<T>, inner: typeof fetch = fetch) {
    await seedMapping(OTHER);
    const before = await subjectCreds();
    const sent: string[] = [];
    const fetchImpl = (async (url: any, init?: any) => {
      const body = JSON.parse(String(init?.body));
      sent.push(`${body.operation}:${body.table}`);
      return inner(url, init);
    }) as unknown as typeof fetch;
    const outcome = await call({ fetchImpl }).then((result) => ({ result, error: "" }), (e: Error) => ({ result: undefined, error: e.message }));
    return { ...outcome, sent, before, after: await subjectCreds() };
  }
  function expectRefused(r: { error: string; before: any[]; after: any[] }, code: string): void {
    expect(r.error).toContain(`Identity mapping: ${code}`);
    expect(r.after).toEqual(r.before);
  }
  const activePrincipals = (rows: any[]) => rows.filter((row) => row.status === "active").map((row) => row.principalId);
  const params = (principal: string) => ({ ...mappingParams, opsPortOrUrl: opsPort, principal, principalKind: "human" as const });

  test("P-existing: the provisioner refuses a surface principal before it reads the subject, and links an agent", async () => {
    const surface = await storedPrincipal("surface");
    const refused = await run((deps) => provisionIdpIdentityMapping(params(surface), deps));
    expectRefused(refused, "surface_principal_dormant");
    expect(refused.sent).toEqual(["search_by_value:Agent"]);
    const agent = await storedPrincipal("agent");
    expect(activePrincipals((await run((deps) => provisionIdpIdentityMapping(params(agent), deps))).after)).toEqual([agent]);
  }, 120_000);

  test("P-recheck: a principal that becomes surface after the first check is refused, and one that stays human is linked", async () => {
    for (const changes of [true, false]) {
      const id = await storedPrincipal("human");
      const r = await run((deps) => provisionIdpIdentityMapping(params(id), deps), racingFetch(async () => { if (changes) await setSurface(id); }));
      if (changes) expectRefused(r, "surface_principal_dormant");
      else expect(activePrincipals(r.after)).toEqual([id]);
    }
  }, 120_000);

  test("P-insert: a principal that becomes surface after its creation is refused and left in place", async () => {
    const id = `dest-inserted-${sfx}`;
    // The Agent is created by the server's admin command, which goes through the global fetch.
    const original = globalThis.fetch;
    const racing = racingFetch(async () => { await setSurface(id); }, true, original);
    const r = await run(async (deps) => {
      globalThis.fetch = racing;
      try {
        return await provisionIdpIdentityMapping({ ...params(id), servedOrigin: harper.httpURL }, deps);
      } finally {
        globalThis.fetch = original;
      }
    }, original);
    expectRefused(r, "surface_principal_dormant");
    expect(r.error).toContain(`Agent '${id}' was created; no rollback was attempted.`);
    expect((await readAgent(id, ["*"])).kind).toBe("surface");
  }, 120_000);

  test("P-link and P-replace: --replace refuses a stored null kind and moves the subject to a principal with no kind", async () => {
    const [nullKind, noKind] = [await storedPrincipal(null), await storedPrincipal()];
    // A named projection answers null for both; the full rows differ.
    for (const id of [nullKind, noKind]) expect(await readAgent(id, ["id", "kind"])).toEqual({ id, kind: null });
    expect(await readAgent(nullKind, ["*"])).toHaveProperty("kind", null);
    expect(await readAgent(noKind, ["*"])).not.toHaveProperty("kind");
    expectRefused(await run((deps) => linkPrincipalMapping({ ...params(nullKind), replace: true }, deps)), "principal_policy_invalid");
    const moved = await run((deps) => linkPrincipalMapping({ ...params(noKind), replace: true }, deps));
    expect(moved.result?.action).toBe("replaced");
    expect(activePrincipals(moved.after)).toEqual([noKind]);
  }, 120_000);

  test("P-enable: the identity-mapping step refuses a surface principal and maps one with no kind", async () => {
    const staging = mkdtempSync(join(tmpdir(), "flair-enable-kind-"));
    try {
      for (const kind of ["surface", undefined]) {
        const principal = await storedPrincipal(kind);
        // The unresolvable target's operations calls go to this test's own instance; the run stops before a restart.
        const r = await run((deps) => enableMcp({
          ...params(principal), instance: "https://enable-kind.invalid", fabric: true, idpClientId: "id", idpClientSecret: "client-secret",
          secretsMechanism: "env-file", secretsStagingPath: join(staging, "staged"),
        }, deps), ((_url: any, init?: any) => fetch(harper.opsURL, init)) as typeof fetch);
        const step = r.result?.steps.find((s) => s.step === "identity-mapping");
        expect(step?.ok, step?.detail).toBe(kind === undefined);
        expect(r.result?.failedStep).toBe(kind === undefined ? "secrets-provisioning" : "identity-mapping");
        if (kind === undefined) expect(activePrincipals(r.after)).toEqual([principal]);
        else expectRefused({ ...r, error: step!.detail.replace("unexpected error: ", "") }, "surface_principal_dormant");
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }, 120_000);

  test("P-cleanup: an existing link to a surface principal is reported, listed and unlinked, and not re-made", async () => {
    const id = await storedPrincipal("surface");
    await seedMapping(id);
    expect((await linkPrincipalMapping(params(id))).action).toBe("already-linked");
    expect((await listPrincipalMappings(params(id))).mappings).toHaveLength(1);
    expect((await unlinkPrincipalMapping(params(id))).revokedCredentialIds).toHaveLength(1);
    const before = await subjectCreds();
    const error = await linkPrincipalMapping(params(id)).then(() => "", (e: Error) => e.message);
    expectRefused({ error, before, after: await subjectCreds() }, "surface_principal_dormant");
  }, 120_000);
});
