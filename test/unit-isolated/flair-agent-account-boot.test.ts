/**
 * flair-agent-account-boot.test.ts — the server start's provisioning of the
 * agent account (resources/flair-agent-role-boot.ts) and the request gate's
 * wait on it (resources/auth-middleware.ts).
 *
 * Drives the REAL boot module and the REAL gate with REAL Ed25519-signed
 * requests against a mocked `harper` whose `server.operation` answers from an
 * in-memory role/user store and whose `server.getUser` reads that store.
 *
 * Isolated: this file owns its `harper` and embeddings-provider mocks, as
 * test/unit-isolated/admin-decision-verified-row.test.ts does.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { generateKeyPairSync, randomUUID, sign as edSign } from "node:crypto";
import { ensureFlairAgentAccount } from "../../src/lib/flair-agent-role.ts";
import { createFakeReplayNonceTable, ensureGlobalHarperTransaction } from "../helpers/fake-replay-store.ts";
import { HarperRequestTarget } from "../helpers/memory-route-registry.ts";

process.env.FLAIR_RATE_LIMIT_ENABLED = "false";
delete (process.env as any).FLAIR_PUBLIC;
const savedAdminAgents = process.env.FLAIR_ADMIN_AGENTS;
delete (process.env as any).FLAIR_ADMIN_AGENTS;

mock.module("../../resources/embeddings-provider.ts", () => ({
  getEmbedding: async () => null,
  getModelId: () => "mock-embedding-model",
  getMode: () => "local",
  EMBEDDING_ENGINE: "gguf",
}));

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_B64 = Buffer.from((publicKey.export({ format: "jwk" }) as any).x, "base64url").toString("base64");
const AGENT = "agent-a";
const ADMIN_AGENT = "agent-admin";

const agentRows: Record<string, any> = {
  [AGENT]: { id: AGENT, publicKey: PUBLIC_B64, status: "active", role: "agent" },
  [ADMIN_AGENT]: { id: ADMIN_AGENT, publicKey: PUBLIC_B64, status: "active", role: "admin" },
};

// The role/user store `server.operation` and `server.getUser` share.
const store = { roles: [] as any[], users: [] as any[] };
function resetStore(): void {
  store.roles = [];
  store.users = [];
}
async function storeOperation(body: Record<string, any>): Promise<unknown> {
  switch (body.operation) {
    case "list_roles":
      return structuredClone(store.roles);
    case "list_users":
      return store.users.map((u) => ({ username: u.username, active: u.active, role: structuredClone(store.roles.find((r) => r.id === u.role)) }));
    case "add_role":
      if (store.roles.some((r) => r.role === body.role)) throw new Error(`A role with name '${body.role}' already exists`);
      store.roles.push({ id: body.role, role: body.role, permission: structuredClone(body.permission) });
      return { role: body.role };
    case "add_user":
      if (store.users.some((u) => u.username === body.username)) throw new Error(`User ${body.username} already exists`);
      store.users.push({ username: body.username, role: body.role, active: body.active });
      return `${body.username} successfully added`;
    default:
      throw new Error(`unexpected operation ${body.operation}`);
  }
}

let operation: (body: Record<string, any>) => Promise<unknown> = storeOperation;
let captured: any = null;
const harperServer: any = {
  operation: (body: Record<string, any>) => operation(body),
  getUser: async (name: string) => {
    const user = store.users.find((u) => u.username === name);
    if (!user) return { username: name };
    const role = store.roles.find((r) => r.id === user.role);
    return role ? { username: name, active: user.active, role: structuredClone(role) } : { username: name, active: user.active };
  },
  http: (fn: any) => { captured = fn; },
};
function table() {
  return { get: async () => null, search: async function* () {} };
}
mock.module("harper", () => ({
  databases: {
    flair: {
      Agent: { get: async (id: string) => agentRows[id] ?? null, search: async function* () {} },
      Memory: table(),
      OrgEvent: table(),
      WorkspaceState: table(),
      ReplayNonce: createFakeReplayNonceTable(),
    },
  },
  server: harperServer,
  Resource: class {},
  RequestTarget: HarperRequestTarget,
  logger: { warn: () => {}, error: () => {}, info: () => {} },
}));

// Loading the boot module provisions once, as a server start does.
const boot = await import("../../resources/flair-agent-role-boot.ts");
await import("../../resources/auth-middleware.ts");
const gate = captured as (request: any, next: any) => Promise<Response>;

let restoreTransaction: () => void = () => {};
beforeAll(() => { restoreTransaction = ensureGlobalHarperTransaction(); });
afterAll(() => {
  restoreTransaction();
  if (savedAdminAgents === undefined) delete (process.env as any).FLAIR_ADMIN_AGENTS;
  else process.env.FLAIR_ADMIN_AGENTS = savedAdminAgents;
});
afterEach(() => {
  mock.restore();
  operation = storeOperation;
});

function signedRequest(agent: string, method: string, path: string): any {
  const ts = Date.now().toString();
  const nonce = randomUUID();
  const sig = edSign(null, Buffer.from(`${agent}:${ts}:${nonce}:${method}:${path}`), privateKey).toString("base64");
  const headers = new Map<string, string>([
    ["host", "localhost"],
    ["authorization", `TPS-Ed25519 ${agent}:${ts}:${nonce}:${sig}`],
  ]);
  return {
    url: path,
    method,
    headers: {
      get: (n: string) => headers.get(n.toLowerCase()) ?? null,
      set: (n: string, v: string) => { headers.set(n.toLowerCase(), v); },
      asObject: {},
    },
  };
}

/** An unsigned request (no Authorization header). */
function unsignedRequest(method: string, path: string): any {
  const headers = new Map<string, string>([["host", "localhost"]]);
  return {
    url: path,
    method,
    headers: {
      get: (n: string) => headers.get(n.toLowerCase()) ?? null,
      set: (n: string, v: string) => { headers.set(n.toLowerCase(), v); },
      asObject: {},
    },
  };
}

/** Sends a signed GET through the gate; `seen` is the request the next layer received, once it has. */
function throughGate(agent: string) {
  const state: { seen: any; status: number | null } = { seen: null, status: null };
  const done = gate(signedRequest(agent, "GET", "/AgentKeyRegistration/"), (req: any) => {
    state.seen = req;
    return new Response("ok", { status: 200 });
  }).then((res) => { state.status = res.status; });
  return { state, done };
}

const ticks = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An operation that holds `add_user` until `release()` is called. */
function heldAddUser() {
  let release!: () => void;
  const gateOpen = new Promise<void>((resolve) => { release = resolve; });
  const op = async (body: Record<string, any>) => {
    if (body.operation === "add_user") await gateOpen;
    return storeOperation(body);
  };
  return { op, release };
}

/** Every line written to console.log, info, warn, error and debug while `fn` runs, as text. */
async function consoleLinesDuring(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(args.map((a) => {
      if (typeof a === "string") return a;
      if (a instanceof Error) return `${a.name}: ${a.message}\n${a.stack ?? ""}`;
      try { return JSON.stringify(a, (_k, v) => (v instanceof Error ? { message: v.message, stack: v.stack } : v)); } catch { return String(a); }
    }).join(" "));
  };
  for (const method of ["log", "info", "warn", "error", "debug"] as const) spyOn(console, method).mockImplementation(record);
  try { await fn(); } finally { mock.restore(); }
  return lines;
}

/** Wraps `inner`, recording each add_user password it sends. */
function recordingPasswords(inner: (body: Record<string, any>) => Promise<unknown>) {
  const passwords: string[] = [];
  const op = async (body: Record<string, any>) => {
    if (body.operation === "add_user" && typeof body.password === "string") passwords.push(body.password);
    return inner(body);
  };
  return { op, passwords };
}

describe("the server start provisions the agent account", () => {
  it("loading the boot module provisions the role and an active user carrying it", async () => {
    // The import above scheduled it; let it settle.
    await ticks(20);
    expect(store.roles.map((r) => r.role)).toEqual(["flair_agent"]);
    expect(store.users).toEqual([{ username: "flair-agent", role: "flair_agent", active: true }]);
  });

  it("a failed provisioning logs a [flair-agent-role] line naming the failed operation and the remedy", async () => {
    resetStore();
    const errors: string[] = [];
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
    const failing = async (body: Record<string, any>) => {
      if (body.operation === "add_user") throw new Error("injected failure");
      return storeOperation(body);
    };
    await boot.scheduleFlairAgentAccountProvisioning(failing);
    const lines = errors.filter((l) => l.includes("[flair-agent-role]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("could not be provisioned");
    expect(lines[0]).toContain("add_user failed");
    expect(lines[0]).not.toContain("injected failure");
    expect(lines[0]).toContain("flair restart");
    expect(lines[0]).toContain("flair doctor");
    // The gate refuses a verified non-admin agent while the account is absent.
    const { state, done } = throughGate(AGENT);
    await done;
    expect(state.status).toBe(503);
    expect(state.seen).toBeNull();
  }, 10_000);
});

describe("the generated agent-account password is never logged", () => {
  it("a fresh provisioning logs lines, none of which carries the generated password", async () => {
    resetStore();
    const rec = recordingPasswords(storeOperation);
    const lines = await consoleLinesDuring(() => boot.scheduleFlairAgentAccountProvisioning(rec.op));
    expect(rec.passwords).toHaveLength(1);
    expect(rec.passwords[0].length).toBeGreaterThanOrEqual(32);
    expect(lines.some((l) => l.includes("[flair-agent-role]")), "the provisioning logged its outcome").toBe(true);
    for (const line of lines) expect(line).not.toContain(rec.passwords[0]);
  }, 10_000);

  it("a failed add_user that echoes its full request leaves the password out of the error and every log line", async () => {
    resetStore();
    let sent = "";
    const echo = async (body: Record<string, any>) => {
      if (body.operation === "add_user") {
        sent = body.password;
        // An operation error that echoes its FULL request in message AND code.
        throw Object.assign(new Error(JSON.stringify(body)), { code: JSON.stringify(body) });
      }
      return storeOperation(body);
    };
    const err = await ensureFlairAgentAccount(echo).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(sent.length).toBeGreaterThanOrEqual(32);
    expect((err as Error).message).not.toContain(sent);
    expect((err as Error).message).not.toContain('password":');

    resetStore();
    const rec = recordingPasswords(async (body) => {
      if (body.operation === "add_user") throw Object.assign(new Error(JSON.stringify(body)), { code: JSON.stringify(body) });
      return storeOperation(body);
    });
    const lines = await consoleLinesDuring(() => boot.scheduleFlairAgentAccountProvisioning(rec.op));
    expect(rec.passwords).toHaveLength(1);
    const failure = lines.filter((l) => l.includes("[flair-agent-role]") && l.includes("could not be provisioned"));
    expect(failure, lines.join("\n")).toHaveLength(1);
    expect(failure[0]).toContain("add_user failed");
    for (const line of lines) {
      expect(line).not.toContain(rec.passwords[0]);
      expect(line).not.toContain('password":');
    }
  }, 10_000);

  it("a failed add_user whose code is an uppercase base64url-shaped string leaves it out of the error and every log line", async () => {
    resetStore();
    // 43 characters, uppercase base64url alphabet: matches the round-4 shape check.
    const shaped = "A".repeat(20) + "Z9_".repeat(7) + "QQ";
    const echoing = async (body: Record<string, any>) => {
      if (body.operation === "add_user") throw Object.assign(new Error(JSON.stringify(body)), { code: shaped });
      return storeOperation(body);
    };
    const err = await ensureFlairAgentAccount(echoing).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("add_user failed");
    expect((err as Error).message).not.toContain(shaped);

    resetStore();
    const rec = recordingPasswords(async (body) => {
      if (body.operation === "add_user") throw Object.assign(new Error(JSON.stringify(body)), { code: shaped });
      return storeOperation(body);
    });
    const lines = await consoleLinesDuring(() => boot.scheduleFlairAgentAccountProvisioning(rec.op));
    expect(rec.passwords).toHaveLength(1);
    const failure = lines.filter((l) => l.includes("[flair-agent-role]") && l.includes("could not be provisioned"));
    expect(failure, lines.join("\n")).toHaveLength(1);
    expect(failure[0]).toContain("add_user failed");
    for (const line of lines) {
      expect(line).not.toContain(shaped);
      expect(line).not.toContain(rec.passwords[0]);
    }
  }, 10_000);

  it("a failed add_user logs its failure, and neither the log nor the error carries the password", async () => {
    resetStore();
    let thrown = "";
    const rec = recordingPasswords(async (body) => {
      if (body.operation === "add_user") {
        // A failure whose message names the request it refused.
        const err = new Error(`add_user refused for ${body.username}`);
        thrown = err.message;
        throw err;
      }
      return storeOperation(body);
    });
    const lines = await consoleLinesDuring(() => boot.scheduleFlairAgentAccountProvisioning(rec.op));
    expect(rec.passwords).toHaveLength(1);
    expect(thrown).not.toBe("");
    const failure = lines.filter((l) => l.includes("[flair-agent-role]") && l.includes("could not be provisioned"));
    expect(failure, lines.join("\n")).toHaveLength(1);
    expect(failure[0]).toContain("add_user failed");
    expect(failure[0]).not.toContain(thrown);
    for (const line of lines) expect(line).not.toContain(rec.passwords[0]);
  }, 10_000);

  it("two fresh provisionings generate two different passwords", async () => {
    const first = recordingPasswords(storeOperation);
    resetStore();
    await consoleLinesDuring(() => boot.scheduleFlairAgentAccountProvisioning(first.op));
    const second = recordingPasswords(storeOperation);
    resetStore();
    await consoleLinesDuring(() => boot.scheduleFlairAgentAccountProvisioning(second.op));
    expect(first.passwords).toHaveLength(1);
    expect(second.passwords).toHaveLength(1);
    expect(first.passwords[0]).not.toBe(second.passwords[0]);
  }, 10_000);
});

describe("the gate waits for this worker's provisioning before resolving a non-admin agent", () => {
  it("a non-admin request made while provisioning runs is held, then resolves to the flair-agent user", async () => {
    resetStore();
    const held = heldAddUser();
    const provisioning = boot.scheduleFlairAgentAccountProvisioning(held.op);
    const { state, done } = throughGate(AGENT);
    await ticks(50);
    expect(state.seen, "the request reached the next layer before provisioning finished").toBeNull();
    held.release();
    await provisioning;
    await done;
    expect(state.status).toBe(200);
    expect(state.seen.user?.username).toBe("flair-agent");
    expect(state.seen.user?.role?.role).toBe("flair_agent");
  }, 10_000);

  it("an admin request is not held", async () => {
    resetStore();
    const held = heldAddUser();
    const provisioning = boot.scheduleFlairAgentAccountProvisioning(held.op);
    const { state, done } = throughGate(ADMIN_AGENT);
    const outcome = await Promise.race([done.then(() => "done"), ticks(1000).then(() => "still held")]);
    expect(outcome, "the admin request was held while provisioning ran").toBe("done");
    expect(state.seen, "the admin request reached the next layer before provisioning finished").not.toBeNull();
    expect(state.status).toBe(200);
    expect(state.seen?.tpsAgentIsAdmin).toBe(true);
    held.release();
    await provisioning;
  }, 10_000);

  it("an unsigned GET /Health is not held", async () => {
    resetStore();
    const held = heldAddUser();
    // The default wait limit (seconds), so a held request cannot be served by the limit in this window.
    const provisioning = boot.scheduleFlairAgentAccountProvisioning(held.op);
    let reached = false;
    const answered = gate(unsignedRequest("GET", "/Health"), () => {
      reached = true;
      return new Response("ok", { status: 200 });
    }).then((res) => res.status);
    const outcome = await Promise.race([answered, ticks(500).then(() => "still held")]);
    expect(outcome, "the public route was answered while provisioning was still running").toBe(200);
    expect(reached).toBe(true);
    expect(store.users, "provisioning had not finished when the route was answered").toEqual([]);
    held.release();
    await provisioning;
    await answered;
    expect(store.users.map((u) => u.username)).toEqual(["flair-agent"]);
  }, 10_000);

  it("a non-admin request is held at most the wait limit, then refused", async () => {
    resetStore();
    const errors: string[] = [];
    spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    const held = heldAddUser();
    const provisioning = boot.scheduleFlairAgentAccountProvisioning(held.op, 60);
    const { state, done } = throughGate(AGENT);
    await ticks(20);
    expect(state.seen).toBeNull();
    await done;
    expect(state.status).toBe(503);
    expect(state.seen).toBeNull();
    expect(errors.some((l) => l.includes("[flair-agent-role]") && l.includes("had not finished after 60 ms"))).toBe(true);
    held.release();
    await provisioning;
  }, 10_000);
});
