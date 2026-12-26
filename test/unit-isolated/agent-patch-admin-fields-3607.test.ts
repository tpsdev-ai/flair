/**
 * agent-patch-admin-fields-3607.test.ts — `PATCH /Agent/<id>` with `role` and `admin` (flair#3607): ten bodies by an
 * administrator, by an in-process caller and by an agent on its own record. The real Agent.patch() on a table stub; the
 * cases on a real Harper are in test/integration/admin-field-truth.test.ts and agent-verb-lock-3489.test.ts.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { agentVerbDouble } from "../helpers/agent-verb-double";

const store = new Map<string, any>();
let verb: ReturnType<typeof agentVerbDouble>;
/** The row read before the key, when it differs from the one under it. */
let early: any;
class StubAgentTable {
  static attributes: unknown[] = [];
  validate() {}
  static primaryStore: any;
  static async get(id: string) { return store.get(id) ?? null; }
  async get() { return early ?? store.get("a1") ?? null; }
  async patch(content: any) {
    verb.stage("a1", { ...(store.get("a1") ?? {}), ...content });
    return { status: 204 };
  }
}
mock.module("harper", () => ({
  server: { http: () => {}, getUser: async () => null },
  databases: { flair: { Agent: StubAgentTable, Instance: { search: async function* () { yield { id: "inst-local" }; } } } },
  Resource: class {},
}));
const { Agent } = await import("../../resources/Agent.ts");

// Cleared, so that no case depends on it.
const configured = process.env.FLAIR_ADMIN_AGENTS;
beforeAll(() => { delete process.env.FLAIR_ADMIN_AGENTS; });
afterAll(() => { if (configured !== undefined) process.env.FLAIR_ADMIN_AGENTS = configured; });

type Row = [role: string | null, admin: boolean, status?: string] | null;
const ADMINISTRATOR: Row = ["admin", true];
const AGENT: Row = ["agent", false];
const STALE: Row = ["admin", false];
const LABEL: Row = ["researcher", true];
const row = (fields: Row) => fields && { id: "a1", kind: "agent", role: fields[0], admin: fields[1], status: fields[2] ?? "active" };

/** The answer and the row afterwards, as `204 agent/false`. `before` is the row read before the key. */
async function patch(caller: "administrator" | "in process" | "own" | "own, administrator", stored: Row, body: Record<string, unknown>, before: Row = stored) {
  store.clear();
  early = row(before);
  if (stored) store.set("a1", row(stored));
  verb = agentVerbDouble(store);
  StubAgentTable.primaryStore = verb.store;
  (globalThis as any).transaction = verb.transaction;
  const own = caller.startsWith("own");
  const context = caller === "in process" ? {} : { request: { tpsAgent: own ? "a1" : "boss", tpsAgentIsAdmin: caller !== "own", ...(own && { tpsAgentAdminFromVerifiedRow: true }) } };
  const resource: any = new (Agent as any)();
  resource.getId = () => "a1";
  resource.getContext = () => context;
  const res = await resource.patch({ ...body });
  const after = store.get("a1");
  return { res, text: `${res.status} ${after ? `${after.role ?? "none"}/${after.admin}` : "no row"}` };
}

const BODIES: Record<string, unknown>[] = [
  { role: "admin" }, { admin: true }, { role: "admin", admin: true },
  { role: "agent" }, { role: null }, { role: "agent", admin: false },
  { admin: false }, { admin: null },
  { role: "admin", admin: false }, { role: "agent", admin: true },
];
const [A, G, N] = ["204 admin/true", "204 agent/false", "204 none/false"];

describe("an administrator's PATCH: `role` decides and `admin` follows", () => {
  const table: [string, Row, string[]][] = [
    ["an administrator", ADMINISTRATOR, [A, A, A, G, N, G, "400 admin/true", "400 admin/true", "400 admin/true", "400 admin/true"]],
    ["no administrator", AGENT, [A, A, A, G, N, G, G, G, "400 agent/false", "400 agent/false"]],
    ["the admin role with admin: false", STALE, [A, A, A, G, N, G, "400 admin/false", "400 admin/false", "400 admin/false", "400 admin/false"]],
    ["another role with admin: true", LABEL, [A, A, A, G, N, G, "204 researcher/false", "204 researcher/false", "400 researcher/true", "400 researcher/true"]],
    ["no row", null, [A, A, A, G, N, G, N, N, "400 no row", "400 no row"]],
  ];
  test.each(table)("on %s", async (_name, stored, expected) => {
    for (const [i, body] of BODIES.entries()) {
      for (const caller of ["administrator", "in process"] as const) expect((await patch(caller, stored, body)).text, `${caller}: ${JSON.stringify(body)}`).toBe(expected[i]);
      if (stored === ADMINISTRATOR) expect((await patch("own, administrator", stored, body)).text, `own: ${JSON.stringify(body)}`).toBe(expected[i]);
    }
  });

  test("the refusal names the field to send", async () => {
    const { res } = await patch("administrator", ADMINISTRATOR, { admin: false });
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({
      error: "agent_role_mismatch",
      message: "`admin` does not fit the `role` this PATCH would leave; send the `role` the record should have, without `admin`",
    });
  });

  test("an undefined role leaves the stored one, and an undefined admin is not compared", async () => {
    expect((await patch("administrator", ADMINISTRATOR, { role: undefined })).text).toBe(A);
    expect((await patch("administrator", ADMINISTRATOR, { role: "agent", admin: undefined })).text).toBe(G);
    expect((await patch("in process", AGENT, { role: "admin", admin: undefined })).text).toBe(A);
  });

  test("is decided on the row read under the key", async () => {
    expect((await patch("administrator", ADMINISTRATOR, { admin: false }, AGENT)).text).toBe("400 admin/true");
    expect((await patch("administrator", AGENT, { admin: false }, ADMINISTRATOR)).text).toBe(G);
    expect((await patch("administrator", LABEL, { admin: false }, AGENT)).text).toBe("204 researcher/false");
  });
});

describe("an agent's PATCH of its own record", () => {
  const F = (text: string) => `403 ${text}`;
  const table: [string, Row, Row, string[]][] = [
    ["", AGENT, AGENT, [F("agent/false"), F("agent/false"), F("agent/false"), G, N, G, G, G, F("agent/false"), F("agent/false")]],
    [", with admin: true beside another role", LABEL, LABEL, [
      F("researcher/true"), F("researcher/true"), F("researcher/true"), F("researcher/true"), F("researcher/true"),
      G, "204 researcher/false", "204 researcher/false", F("researcher/true"), F("researcher/true")]],
    [" that waited while an administrator promoted it", AGENT, ADMINISTRATOR, [
      F("admin/true"), F("admin/true"), F("admin/true"), A, A, F("admin/true"), A, A, F("admin/true"), F("admin/true")]],
    [" that waited while its role became admin", AGENT, STALE, [
      F("admin/false"), F("admin/false"), F("admin/false"), F("admin/false"), F("admin/false"), F("admin/false"), A, A, F("admin/false"), F("admin/false")]],
  ];
  test.each(table)("answers and stores%s", async (_name, before, stored, expected) => {
    for (const [i, body] of BODIES.entries()) expect((await patch("own", stored, body, before)).text, JSON.stringify(body)).toBe(expected[i]);
  });

  test.each([
    ["lost the admin role", AGENT, [F("agent/false"), F("agent/false"), F("agent/false"), G, N, G, G, G, F("agent/false"), F("agent/false")]],
    ["was deactivated", ["admin", true, "deactivated"], [A, A, A, A, A, F("admin/true"), A, A, A, A]],
  ] as [string, Row, string[]][])("answers and stores as an agent's when an administrator %s while it waited", async (_name, stored, expected) => {
    for (const [i, body] of BODIES.entries()) expect((await patch("own, administrator", stored, body, ADMINISTRATOR)).text, JSON.stringify(body)).toBe(expected[i]);
  });
});
