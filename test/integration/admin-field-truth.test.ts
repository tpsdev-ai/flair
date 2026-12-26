// admin-field-truth.test.ts — flair#941.
//
// The Agent record carries TWO fields that both read as "is this principal an
// administrator": `role` (admin when === "admin") and `admin: Boolean`. Before
// this change they were consulted by DIFFERENT consumers:
//
//   - resources/agent-auth.ts's isAdmin() — the ONE gate behind allowAdmin() —
//     read `role` and ignored `admin` entirely.
//   - resources/mcp-handler.ts's isAgentAdmin() read BOTH (OR-combined).
//   - every reporter (flair principal show/list, the admin dashboard) and every
//     writer except AgentSeed used `admin`.
//
// So `flair principal add --admin` wrote a field the gate never reads, and the
// dashboard printed "admin: yes" for a principal allowAdmin() rejects. These
// tests pin the three properties that make that unrepresentable:
//
//   1. POST /AgentSeed on creation, and an ordinary PATCH of an Agent that names one of
//      the fields, reconcile the two (in an administrator's PATCH `role` decides, flair#3607),
//   2. a non-admin can no longer grant itself admin by writing either field,
//   3. a privilege change is effective on the agent's next request.
//
// MODEL: test/integration/gate4-authgate.test.ts (the admin-vs-non-admin agent
// seeding + Ed25519 signing pattern for allowAdmin-gated resources).
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import nacl from "tweetnacl";
import { randomUUID } from "node:crypto";
import { startHarper, stopHarper, HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";

interface TestAgent { id: string; publicKey: string; secretKey: Uint8Array; }

function mkAgent(id: string): TestAgent {
  const kp = nacl.sign.keyPair();
  return { id, publicKey: Buffer.from(kp.publicKey).toString("base64"), secretKey: kp.secretKey };
}

function ed25519Header(agent: TestAgent, method: string, path: string): string {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const payload = `${agent.id}:${ts}:${nonce}:${method}:${path}`;
  const sig = nacl.sign.detached(new TextEncoder().encode(payload), agent.secretKey);
  return `TPS-Ed25519 ${agent.id}:${ts}:${nonce}:${Buffer.from(sig).toString("base64")}`;
}

async function adminOp(harper: HarperInstance, op: Record<string, any>): Promise<Response> {
  return fetch(harper.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${harper.admin.username}:${harper.admin.password}`),
    },
    body: JSON.stringify(op),
  });
}

/** Read a record straight out of the table, bypassing every resource gate. */
async function rawAgent(harper: HarperInstance, id: string): Promise<any> {
  const res = await adminOp(harper, {
    operation: "search_by_id", database: "flair", table: "Agent",
    ids: [id], get_attributes: ["id", "role", "admin", "defaultTrustTier"],
  });
  const rows = await res.json();
  return Array.isArray(rows) ? rows[0] : null;
}

/** Operator REST: verified Harper administrator Basic, not an Ed25519 agent key. */
function operatorAuth(instance: HarperInstance): string {
  return "Basic " + btoa(`${instance.admin.username}:${instance.admin.password}`);
}

/** ADMIN-ONLY probe: FederationInstance.allowRead() is allowAdmin(). */
const ADMIN_ONLY_PATH = "/FederationInstance";

async function probeAdminOnly(harper: HarperInstance, agent: TestAgent): Promise<number> {
  const res = await fetch(`${harper.httpURL}${ADMIN_ONLY_PATH}`, {
    headers: { Authorization: ed25519Header(agent, "GET", ADMIN_ONLY_PATH) },
  });
  return res.status;
}

let harper: HarperInstance;

// role:"admin" — a legitimately-admin principal. THE POSITIVE CONTROL.
const roleAdmin = mkAgent("aft-role-admin");
// admin:true with no admin role — the record `flair principal add --admin`
// used to produce. Never had gate admin; must still not have it.
const boolOnly = mkAgent("aft-bool-only");
// an ordinary non-admin, used for the self-promotion probes.
const plain = mkAgent("aft-plain");

describe("flair#941 — one meaning, one answer, on every surface", () => {
  beforeAll(async () => {
    harper = await startHarper();

    const seed = async (rec: Record<string, any>) => {
      const res = await adminOp(harper, {
        operation: "insert", database: "flair", table: "Agent", records: [rec],
      });
      expect(res.status, `seed ${rec.id} returned ${res.status}: ${await res.text()}`).toBe(200);
    };

    const now = new Date().toISOString();
    await seed({ id: roleAdmin.id, name: roleAdmin.id, role: "admin", admin: true, publicKey: roleAdmin.publicKey, createdAt: now });
    await seed({ id: boolOnly.id, name: boolOnly.id, admin: true, publicKey: boolOnly.publicKey, createdAt: now });
    await seed({ id: plain.id, name: plain.id, role: "agent", admin: false, publicKey: plain.publicKey, createdAt: now });
  }, 180_000);

  afterAll(async () => { if (harper) await stopHarper(harper); }, HARPER_STOP_BUDGET_MS);

  // ── POSITIVE CONTROL ──────────────────────────────────────────────────────
  // Without this, every "denied" assertion below would also pass if the change
  // had simply broken admin outright.
  describe("positive control", () => {
    test("a legitimately-admin principal (role:\"admin\") still passes the admin gate", async () => {
      const status = await probeAdminOnly(harper, roleAdmin);
      expect(status, `admin GET ${ADMIN_ONLY_PATH} returned ${status}, expected 200`).toBe(200);
    }, 30_000);
  });

  // ── The two fields can no longer disagree about an existing record ────────
  describe("the stored record cannot express a contradiction", () => {
    test("a principal carrying ONLY admin:true is not an admin on the gate (unchanged)", async () => {
      const status = await probeAdminOnly(harper, boolOnly);
      expect(status, `admin:true-only GET ${ADMIN_ONLY_PATH} returned ${status}, expected 403`).toBe(403);
    }, 30_000);

    // AgentSeed is the ONE product path that has ever written role:"admin", and
    // it writes the raw table, so the Agent resource's reconciliation does not
    // cover it. Seeding an admin here used to produce exactly the record this
    // issue is about: an administrator that every reporter displays as an
    // ordinary agent. Seed with operator Basic — an admin-agent Ed25519 key
    // is correctly 403 now; this case cares about the STORED role/admin pair.
    test("seeding an admin principal writes BOTH fields — the record cannot lie to either reader", async () => {
      const id = `aft-seed-admin-${randomUUID().slice(0, 8)}`;
      const path = "/AgentSeed";
      const res = await fetch(`${harper.httpURL}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: operatorAuth(harper),
        },
        body: JSON.stringify({ agentId: id, role: "admin" }),
      });
      expect(res.status, `operator POST /AgentSeed returned ${res.status}: ${await res.text()}`).toBeLessThan(300);

      const rec = await rawAgent(harper, id);
      expect(rec, `no Agent record written for ${id}`).toBeTruthy();
      // BOTH, or the record is a lie to one of its two readers.
      expect(rec.role).toBe("admin");
      expect(rec.admin).toBe(true);
    }, 30_000);

    test("seeding an ordinary principal leaves both fields non-admin, and preserves a free-text role", async () => {
      const id = `aft-seed-plain-${randomUUID().slice(0, 8)}`;
      const path = "/AgentSeed";
      const res = await fetch(`${harper.httpURL}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: operatorAuth(harper),
        },
        body: JSON.stringify({ agentId: id, role: "researcher" }),
      });
      expect(res.status, `operator POST /AgentSeed returned ${res.status}`).toBeLessThan(300);

      const rec = await rawAgent(harper, id);
      expect(rec.admin).toBe(false);
      expect(rec.role).toBe("researcher"); // a human label is not an authority value
    }, 30_000);
  });

  // ── A principal's admin status is admin-only to change ───────────────────
  // The per-record rules for this table were written in put(), and Harper routes
  // PATCH to update(), which had no override — so allowUpdate()=allowVerified
  // was the only check a PATCH ever met. Both verbs now share one authorization
  // helper.
  describe("changing admin status is refused for a non-admin", () => {
    test("a non-admin patching role:\"admin\" onto its OWN record is refused, and the record is unchanged", async () => {
      const path = `/Agent/${plain.id}`;
      const res = await fetch(`${harper.httpURL}${path}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: ed25519Header(plain, "PATCH", path),
        },
        body: JSON.stringify({ role: "admin" }),
      });
      expect(res.status, `self-promote via role returned ${res.status}, expected 403`).toBe(403);

      const rec = await rawAgent(harper, plain.id);
      expect(rec.role, "role was persisted despite the refusal").not.toBe("admin");
      expect(await probeAdminOnly(harper, plain)).toBe(403);
    }, 30_000);

    test("a non-admin patching admin:true onto its OWN record is refused, and the record is unchanged", async () => {
      const path = `/Agent/${plain.id}`;
      const res = await fetch(`${harper.httpURL}${path}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: ed25519Header(plain, "PATCH", path),
        },
        body: JSON.stringify({ admin: true }),
      });
      expect(res.status, `self-promote via admin returned ${res.status}, expected 403`).toBe(403);

      const rec = await rawAgent(harper, plain.id);
      expect(rec.admin, "admin was persisted despite the refusal").not.toBe(true);
      expect(rec.role).not.toBe("admin");
    }, 30_000);

    test("a non-admin patching ANOTHER principal's record is refused", async () => {
      const path = `/Agent/${roleAdmin.id}`;
      const res = await fetch(`${harper.httpURL}${path}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: ed25519Header(plain, "PATCH", path),
        },
        body: JSON.stringify({ runtime: "tampered" }),
      });
      expect(res.status, `cross-principal patch returned ${res.status}, expected 403`).toBe(403);
    }, 30_000);

    test("a non-admin may still patch its own record's ordinary fields", async () => {
      const path = `/Agent/${plain.id}`;
      const res = await fetch(`${harper.httpURL}${path}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: ed25519Header(plain, "PATCH", path),
        },
        body: JSON.stringify({ runtime: "headless" }),
      });
      expect(res.status, `benign self-update returned ${res.status}: ${await res.text()}`).toBeLessThan(300);
    }, 30_000);
  });

  // ── The privilege change is effective immediately ────────────────────────
  // The admin decision for a signed request reads the Agent row its signature
  // is verified against, so a promotion applies to the agent's next request.
  describe("a privilege change takes effect on the next request", () => {
    test("an agent promoted through the resource is an admin on its very next request", async () => {
      const fresh = mkAgent(`aft-promoted-${randomUUID().slice(0, 8)}`);
      const now = new Date().toISOString();
      const seedRes = await adminOp(harper, {
        operation: "insert", database: "flair", table: "Agent",
        records: [{ id: fresh.id, name: fresh.id, role: "agent", admin: false, publicKey: fresh.publicKey, createdAt: now }],
      });
      expect(seedRes.status).toBe(200);

      // A verdict that predates the promotion.
      expect(await probeAdminOnly(harper, fresh)).toBe(403);

      const path = `/Agent/${fresh.id}`;
      const promote = await fetch(`${harper.httpURL}${path}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: ed25519Header(roleAdmin, "PATCH", path),
        },
        // Granted through the Boolean — the field an operator reaches for. It
        // carries the record into the authority field, so this actually grants.
        body: JSON.stringify({ admin: true }),
      });
      expect(promote.status, `admin promote returned ${promote.status}: ${await promote.text()}`).toBeLessThan(300);

      // No sleep: the next request is decided from the promoted row.
      const status = await probeAdminOnly(harper, fresh);
      expect(status, `promoted agent got ${status}, expected 200 immediately`).toBe(200);
    }, 60_000);
  });

  // ── An administrator's PATCH: `role` decides, `admin` follows (flair#3607) ─
  describe("an administrator's PATCH with role or admin", () => {
    const seeded = async (name: string, role: string, admin: boolean): Promise<TestAgent> => {
      const agent = mkAgent(`aft-patch-${name}-${randomUUID().slice(0, 8)}`);
      const res = await adminOp(harper, {
        operation: "insert", database: "flair", table: "Agent",
        records: [{ id: agent.id, name: agent.id, role, admin, runtime: "stored", publicKey: agent.publicKey, createdAt: new Date().toISOString() }],
      });
      expect(res.status).toBe(200);
      return agent;
    };
    const patch = async (signer: TestAgent, id: string, body: Record<string, unknown>): Promise<{ status: number; text: string }> => {
      const path = `/Agent/${id}`;
      const res = await fetch(`${harper.httpURL}${path}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: ed25519Header(signer, "PATCH", path) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      return { status: res.status, text: await res.text() };
    };
    const wholeRow = async (id: string): Promise<any> => (await (await adminOp(harper, {
      operation: "search_by_id", database: "flair", table: "Agent", ids: [id], get_attributes: ["*"],
    })).json())[0];

    test("another role alone ends the administrator state, on another record and on its own", async () => {
      for (const own of [false, true]) {
        const agent = await seeded("role", "admin", true);
        expect(await probeAdminOnly(harper, agent)).toBe(200);
        const res = await patch(own ? agent : roleAdmin, agent.id, { role: "researcher", runtime: "patched" });
        expect(res.status, res.text).toBe(204);
        expect(await wholeRow(agent.id)).toMatchObject({ role: "researcher", admin: false, runtime: "patched" });
        expect(await probeAdminOnly(harper, agent)).toBe(403);
      }
    }, 30_000);

    test("admin: false alone on an administrator is refused 400 and stores nothing", async () => {
      const agent = await seeded("admin", "admin", true);
      const before = await wholeRow(agent.id);
      const res = await patch(roleAdmin, agent.id, { admin: false, runtime: "patched" });
      expect(res.status, res.text).toBe(400);
      expect(JSON.parse(res.text)).toEqual({ error: "agent_role_mismatch", message: expect.stringContaining("send the `role`") });
      expect(await wholeRow(agent.id)).toEqual(before);
      expect(await probeAdminOnly(harper, agent)).toBe(200);
    }, 30_000);

    test("a role and an admin that contradict each other are refused 400 and store nothing", async () => {
      for (const [role, admin, gate] of [["admin", true, 200], ["agent", false, 403]] as const) {
        const agent = await seeded("both", role, admin);
        const before = await wholeRow(agent.id);
        for (const body of [{ role: "admin", admin: false }, { role: "agent", admin: true }]) {
          const res = await patch(roleAdmin, agent.id, { ...body, runtime: "patched" });
          expect(res.status, res.text).toBe(400);
          expect(JSON.parse(res.text).error).toBe("agent_role_mismatch");
        }
        expect(await wholeRow(agent.id)).toEqual(before);
        expect(await probeAdminOnly(harper, agent)).toBe(gate);
      }
    }, 30_000);

    test("fields that agree, and admin: true or role \"admin\" alone, store both", async () => {
      const agent = await seeded("agree", "agent", false);
      for (const [body, role, admin, gate] of [
        [{ role: "admin", admin: true }, "admin", true, 200],
        [{ role: "agent", admin: false }, "agent", false, 403],
        [{ admin: true }, "admin", true, 200],
        [{ role: "agent" }, "agent", false, 403],
        [{ role: "admin" }, "admin", true, 200],
      ] as const) {
        const res = await patch(roleAdmin, agent.id, body);
        expect(res.status, res.text).toBe(204);
        expect(await wholeRow(agent.id)).toMatchObject({ role, admin });
        expect(await probeAdminOnly(harper, agent)).toBe(gate);
      }
    }, 30_000);

    test("an agent that is no administrator may change its label, and not its administrator state", async () => {
      const agent = await seeded("own", "agent", false);
      for (const [body, status, role] of [
        [{ role: "researcher" }, 204, "researcher"],
        [{ admin: false }, 204, "researcher"],
        [{ role: "agent", admin: true }, 403, "researcher"],
        [{ role: "admin", admin: false }, 403, "researcher"],
        [{ role: "agent", admin: false }, 204, "agent"],
      ] as const) {
        const res = await patch(agent, agent.id, body);
        expect(res.status, res.text).toBe(status);
        expect(await wholeRow(agent.id)).toMatchObject({ role, admin: false });
      }
      expect(await probeAdminOnly(harper, agent)).toBe(403);
    }, 30_000);
  });

  // ── The public roster does not disclose administrator status ─────────────
  // Presence.allowRead() is `true` and `role` is in ROSTER_ALLOWLIST, so making
  // `role` the stored authority would otherwise publish admin status to
  // unauthenticated readers.
  describe("public presence roster", () => {
    test("an admin principal appears on the public roster but its admin status is not disclosed", async () => {
      // Seed presence for BOTH principals so the assertion is not vacuous: the
      // roster must actually contain the admin before "it does not say admin"
      // means anything.
      const seedPresence = await adminOp(harper, {
        operation: "insert", database: "flair", table: "Presence",
        records: [
          { agentId: roleAdmin.id, lastHeartbeatAt: Date.now(), activity: "planning" },
          { agentId: plain.id, lastHeartbeatAt: Date.now(), activity: "coding" },
        ],
      });
      expect(seedPresence.status, `Presence seed returned ${seedPresence.status}`).toBe(200);

      // flair#1880: GET /Presence requires a verified reader by default, so
      // this read uses the harness's Harper admin credential (Basic) — a
      // verified reader. The assertion needs no gated field (it checks the
      // roster's `role` presentation), so an admin read is sufficient and no
      // PRESENCE_PUBLIC_ROSTER opt-in is set.
      const res = await fetch(`${harper.httpURL}/Presence`, {
        headers: { Authorization: operatorAuth(harper) },
      });
      expect(res.status).toBe(200);
      const body = await res.text();

      // Positive control for THIS assertion — the roster is populated and the
      // admin principal is on it.
      expect(body.includes(roleAdmin.id), "roster did not contain the admin principal — assertion would be vacuous").toBe(true);
      // ...and it is presented as an ordinary agent.
      expect(body.includes("\"role\":\"admin\""), "public roster disclosed admin status").toBe(false);
    }, 30_000);
  });
});
