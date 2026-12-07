// basic-gate-lookup-fault.test.ts — the auth gate's Basic paths on real Harper
// on an untagged credential-verification lookup fault or a failed Agent-row
// read, and what continues past the gate, over HTTP and on a WebSocket upgrade.
//
// Real Harper: booted from a private copy of the built component with one
// test-only resource file added (test/fixtures/basic-gate-lookup-fault/probe.js,
// composed by test/helpers/component-with-replay-probe.ts). Once armed, the
// probe makes the Agent read fail for one principal id and Harper's user lookup
// throw an untagged error for one username (recording each such call), and it
// serves a WebSocket target that sends one message when a connection reaches it.
//
// An untagged credential-verification lookup fault (Path 2) and a failed Agent-row
// read stop at the gate: over HTTP the gate answers the 500
// `agent_lookup_failed` refusal; on a WebSocket upgrade the connection closes
// 1011 with that refusal as its reason and the target is not reached, and for
// the user-lookup fault Harper's authentication layer makes no second lookup.
// These fixtures continue past the gate as anonymous, as before, and get Harper's
// own answer: the ordinary user with a wrong password, the inactive user (a real
// `active: false` user), and the `Basic %%%%` header, which atob cannot decode.
// The ordinary user, which has no super_user, also continues and reaches the
// WebSocket target.
//
// The unit side (each Basic path, both transports) is
// test/unit-isolated/basic-gate-lookup-fault.test.ts.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startHarper, stopHarper, HarperInstance, HARPER_STOP_BUDGET_MS } from "../helpers/harper-lifecycle";
import { componentWithReplayProbe, type ProbeComponent, type ProbeFiles } from "../helpers/component-with-replay-probe";

const PROBE: ProbeFiles = {
  source: join("test", "fixtures", "basic-gate-lookup-fault", "probe.js"),
  target: join("dist", "resources", "zz-basic-gate-lookup-fault.js"),
  out: "basic-gate-lookup-fault",
};

// Fixed in the probe: the Agent read fails for this id; the user lookup fails for this username.
const AGENT_FAULT_USER = "basic-gate-agent-fault";
const USER_FAULT_USER = "basic-gate-user-fault";
// A valid user whose role has no super_user permission.
const ORDINARY_USER = "basic-gate-ordinary";
// A real Harper user created with `active: false`.
const INACTIVE_USER = "basic-gate-inactive";
const PASS = "pw-basic-gate";

let harper: HarperInstance;
let composed: ProbeComponent | undefined;

function assertOwnInstance(h: HarperInstance): void {
  for (const url of [h.httpURL, h.opsURL]) {
    const u = new URL(url);
    expect(["127.0.0.1", "localhost"], url).toContain(u.hostname);
    expect(["9925", "9926"], `${url} must be this test's own Harper`).not.toContain(u.port);
  }
}

async function adminOp(h: HarperInstance, op: Record<string, any>): Promise<Response> {
  return fetch(h.opsURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${h.admin.username}:${h.admin.password}`),
    },
    body: JSON.stringify(op),
  });
}

const basic = (user: string, pass: string) => "Basic " + btoa(`${user}:${pass}`);
// atob refuses `%`; the permissive decoder the gate uses does not.
const ATOB_UNDECODABLE = "Basic %%%%";

/** Lines the probe recorded in <ROOTPATH>/basic-gate-lookup-fault/<name>. */
function probeLines(name: string): string[] {
  const file = join(harper.installDir, PROBE.out, name);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

interface WsOutcome { code: number; reason: string; messages: string[] }

/** Open a WebSocket to the probe's target with `authorization` and wait for it to close. */
function openWs(authorization: string): Promise<WsOutcome> {
  const url = harper.httpURL.replace(/^http/, "ws") + "/BasicGateWsTarget";
  return new Promise((resolve, reject) => {
    const messages: string[] = [];
    const ws = new WebSocket(url, { headers: { Authorization: authorization } } as any);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* already closed */ }
      reject(new Error(`the WebSocket to ${url} did not close within 15 s; messages: ${JSON.stringify(messages)}`));
    }, 15_000);
    ws.onmessage = (event) => { messages.push(String(event.data)); };
    ws.onclose = (event) => {
      clearTimeout(timer);
      resolve({ code: event.code, reason: event.reason, messages });
    };
  });
}

describe("Basic gate on real Harper: an untagged lookup fault stops at the gate; tagged rejections continue", () => {
  beforeAll(async () => {
    if (process.env.HARPER_HTTP_URL) throw new Error("basic-gate-lookup-fault requires an isolated Harper instance; unset HARPER_HTTP_URL");
    composed = componentWithReplayProbe({ probe: PROBE });
    harper = await startHarper({ cwd: composed.dir, harperBinDir: composed.sourceRoot });
    assertOwnInstance(harper);

    const superRole = "basic_gate_super";
    const ordinaryRole = "basic_gate_ordinary";
    for (const op of [
      { operation: "add_role", role: superRole, permission: { super_user: true } },
      { operation: "add_role", role: ordinaryRole, permission: { super_user: false } },
    ]) {
      const res = await adminOp(harper, op);
      expect([200, 409], `${op.operation} ${op.role} returned ${res.status}: ${await res.text()}`).toContain(res.status);
    }
    for (const [username, role] of [[AGENT_FAULT_USER, superRole], [USER_FAULT_USER, superRole], [ORDINARY_USER, ordinaryRole]]) {
      const res = await adminOp(harper, { operation: "add_user", username, password: PASS, role, active: true });
      expect([200, 409], `add_user ${username} returned ${res.status}: ${await res.text()}`).toContain(res.status);
    }
    const inactive = await adminOp(harper, { operation: "add_user", username: INACTIVE_USER, password: PASS, role: ordinaryRole, active: false });
    expect([200, 409], `add_user ${INACTIVE_USER} returned ${inactive.status}: ${await inactive.text()}`).toContain(inactive.status);

    const arm = await fetch(`${harper.httpURL}/BasicGateLookupFault`, {
      method: "POST",
      headers: { Authorization: basic(harper.admin.username, harper.admin.password) },
    });
    const armBody = await arm.json().catch(() => null);
    expect(arm.status, `arm returned ${arm.status}: ${JSON.stringify(armBody)}`).toBe(200);
    expect(armBody?.installed, "the probe could not install its lookup faults").toBe(true);
  }, 180_000);

  afterAll(async () => {
    if (harper) await stopHarper(harper);
    composed?.cleanup();
  }, HARPER_STOP_BUDGET_MS);

  test("a user lookup fault on a WebSocket upgrade must fail closed at the gate: one lookup, target not reached", async () => {
    const lookupsBefore = probeLines("user-lookups").length;
    const connectsBefore = probeLines("connects").length;
    const outcome = await openWs(basic(USER_FAULT_USER, PASS));
    // The gate made the only user lookup: Harper's authentication layer was not reached.
    expect(probeLines("user-lookups").slice(lookupsBefore), `close ${outcome.code} ${outcome.reason}`).toEqual(["ws"]);
    expect(probeLines("connects").length).toBe(connectsBefore);
    expect(outcome.messages).toEqual([]);
    expect(outcome.code, `close ${outcome.code} ${outcome.reason}`).toBe(1011);
    expect(outcome.reason).toContain("agent_lookup_failed");
  }, 30_000);

  test("an Agent read fault on a WebSocket upgrade must fail closed at the gate: target not reached", async () => {
    const connectsBefore = probeLines("connects").length;
    const outcome = await openWs(basic(AGENT_FAULT_USER, PASS));
    expect(probeLines("connects").length, `close ${outcome.code} ${outcome.reason}`).toBe(connectsBefore);
    expect(outcome.messages).toEqual([]);
    expect(outcome.code, `close ${outcome.code} ${outcome.reason}`).toBe(1011);
    expect(outcome.reason).toContain("agent_lookup_failed");
  }, 30_000);

  test("a user lookup fault over HTTP returns the 500 refusal from the gate", async () => {
    const lookupsBefore = probeLines("user-lookups").length;
    const res = await fetch(`${harper.httpURL}/Agent`, { headers: { Authorization: basic(USER_FAULT_USER, PASS) } });
    const body = await res.json().catch(() => null);
    expect(res.status, `got ${res.status}: ${JSON.stringify(body)}`).toBe(500);
    expect(body?.error).toBe("agent_lookup_failed");
    expect(probeLines("user-lookups").slice(lookupsBefore)).toEqual(["http"]);
  }, 30_000);

  test("an Agent read fault over HTTP still returns the 500 refusal", async () => {
    const res = await fetch(`${harper.httpURL}/Agent`, { headers: { Authorization: basic(AGENT_FAULT_USER, PASS) } });
    const body = await res.json().catch(() => null);
    expect(res.status, `got ${res.status}: ${JSON.stringify(body)}`).toBe(500);
    expect(body?.error).toBe("agent_lookup_failed");
  }, 30_000);

  test("the ordinary user, without super_user, continues past the gate and reaches the WebSocket target", async () => {
    const outcome = await openWs(basic(ORDINARY_USER, PASS));
    expect(outcome.messages.length, `close ${outcome.code} ${outcome.reason}`).toBe(1);
    expect(JSON.parse(outcome.messages[0])).toEqual({ reached: true });
  }, 30_000);

  for (const [label, authorization] of [
    ["the ordinary user with a wrong password (Harper's tagged rejection)", basic(ORDINARY_USER, "wrong-pw")],
    ["the inactive user (Harper's tagged rejection)", basic(INACTIVE_USER, PASS)],
    ["the Basic %%%% header, which atob cannot decode", ATOB_UNDECODABLE],
  ] as const) {
    test(`${label} continues past the gate as anonymous: Harper's own authentication answers on both transports`, async () => {
      const outcome = await openWs(authorization);
      expect(outcome.reason, `close ${outcome.code} ${outcome.reason}`).not.toContain("agent_lookup_failed");
      expect(outcome.code, `close ${outcome.code} ${outcome.reason}`).toBe(3000);
      expect(outcome.messages).toEqual([]);
      const res = await fetch(`${harper.httpURL}/Agent`, { headers: { Authorization: authorization } });
      const text = await res.text();
      expect(text, `got ${res.status}: ${text}`).not.toContain("agent_lookup_failed");
      expect(res.status, `got ${res.status}: ${text}`).toBe(401);
    }, 30_000);
  }
});
