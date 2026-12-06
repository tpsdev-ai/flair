// basic-gate-lookup-fault.test.ts — the auth gate's Basic paths when a
// credential lookup fails, over HTTP and on a WebSocket upgrade.
//
// A lookup that FAILS (a getUser error without Harper's credential-rejection
// tag, or an Agent-row read error) stops at the gate: the 500
// `agent_lookup_failed` refusal is returned over HTTP and thrown on a WebSocket
// upgrade, and the next layer is not called. What continues past the gate is
// unchanged: a tagged rejection, a user without super_user, a pair-bootstrap
// user (admitted on /FederationPair, anonymous elsewhere), a deactivated
// principal, a credential atob cannot decode.
//
// Lives in test/unit-isolated/ because mock.module is process-global: this file
// mocks `harper` with a getUser that THROWS on demand, so it must not race a
// sibling file's harper mock. The real-Harper side is
// test/integration/basic-gate-lookup-fault.test.ts.

import { mock, describe, it, expect, beforeEach, afterEach } from "bun:test";

// ─── harper mock ─────────────────────────────────────────────────────────────

// The same tag mechanism as harper/security/credentialRejection.ts: a
// module-private symbol set, non-enumerable, by the exported marker.
const CREDENTIAL_REJECTION = Symbol("harper.credentialRejection");
function markCredentialRejection<E extends object>(error: E): E {
  Object.defineProperty(error, CREDENTIAL_REJECTION, {
    value: true, enumerable: false, configurable: true, writable: false,
  });
  return error;
}
const tagged = (message: string) => markCredentialRejection(new Error(message));

const agentStore = new Map<string, any>();
const failAgentIds = new Set<string>();
const middlewareCapture = { value: null as any };
// getUser's answer for the current test, called with (username, password, call#).
let getUserImpl: (user: string, pass: string | null, call: number) => any = () => {
  throw tagged("Login failed");
};
let getUserCalls = 0;

mock.module("harper", () => ({
  databases: {
    flair: {
      Agent: {
        get: async (id: string) => {
          if (failAgentIds.has(id)) throw new Error("injected Agent read failure");
          return agentStore.get(id) ?? null;
        },
        search: async function* () {},
      },
    },
  },
  server: {
    getUser: async (user: string, pass: string | null) => getUserImpl(user, pass, ++getUserCalls),
    http: (fn: any) => { middlewareCapture.value = fn; },
  },
  markCredentialRejection,
  Resource: class {},
}));

await import("../../resources/auth-middleware.ts");
const gate = middlewareCapture.value;

// ─── fixtures ────────────────────────────────────────────────────────────────

const basic = (user: string, pass: string) => "Basic " + btoa(`${user}:${pass}`);
const superUser = (username: string) => ({ username, role: { permission: { super_user: true } } });
const ordinaryUser = (username: string) => ({ username, role: { permission: {} } });
const pairUser = (username: string) => ({ username, active: true, role: { role: "flair_pair_initiator", permission: {} } });
const activeAgent = (id: string) => ({ id, status: "active" });

type Transport = "http" | "ws";
const TRANSPORTS: Transport[] = ["http", "ws"];

function makeRequest(opts: { authorization: string; url?: string; transport: Transport; user?: any }) {
  const headers = new Map<string, string>([["host", "localhost"], ["authorization", opts.authorization]]);
  const request: Record<string, any> = {
    url: opts.url ?? "/Memory",
    method: "GET",
    headers: {
      get: (name: string) => headers.get(name.toLowerCase()) ?? null,
      set: (name: string, value: string) => { headers.set(name.toLowerCase(), value); },
      asObject: {},
    },
    user: opts.user,
  };
  if (opts.transport === "ws") request.isWebSocket = true;
  return request;
}

let nextCalls = 0;
const nextLayer = (_req: any) => { nextCalls++; return new Response("ok", { status: 200 }); };

/** Run the gate; a thrown refusal is returned as `thrown`, a returned Response as `response`. */
async function runGate(request: any): Promise<{ thrown?: any; response?: Response }> {
  try {
    return { response: await gate(request, nextLayer) };
  } catch (thrown) {
    return { thrown };
  }
}

const savedAdminPass = { hdb: process.env.HDB_ADMIN_PASSWORD, flair: process.env.FLAIR_ADMIN_PASSWORD, token: process.env.FLAIR_ADMIN_TOKEN };

beforeEach(() => {
  agentStore.clear();
  failAgentIds.clear();
  getUserCalls = 0;
  nextCalls = 0;
  getUserImpl = () => { throw tagged("Login failed"); };
  delete process.env.HDB_ADMIN_PASSWORD;
  delete process.env.FLAIR_ADMIN_PASSWORD;
  delete process.env.FLAIR_ADMIN_TOKEN;
});

afterEach(() => {
  for (const [name, value] of [["HDB_ADMIN_PASSWORD", savedAdminPass.hdb], ["FLAIR_ADMIN_PASSWORD", savedAdminPass.flair], ["FLAIR_ADMIN_TOKEN", savedAdminPass.token]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** The gate refused on a WebSocket upgrade: it threw the named refusal and called no next layer. */
function expectThrownRefusal(outcome: { thrown?: any; response?: Response }, request: any) {
  expect(nextCalls, "the next layer must not be reached").toBe(0);
  expect(outcome.response, "the refusal must be thrown on a WebSocket upgrade, not returned").toBeUndefined();
  expect(outcome.thrown?.statusCode).toBe(500);
  expect(String(outcome.thrown?.message)).toContain("agent_lookup_failed");
  expect(request.tpsAnonymous).toBeUndefined();
  expect(request.tpsAgent).toBeUndefined();
}

/** The gate refused over HTTP: it returned the named 500 and called no next layer. */
async function expectReturnedRefusal(outcome: { thrown?: any; response?: Response }, request: any) {
  expect(nextCalls, "the next layer must not be reached").toBe(0);
  expect(outcome.thrown, "the refusal must be returned over HTTP, not thrown").toBeUndefined();
  expect(outcome.response?.status).toBe(500);
  expect(await outcome.response!.json()).toMatchObject({ error: "agent_lookup_failed" });
  expect(request.tpsAnonymous).toBeUndefined();
  expect(request.tpsAgent).toBeUndefined();
}

/** The gate passed the request on as anonymous, once. */
function expectAnonymousContinue(outcome: { thrown?: any; response?: Response }, request: any) {
  expect(outcome.thrown).toBeUndefined();
  expect(outcome.response?.status).toBe(200);
  expect(nextCalls).toBe(1);
  expect(request.tpsAnonymous).toBe(true);
  expect(request.tpsAgent).toBeUndefined();
}

// ─── a failed user lookup (getUser) ──────────────────────────────────────────

describe("Basic gate: a failed user lookup", () => {
  it("Path 2 user lookup fault on a WebSocket upgrade must fail closed at the gate", async () => {
    getUserImpl = () => { throw new Error("user store read failed"); };
    const request = makeRequest({ authorization: basic("user-a", "pw-a"), transport: "ws" });
    expectThrownRefusal(await runGate(request), request);
  });

  it("pair-bootstrap user lookup fault on /FederationPair on a WebSocket upgrade must fail closed at the gate", async () => {
    // The first lookup (Path 2) answers; the pair path's own lookup fails.
    getUserImpl = (user, _pass, call) => {
      if (call === 1) return pairUser(user);
      throw new Error("user store read failed");
    };
    const request = makeRequest({ authorization: basic("pair-bootstrap-a1", "pw-p"), url: "/FederationPair", transport: "ws" });
    expectThrownRefusal(await runGate(request), request);
    expect(getUserCalls).toBe(2);
  });

  it("Path 2 user lookup fault over HTTP returns the 500 refusal", async () => {
    getUserImpl = () => { throw new Error("user store read failed"); };
    const request = makeRequest({ authorization: basic("user-a", "pw-a"), transport: "http" });
    await expectReturnedRefusal(await runGate(request), request);
  });

  it("pair-bootstrap user lookup fault on /FederationPair over HTTP returns the 500 refusal", async () => {
    getUserImpl = (user, _pass, call) => {
      if (call === 1) return pairUser(user);
      throw new Error("user store read failed");
    };
    const request = makeRequest({ authorization: basic("pair-bootstrap-a1", "pw-p"), url: "/FederationPair", transport: "http" });
    await expectReturnedRefusal(await runGate(request), request);
  });

  it("a 4xx error without Harper's tag is a failed lookup, not a rejection", async () => {
    getUserImpl = () => { throw Object.assign(new Error("Login failed"), { statusCode: 401 }); };
    const request = makeRequest({ authorization: basic("user-a", "pw-a"), transport: "ws" });
    expectThrownRefusal(await runGate(request), request);
  });
});

// ─── a failed Agent-row read ─────────────────────────────────────────────────

describe("Basic gate: a failed Agent-row read", () => {
  it("Path 2 (super_user) Agent-row read fault on a WebSocket upgrade must fail closed at the gate", async () => {
    getUserImpl = (user) => superUser(user);
    failAgentIds.add("super-a");
    const request = makeRequest({ authorization: basic("super-a", "pw-s"), transport: "ws" });
    expectThrownRefusal(await runGate(request), request);
  });

  it("Path 1 (admin password) Agent-row read fault on a WebSocket upgrade must fail closed at the gate", async () => {
    process.env.HDB_ADMIN_PASSWORD = "admin-pw";
    failAgentIds.add("admin");
    const request = makeRequest({ authorization: basic("admin", "admin-pw"), transport: "ws" });
    expectThrownRefusal(await runGate(request), request);
  });

  it("Path 3 (pair bootstrap on /FederationPair) Agent-row read fault on a WebSocket upgrade must fail closed at the gate", async () => {
    getUserImpl = (user) => pairUser(user);
    failAgentIds.add("pair-bootstrap-a1");
    const request = makeRequest({ authorization: basic("pair-bootstrap-a1", "pw-p"), url: "/FederationPair", transport: "ws" });
    expectThrownRefusal(await runGate(request), request);
  });

  it("a request Harper already authenticated as super_user: Agent-row read fault on a WebSocket upgrade must fail closed at the gate", async () => {
    failAgentIds.add("super-a");
    const request = makeRequest({ authorization: basic("super-a", "pw-s"), transport: "ws", user: superUser("super-a") });
    expectThrownRefusal(await runGate(request), request);
  });

  it("Path 2 (super_user) Agent-row read fault over HTTP still returns the 500 refusal", async () => {
    getUserImpl = (user) => superUser(user);
    failAgentIds.add("super-a");
    const request = makeRequest({ authorization: basic("super-a", "pw-s"), transport: "http" });
    await expectReturnedRefusal(await runGate(request), request);
  });
});

// ─── what continues past the gate ────────────────────────────────────────────

describe("Basic gate: what continues past the gate", () => {
  for (const transport of TRANSPORTS) {
    it(`a credential Harper rejects with its tag continues as anonymous (${transport})`, async () => {
      getUserImpl = () => { throw tagged("Login failed"); };
      const request = makeRequest({ authorization: basic("user-a", "wrong-pw"), transport });
      expectAnonymousContinue(await runGate(request), request);
    });

    it(`an inactive pair-bootstrap user continues as anonymous (${transport})`, async () => {
      // Harper tags an inactive user's lookup; a returned inactive user is checked too.
      getUserImpl = (user, _pass, call) => {
        if (call === 1) throw tagged("Cannot complete request: User is inactive");
        return { ...pairUser(user), active: false };
      };
      const first = makeRequest({ authorization: basic("pair-bootstrap-a1", "pw-p"), url: "/FederationPair", transport });
      expectAnonymousContinue(await runGate(first), first);
      nextCalls = 0;
      getUserImpl = (user) => ({ ...pairUser(user), active: false });
      const second = makeRequest({ authorization: basic("pair-bootstrap-a1", "pw-p"), url: "/FederationPair", transport });
      expectAnonymousContinue(await runGate(second), second);
    });

    it(`a credential atob cannot decode continues as anonymous (${transport})`, async () => {
      const credential = "Basic %%%%";
      expect(() => atob(credential.slice(6))).toThrow();
      // The permissive decoder yields an unknown user, which Harper rejects with its tag.
      getUserImpl = () => { throw tagged("Login failed"); };
      const request = makeRequest({ authorization: credential, transport });
      expectAnonymousContinue(await runGate(request), request);
    });

    it(`a valid user without super_user continues as anonymous (${transport})`, async () => {
      getUserImpl = (user) => ordinaryUser(user);
      const request = makeRequest({ authorization: basic("user-a", "pw-a"), transport });
      expectAnonymousContinue(await runGate(request), request);
    });

    it(`a deactivated super_user principal continues as anonymous (${transport})`, async () => {
      getUserImpl = (user) => superUser(user);
      agentStore.set("super-a", { id: "super-a", status: "deactivated" });
      const request = makeRequest({ authorization: basic("super-a", "pw-s"), transport });
      expectAnonymousContinue(await runGate(request), request);
    });

    it(`a pair-bootstrap user is admitted on /FederationPair (${transport})`, async () => {
      getUserImpl = (user) => pairUser(user);
      agentStore.set("pair-bootstrap-a1", activeAgent("pair-bootstrap-a1"));
      const request = makeRequest({ authorization: basic("pair-bootstrap-a1", "pw-p"), url: "/FederationPair", transport });
      const outcome = await runGate(request);
      expect(outcome.thrown).toBeUndefined();
      expect(outcome.response?.status).toBe(200);
      expect(nextCalls).toBe(1);
      expect(request.tpsAgent).toBe("pair-bootstrap-a1");
      expect(request.tpsAgentIsAdmin).toBe(false);
      expect(request.tpsAnonymous).toBeUndefined();
    });

    it(`a pair-bootstrap user elsewhere continues as anonymous (${transport})`, async () => {
      getUserImpl = (user) => pairUser(user);
      agentStore.set("pair-bootstrap-a1", activeAgent("pair-bootstrap-a1"));
      const request = makeRequest({ authorization: basic("pair-bootstrap-a1", "pw-p"), url: "/Memory", transport });
      expectAnonymousContinue(await runGate(request), request);
    });
  }
});
