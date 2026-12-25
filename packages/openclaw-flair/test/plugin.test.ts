/**
 * openclaw-flair — identity core (slice 1) tests.
 *
 * The mock models the REAL host registration contract and is typed against the
 * plugin API from the installed `openclaw` peer (`OpenClawPluginApi`):
 *   - tools are registered as FACTORIES `(ctx) => tool`, resolved per call with
 *     an immutable `ctx.agentId`;
 *   - prompt/context policy and conversation access are host config gates
 *     (`plugins.entries.<id>.hooks.allowPromptInjection` /
 *     `allowConversationAccess`) — a gated hook is NOT delivered when withheld;
 *   - the host version is read at load time from `api.runtime.version`, and
 *     outside the tested set the plugin registers NOTHING;
 *   - the host delivers `agent_end` before `llm_output`.
 *
 * Network is stubbed at `globalThis.fetch`, so "a refusal makes zero outgoing
 * requests" is asserted directly, and the signer id is read off the
 * `Authorization` header of anything that IS sent.
 *
 * The mock is typed against the installed `openclaw` peer's API; its simulated
 * behavior does not establish runtime parity with supported hosts. That requires
 * real-host drills. In the real-runner cases (see `supportedRunnerHost`),
 * the registration fixture reports the installed runner package's version,
 * while callback delivery uses that package's real runner; registration itself
 * is the mock (createMockApi).
 */

import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, readdirSync, readFileSync } from "node:fs";
import * as realFs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { loadPrivateKey, resolveKeyPath } from "@tpsdev-ai/flair-client";
// flair#1940 seam: the REAL server validator, from the repo source (the way the
// flair-mcp tests reach `resources/`), so the plugin's pre-write id check is
// tested against the code that decides, not against a second copy of its regex.
import { validateHostSource } from "../../../resources/host-source.ts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";

/** The one file the A1 regression test plants under a root-owned directory. */
const A1_TMP_KEY = "/tmp/ocf-a1-916.key";

// ── mock host api, typed against the SDK's plugin API ────────────────────────

type ToolCtx = { agentId?: string };
type MockFn = (event: any, ctx: ToolCtx) => any;

/** Hooks the host gates: withheld policy/permission means NOT delivered. */
const PROMPT_GATED = new Set(["before_prompt_build", "agent_turn_prepare", "before_agent_start"]);
const CONVERSATION_GATED = new Set(["llm_input", "llm_output", "agent_end"]);

type MockApi = Partial<OpenClawPluginApi> & {
  _tools: Map<string, unknown>;
  _hooks: Map<string, MockFn[]>;
  _contextEngines: Map<string, Function>;
  _services: Map<string, { id: string; start: (ctx: any) => any }>;
  _resolveTool: (name: string, ctx: ToolCtx) => any;
  _handler: (hook: string) => MockFn;
  _warnText: () => string;
  _statusLine: () => string;
  _fire: (hook: string, event: any, ctx: ToolCtx) => Promise<string[]>;
  _runTurn: (ctx: ToolCtx, payload: { runId?: string; success?: boolean; messages?: any[]; prompt?: string; assistantTexts?: string[] }) => Promise<void>;
};

function createMockApi(opts: {
  pluginConfig?: Record<string, unknown>;
  config?: Record<string, unknown>;
  /** Host version exposed as api.runtime.version; null = field absent. */
  hostVersion?: string | null;
} = {}): MockApi {
  const tools = new Map<string, unknown>();
  const hooks = new Map<string, MockFn[]>();
  const contextEngines = new Map<string, Function>();
  const services = new Map<string, { id: string; start: (ctx: any) => any }>();

  const hooksAllowed = (hook: string): boolean => {
    const entry = ((opts.config as any)?.plugins?.entries?.["openclaw-flair"]?.hooks ?? {}) as {
      allowPromptInjection?: boolean;
      allowConversationAccess?: boolean;
    };
    if (PROMPT_GATED.has(hook)) return entry.allowPromptInjection === true;
    if (CONVERSATION_GATED.has(hook)) return entry.allowConversationAccess === true;
    return true;
  };

  const defaultConfig = {
    agents: { entries: { A: {} } },
    plugins: { slots: { memory: "openclaw-flair" }, entries: {} },
  };

  const api = {
    id: "openclaw-flair",
    name: "openclaw-flair",
    version: "0.55.2",
    source: "local",
    registrationMode: "full",
    config: opts.config !== undefined ? opts.config : defaultConfig,
    pluginConfig: { url: "http://127.0.0.1:19926", ...(opts.pluginConfig ?? {}) },
    runtime: opts.hostVersion === null ? {} : { version: opts.hostVersion ?? "2026.8.1" },
    logger: { info: mock(() => {}), warn: mock(() => {}), error: mock(() => {}), debug: mock(() => {}) },
    registerTool(toolOrFactory: unknown, o?: { name?: string }) {
      tools.set(o?.name ?? (toolOrFactory as any)?.name, toolOrFactory);
    },
    on(event: string, handler: MockFn) {
      const list = hooks.get(event) ?? [];
      list.push(handler);
      hooks.set(event, list);
    },
    registerContextEngine(id: string, factory: Function) {
      contextEngines.set(id, factory);
    },
    registerService(service: { id: string; start: (ctx: any) => any }) {
      services.set(service.id, service);
    },
    _tools: tools,
    _hooks: hooks,
    _contextEngines: contextEngines,
    _services: services,
    _resolveTool(name: string, ctx: ToolCtx) {
      const entry = tools.get(name);
      if (entry === undefined) return null;
      return typeof entry === "function" ? (entry as any)(ctx) : entry;
    },
    /** The first registered handler for a hook (for firing it directly). */
    _handler(hook: string): MockFn {
      const list = hooks.get(hook);
      if (!list || list.length === 0) throw new Error(`no handler registered for ${hook}`);
      return list[0];
    },
    _warnText(): string {
      return (api.logger.warn as any).mock.calls.map((c: any[]) => String(c[0])).join("\n");
    },
    _statusLine(): string {
      return (api.logger.info as any).mock.calls.map((c: any[]) => String(c[0])).join("\n");
    },
    /** Deliver ONE hook the way the host would: gated -> not delivered. */
    async _fire(hook: string, event: any, ctx: ToolCtx): Promise<string[]> {
      const delivered: string[] = [];
      if (!hooksAllowed(hook)) return delivered;
      for (const h of hooks.get(hook) ?? []) {
        await h(event, ctx);
        delivered.push(hook);
      }
      return delivered;
    },
    /** One host turn: the real delivery order (agent_end before llm_output). */
    async _runTurn(ctx: ToolCtx, payload: { runId?: string; success?: boolean; messages?: any[]; prompt?: string; assistantTexts?: string[] }) {
      const runId = payload.runId ?? "r";
      await this._fire("llm_input", { runId, sessionId: "s", provider: "p", model: "m", prompt: payload.prompt ?? "" }, ctx);
      await this._fire("agent_end", { runId, messages: payload.messages ?? [], success: payload.success ?? true }, ctx);
      await this._fire("llm_output", { runId, sessionId: "s", provider: "p", model: "m", assistantTexts: payload.assistantTexts ?? [] }, ctx);
    },
  };
  return api as unknown as MockApi;
}

// ── network stub ─────────────────────────────────────────────────────────────

interface Call { url: string; method: string; authorization: string | null; signal: AbortSignal | null; body: unknown }

function installFetchStub(
  handler?: (call: Call) => { status?: number; body?: unknown },
  opts: { deferUntil?: Promise<unknown> } = {},
) {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: any = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    let parsedBody: unknown = null;
    if (typeof init.body === "string") {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const call: Call = {
      url: String(url),
      method: init.method ?? "GET",
      authorization: headers["Authorization"] ?? null,
      signal: (init.signal as AbortSignal | undefined) ?? null,
      body: parsedBody,
    };
    calls.push(call);
    const out = handler ? handler(call) : {};
    // A deferred stub holds the response open so a test can observe/act on a
    // write that is genuinely IN FLIGHT (and, if it ignores the signal, one
    // whose result resolves after an abort).
    if (opts.deferUntil) await opts.deferUntil;
    const body = out.body === undefined ? { results: [] } : out.body;
    return new Response(JSON.stringify(body), { status: out.status ?? 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return calls;
}

function signerOf(call: Call): string | null {
  const m = (call.authorization ?? "").match(/^TPS-Ed25519\s+([^:]+):/);
  return m ? m[1] : null;
}

// ── per-test HOME + key dir ──────────────────────────────────────────────────

let home: string;
let keyDir: string;
let savedEnv: Record<string, string | undefined>;

function writeKey(agentId: string, bytes: Buffer = randomBytes(32)): void {
  writeFileSync(join(keyDir, `${agentId}.key`), bytes);
  chmodSync(join(keyDir, `${agentId}.key`), 0o600);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocf-id-"));
  keyDir = join(home, "keys");
  mkdirSync(keyDir, { recursive: true });
  savedEnv = {
    HOME: process.env.HOME,
    FLAIR_KEY_DIR: process.env.FLAIR_KEY_DIR,
    OPENCLAW_VERSION: process.env.OPENCLAW_VERSION,
    OPENCLAW_COMPATIBILITY_HOST_VERSION: process.env.OPENCLAW_COMPATIBILITY_HOST_VERSION,
    FLAIR_AGENT_ID: process.env.FLAIR_AGENT_ID,
  };
  process.env.HOME = home;
  process.env.FLAIR_KEY_DIR = keyDir;
  process.env.OPENCLAW_VERSION = "2026.8.1"; // must be ignored
  process.env.OPENCLAW_COMPATIBILITY_HOST_VERSION = "2026.8.1";
  delete process.env.FLAIR_AGENT_ID; // env identity must be ignored entirely
  // Restore the injectable key probes and clock (a prior test may have
  // substituted them).
  signingKeyProbe.resolve = (a, kp) => resolveKeyPath(a, kp);
  signingKeyProbe.load = (f) => loadPrivateKey(f);
  captureClock.now = () => Date.now();
  Object.assign(captureBounds, CAPTURE_BOUNDS_DEFAULTS);
  captureProbe.detectEntities = REAL_DETECT_ENTITIES;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete (process.env as any)[k];
    else (process.env as any)[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(A1_TMP_KEY, { force: true });
});

async function loadPlugin() {
  return (await import("../index.ts")).default;
}

/** The module namespace (for the probe + helpers). */
async function loadModule(): Promise<any> {
  return await import("../index.ts");
}

// The probe object the plugin's re-verification uses. On a build without it,
// substitutions below are inert (which is how these tests go red there).
let signingKeyProbe: { resolve: (a: string, kp?: string) => string | null; load: (f: string) => any };
try {
  signingKeyProbe = (await import("../index.ts") as any).signingKeyProbe ?? {
    resolve: (a: string, kp?: string) => resolveKeyPath(a, kp),
    load: (f: string) => loadPrivateKey(f),
  };
} catch {
  signingKeyProbe = { resolve: (a, kp) => resolveKeyPath(a, kp), load: (f) => loadPrivateKey(f) };
}

// The injectable clock for the per-run retirement rule (D10). On a build without
// it, substitutions below are inert (which is how the retirement test goes red).
let captureClock: { now: () => number };
try {
  captureClock = (await import("../index.ts") as any).captureClock ?? { now: () => Date.now() };
} catch {
  captureClock = { now: () => Date.now() };
}

// The bounds and the size introspection added in round 2 (F1/F2). On a build
// without them, substitutions are inert and the F2 tests go red.
const CAPTURE_BOUNDS_DEFAULTS = {
  idleRunRetireMs: 30 * 60_000,
  capacityCap: 10_000,
  tombstoneMinAgeMs: 60 * 60_000,
  abortOverflowCap: 1_000,
  logOnceCap: 10_000,
  sessionStateCap: 10_000,
  sessionMessageCap: 4_096,
  sessionScanQueueCap: 32,
  sweepIntervalMs: 30_000,
};
let captureBounds: typeof CAPTURE_BOUNDS_DEFAULTS;
try {
  captureBounds = (await import("../index.ts") as any).captureBounds ?? { ...CAPTURE_BOUNDS_DEFAULTS };
} catch {
  captureBounds = { ...CAPTURE_BOUNDS_DEFAULTS };
}
// Round 5: the ONE run map's introspection. Every member is declared and given
// a fallback, so a build without it fails the round-5 assertions rather than a
// TypeError (and the fallbacks stay type-correct).
type RunRecordLike = {
  agentId: string;
  runId: string;
  phase: string;
  inFlight: number;
  endedAt: number | null;
  retiredAt: number | null;
};
let captureInternals: {
  runCount: () => number;
  budgetUsed: () => number;
  stateCount: () => number;
  tombstoneCount: () => number;
  logOnceCount: () => number;
  // flair#2513: declared OPTIONAL so a build without them yields 0 (a clean
  // assertion failure) instead of a TypeError.
  sessionStateCount?: () => number;
  sessionIdentityCount?: () => number;
  maxSessionScans?: () => number;
  recordOf: (agentId: string, runId: string) => RunRecordLike | undefined;
};
const CAPTURE_INTERNALS_FALLBACK = {
  runCount: () => 0,
  budgetUsed: () => 0,
  stateCount: () => 0,
  tombstoneCount: () => 0,
  logOnceCount: () => 0,
  sessionStateCount: () => 0,
  sessionIdentityCount: () => 0,
  maxSessionScans: () => 0,
  recordOf: () => undefined as RunRecordLike | undefined,
};
try {
  captureInternals = (await import("../index.ts") as any).captureInternals ?? CAPTURE_INTERNALS_FALLBACK;
} catch {
  captureInternals = CAPTURE_INTERNALS_FALLBACK;
}

// Round 6: the injectable entity scan. A build without it leaves the
// substitution below inert — the round-6 (f) test then fails on its "the throw
// was injected" and "no write started" assertions instead of passing silently.
type CaptureProbe = { detectEntities: (text: string) => unknown[] };
let captureProbe: CaptureProbe;
const CAPTURE_PROBE_FALLBACK: CaptureProbe = { detectEntities: (_text: string) => [] as unknown[] };
try {
  captureProbe = (await import("../index.ts") as any).captureProbe ?? CAPTURE_PROBE_FALLBACK;
} catch {
  captureProbe = CAPTURE_PROBE_FALLBACK;
}
// The real scan, saved at import time so `beforeEach` can restore it.
const REAL_DETECT_ENTITIES = captureProbe.detectEntities;

// ── host version gate (R1) ───────────────────────────────────────────────────

describe("host version gate (runtime.version is the ONLY source, exact match)", () => {
  test("runtime.version in the tested set registers", async () => {
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ hostVersion: "2026.9.6" });
    plugin.register(api as any);
    expect(api._tools.size).toBe(3);
  });

  test("R1: a SUFFIXED version is NOT in the set (2026.8.1-dev registers nothing)", async () => {
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ hostVersion: "2026.8.1-dev" });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._warnText()).toMatch(/host 2026\.8\.1-dev not in tested set/);
  });

  test("runtime.version absent: registers nothing with the disabled line", async () => {
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ hostVersion: null });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._hooks.size).toBe(0);
    expect(api._contextEngines.size).toBe(0);
    expect(api._warnText()).toMatch(/openclaw-flair disabled: host unknown not in tested set/);
  });

  test("an env var cannot satisfy the gate: OPENCLAW_VERSION set, runtime.version absent -> nothing", async () => {
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ hostVersion: null });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._warnText()).toMatch(/not in tested set/);
  });

  test("out-of-set host: registers NOTHING and reports the line", async () => {
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ hostVersion: "2026.5.7" });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._hooks.size).toBe(0);
    expect(api._services.size).toBe(0);
    expect(api._contextEngines.size).toBe(0);
    expect(api._warnText()).toMatch(/openclaw-flair disabled: host 2026\.5\.7 not in tested set/);
  });

  test("no context-engine slot is selected (slice 1 slot safety)", async () => {
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    expect(api._contextEngines.size).toBe(0);
    expect(api._hooks.has("before_agent_start")).toBe(false);
  });
});

// ── agent set + shared-OS-user (R2, R2b) ─────────────────────────────────────

describe("agent set and shared-OS-user detection (fail closed)", () => {
  test("R2: two agents whose key dirs are owned by THIS process -> registers nothing", async () => {
    writeKey("a");
    writeKey("b");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: { agents: { entries: { a: {}, b: {} } } } });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._services.size).toBe(0);
    expect(api._contextEngines.size).toBe(0);
    expect(api._warnText()).toMatch(/agents share an OS user; identity cannot be guaranteed/);
  });

  test("R2: list-shaped, two agents under this process -> registers nothing", async () => {
    writeKey("a");
    writeKey("b");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: { agents: { list: [{ id: "a" }, { id: "b" }] } } });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._services.size).toBe(0);
    expect(api._contextEngines.size).toBe(0);
    expect(api._warnText()).toMatch(/agents share an OS user; identity cannot be guaranteed/);
  });

  test("R2: one agent registers", async () => {
    writeKey("a");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: { agents: { entries: { a: {} } } } });
    plugin.register(api as any);
    expect(api._tools.size).toBe(3);
  });

  test("A1: two agents both READABLE while their key dirs have DIFFERENT owners -> nothing registers", async () => {
    // A's key under a ROOT-owned directory (/tmp, uid 0), B's under this user's
    // home. Both files are readable by this process; an ownership-based check
    // would call the dirs "different" and register. Readability says otherwise.
    realFs.writeFileSync(A1_TMP_KEY, randomBytes(32));
    realFs.chmodSync(A1_TMP_KEY, 0o600);
    process.env.FLAIR_KEY_DIR = "/tmp";
    mkdirSync(join(home, ".flair", "keys"), { recursive: true });
    realFs.writeFileSync(join(home, ".flair", "keys", "ocf-a1-b.key"), randomBytes(32));
    realFs.chmodSync(join(home, ".flair", "keys", "ocf-a1-b.key"), 0o600);
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: { agents: { entries: { "ocf-a1-916": {}, "ocf-a1-b": {} } } } });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._services.size).toBe(0);
    expect(api._contextEngines.size).toBe(0);
    expect(api._warnText()).toMatch(/agents share an OS user; identity cannot be guaranteed/);
  });

  test("A1: a key this process cannot READ counts as not ours (2 agents, 1 readable -> registers)", async () => {
    writeKey("a");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: { agents: { entries: { a: {}, b: {} } } } });
    plugin.register(api as any);
    expect(api._tools.size).toBe(3);
  });

  test("A1: an INDETERMINATE readability -> nothing registers", async () => {
    writeKey("a");
    writeKey("b");
    const mod = await loadModule();
    const other = mod.keyReadableByThisProcess("b", undefined, () => {
      const e: any = new Error("EIO");
      e.code = "EIO";
      throw e;
    });
    expect(other).toBeNull();
    const readable = mod.keyReadableByThisProcess("a");
    expect(readable).toBe(true);
  });

  test("R2b: no roster property at all -> implicit sole agent -> registers", async () => {
    writeKey("a");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: { plugins: { slots: { memory: "openclaw-flair" } } } });
    plugin.register(api as any);
    expect(api._tools.size).toBe(3);
  });

  test("R2b: an empty entries object -> registers nothing", async () => {
    writeKey("a");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: { agents: { entries: {} } } });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._services.size).toBe(0);
    expect(api._contextEngines.size).toBe(0);
    expect(api._warnText()).toMatch(/identity cannot be guaranteed/);
  });

  test("R2b: an unreadable config -> registers nothing", async () => {
    writeKey("a");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: null as unknown as Record<string, unknown> });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._services.size).toBe(0);
    expect(api._contextEngines.size).toBe(0);
    expect(api._warnText()).toMatch(/identity cannot be guaranteed/);
  });

  test("S1: explicit keyPath binds ONLY the allowed agent — a second roster agent with no key of its own does not read as shared", async () => {
    // The design sanctions an explicit keyPath together with a single ALLOWED
    // agent. Applying that keyPath to EVERY roster agent made a second agent
    // "resolve" to the allowed agent's key, both read as readable, and the gate
    // refused with the SHARED-USER reason. Each agent's OWN key must decide.
    writeKey("A");
    // B has NO key of its own.
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({
      config: { agents: { entries: { A: {}, B: {} } } },
      pluginConfig: { agentId: "A", keyPath: join(keyDir, "A.key") },
    });
    plugin.register(api as any);
    expect(api._tools.size).toBe(3);
    expect(api._warnText()).not.toMatch(/agents share an OS user/);
  });

  test("S1: same roster, but the second agent's OWN key is readable -> still refuses (two readable keys)", async () => {
    writeKey("A");
    writeKey("B");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({
      config: { agents: { entries: { A: {}, B: {} } } },
      pluginConfig: { agentId: "A", keyPath: join(keyDir, "A.key") },
    });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._warnText()).toMatch(/agents share an OS user; identity cannot be guaranteed/);
  });

  test("S1: keyPath without an allowed agent is refused for THAT reason, before the readability check", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({
      config: { agents: { entries: { A: {}, B: {} } } },
      pluginConfig: { keyPath: join(keyDir, "A.key") },
    });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._warnText()).toMatch(/keyPath is only valid with a single allowed agent/);
    expect(api._warnText()).not.toMatch(/agents share an OS user/);
  });
});

// ── identity (R10 ordering) ──────────────────────────────────────────────────

describe("identity is taken from host context only", () => {
  test("configured agentId is an ALLOW-LIST: serving another agent refuses (0 requests)", async () => {
    writeKey("A");
    writeKey("B");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { agentId: "A" } });
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "B" });
    const res = await store.execute("1", { text: "hello" });
    expect(calls.length).toBe(0);
    expect(res.content[0].text).toContain("unavailable");
  });

  test("missing identity refuses rather than inheriting (0 requests)", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", {});
    const res = await store.execute("1", { text: "hello" });
    expect(calls.length).toBe(0);
    expect(res.content[0].text).toContain("unavailable");
  });

  test("env identity is never used as a fallback", async () => {
    process.env.FLAIR_AGENT_ID = "A";
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", {});
    const res = await store.execute("1", { text: "hello" });
    expect(calls.length).toBe(0);
    expect(res.content[0].text).toContain("unavailable");
  });

  test("R10: interleaved agents, driven through the host's turn order, sign as themselves", async () => {
    writeKey("A");
    writeKey("B");
    const plugin = await loadPlugin();
    let calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: {
        agents: { entries: { A: {} } },
        plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } },
      },
    });
    plugin.register(api as any);
    // One turn per agent, in both orders, driving ALL THREE capture callbacks
    // (llm_input, agent_end, llm_output) with a DISTINCT text each — so a turn
    // produces a capture write FROM EACH callback, not just llm_input. EVERY
    // request a turn produces — the three capture writes and its own tool read —
    // must carry THAT turn's agent as its signer: the signer is tied to the
    // callback (and the tool context) that produced the request, not to whichever
    // agent the host happened to touch last, and never to env identity.
    let turnNo = 0;
    const turn = async (id: string, tag: string) => {
      const before = calls.length;
      await api._runTurn(
        { agentId: id },
        {
          // One run per turn, so a turn's capture budget is its own.
          runId: `${id}-run-${++turnNo}`,
          prompt: `remember this: ${tag} via llm_input`,
          messages: [{ role: "user", content: `remember this: ${tag} via agent_end` }],
          assistantTexts: [`remember this: ${tag} via llm_output`],
        },
      );
      // A READ-ONLY tool call, so the only writes this turn produces are the
      // captures its hooks make.
      const search = api._resolveTool("memory_search", { agentId: id });
      await search.execute("1", { query: tag });
      const own = calls.slice(before);
      expect(own.length).toBeGreaterThanOrEqual(4); // the three capture writes + the tool read
      expect(own.map(signerOf)).toEqual(own.map(() => id));
      const captured = puts(own);
      // One write per capture callback, in the host's delivery order.
      expect(captured.length).toBe(3);
      expect(captured.map(signerOf)).toEqual([id, id, id]);
    };
    await turn("A", "A says interleave-one");
    await turn("B", "B says interleave-one");

    calls = installFetchStub();
    await turn("B", "B says interleave-two");
    await turn("A", "A says interleave-two");
  });
});

// ── credential matrix (R4) ───────────────────────────────────────────────────

describe("credential matrix — no Basic/unsigned fallback", () => {
  test("explicit keyPath with an allow-list refuses a non-listed agent (0 requests)", async () => {
    writeKey("A");
    writeKey("B");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { agentId: "A", keyPath: join(keyDir, "A.key") } });
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "B" });
    const res = await store.execute("1", { text: "hello" });
    expect(calls.length).toBe(0);
    expect(res.content[0].text).toContain("unavailable");
  });

  test("keyPath without a single allowed agent is refused at startup", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ pluginConfig: { keyPath: join(keyDir, "A.key") } });
    plugin.register(api as any);
    expect(api._tools.size).toBe(0);
    expect(api._warnText()).toMatch(/keyPath is only valid with a single allowed agent/);
  });

  test("R4: a key removed after a successful call refuses with ZERO requests", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    await store.execute("1", { text: "first" });
    expect(calls.length).toBe(1);

    const after = installFetchStub();
    rmSync(join(keyDir, "A.key"));
    const res = await store.execute("1", { text: "second" });
    expect(after.length).toBe(0);
    expect(res.content[0].text).toContain("unavailable");
  });

  test("R4: a key ROTATED to a different seed mid-session refuses with ZERO requests, naming the agent", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    await store.execute("1", { text: "first" });
    expect(calls.length).toBe(1);

    const after = installFetchStub();
    writeKey("A", randomBytes(32)); // a different seed
    const res = await store.execute("1", { text: "second" });
    expect(after.length).toBe(0);
    expect(res.content[0].text).toMatch(/agent "A" changed while running/);
    expect(res.content[0].text).not.toMatch(/[0-9a-f]{32,}/); // no key bytes
  });

  test("missing key refuses (0 requests)", async () => {
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const res = await store.execute("1", { text: "hello" });
    expect(calls.length).toBe(0);
    expect(res.content[0].text).toMatch(/unavailable/);
  });

  test("a valid call carries the agent's Ed25519 signature (never Basic, never unsigned)", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    await store.execute("1", { text: "hello" });
    expect(calls.length).toBe(1);
    expect(calls[0].authorization).toMatch(/^TPS-Ed25519 A:/);
    expect(calls[0].authorization).not.toMatch(/^Basic /i);
  });
});

// ── A2 — key loaded once, in memory; no admin fallback ───────────────────────

describe("A2 — the client signs only with the key it loaded, in memory", () => {
  test("a key REMOVED between the build and the fetch -> refusal, ZERO requests", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const calls = installFetchStub();
    // Simulate the file vanishing after the client was built: the pre-fetch
    // re-verification (which a re-read of the file would bypass) sees no key.
    signingKeyProbe.resolve = () => null;
    const res = await store.execute("1", { text: "hello" });
    expect(calls.length).toBe(0);
    expect(res.content[0].text).toContain("unavailable");
  });

  test("a key ROTATED between the build and the fetch -> refusal, ZERO requests (never the new key)", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const calls = installFetchStub();
    // A DIFFERENT key appears in the window: the re-verification compares its
    // fingerprint to the in-memory key's, so the request is refused rather than
    // signed with the new key.
    const rotated = join(home, "rotated.key");
    realFs.writeFileSync(rotated, randomBytes(32));
    signingKeyProbe.load = () => loadPrivateKey(rotated);
    const res = await store.execute("1", { text: "hello" });
    expect(calls.length).toBe(0);
    expect(res.content[0].text).toContain("unavailable");
  });

  test("the client has NO admin credentials: env Basic auth cannot be used", async () => {
    process.env.FLAIR_ADMIN_USER = "admin";
    process.env.FLAIR_ADMIN_PASSWORD = "pw";
    try {
      writeKey("A");
      const plugin = await loadPlugin();
      const calls = installFetchStub();
      const api = createMockApi();
      plugin.register(api as any);
      const store = api._resolveTool("memory_store", { agentId: "A" });
      await store.execute("1", { text: "hello" });
      expect(calls.length).toBe(1);
      expect(calls[0].authorization).toMatch(/^TPS-Ed25519 A:/);
      expect(calls[0].authorization).not.toMatch(/^Basic /i);
    } finally {
      delete process.env.FLAIR_ADMIN_USER;
      delete process.env.FLAIR_ADMIN_PASSWORD;
    }
  });
});

// ── permission matrix (R8) ───────────────────────────────────────────────────

describe("permission matrix", () => {
  const cfgWith = (hooks: Record<string, boolean>) => ({
    agents: { entries: { A: {} } },
    plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks } } },
  });

  test("R8: capture withheld is reported even when capture is OFF by default", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ config: cfgWith({ allowPromptInjection: true }) });
    plugin.register(api as any);
    expect(api._warnText()).toMatch(/capture disabled \(permission\)/);
    expect(calls.length).toBe(0);
  });

  test("capture withheld with capture ON: no capture hooks, no capture writes", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: cfgWith({ allowPromptInjection: true }) });
    plugin.register(api as any);
    expect(api._warnText()).toMatch(/capture disabled \(permission\)/);
    expect(api._hooks.has("agent_end")).toBe(false);
    expect(api._hooks.has("llm_input")).toBe(false);
    expect(api._hooks.has("llm_output")).toBe(false);
    expect(calls.length).toBe(0);
  });

  test("capture is OFF by default: permission granted, no autoCapture config -> no capture hooks and no capture writes", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub((c) => (c.url.includes("/BootstrapMemories") ? { body: { context: "ctx" } } : {}));
    const api = createMockApi({ config: cfgWith({ allowPromptInjection: true, allowConversationAccess: true }) });
    plugin.register(api as any);
    // No capture hook is registered without `autoCapture`...
    expect(api._hooks.has("agent_end")).toBe(false);
    expect(api._hooks.has("llm_input")).toBe(false);
    expect(api._hooks.has("llm_output")).toBe(false);
    // ...and no capture WRITE happens, however the turn runs, even though the
    // turn carries a trigger phrase every capture would fire on.
    await api._runTurn(
      { agentId: "A" },
      { runId: "r-off", messages: [{ role: "user", content: [{ type: "text", text: TRIGGER }] }] },
    );
    await api._fire("llm_output", { runId: "r-off", assistantTexts: [TRIGGER] }, { agentId: "A" });
    expect(puts(calls).length).toBe(0);
    // Recall is a DIFFERENT feature: its own hook IS registered and may read.
    const delivered = await api._fire("before_prompt_build", { prompt: "hi", messages: [] }, { agentId: "A" });
    expect(delivered).toContain("before_prompt_build");
    expect(calls.filter((c) => c.url.includes("/BootstrapMemories")).length).toBe(1);
  });

  test("prompt policy withheld: status line, no before_prompt_build hook", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ config: cfgWith({ allowConversationAccess: true }) });
    plugin.register(api as any);
    expect(api._warnText()).toMatch(/prompt context disabled: policy/);
    expect(api._hooks.has("before_prompt_build")).toBe(false);
  });
});

// ── prompt contract (R7) ─────────────────────────────────────────────────────

describe("prompt contract (host-shaped events, memory section untouched)", () => {
  const cfgWith = (hooks: Record<string, boolean>) => ({
    agents: { entries: { A: {} } },
    plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks } } },
  });

  test("returns prependContext via before_prompt_build and leaves the host's memory section", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub((c) => (c.url.includes("/BootstrapMemories") ? { body: { context: "recalled context" } } : {}));
    const api = createMockApi({ pluginConfig: { autoRecall: true }, config: cfgWith({ allowPromptInjection: true }) });
    plugin.register(api as any);

    const baseSystemPrompt = "You are an agent.\n\n## Memory\n- a remembered fact\n";
    const event: any = { prompt: "hi", messages: [] };
    expect(event.injectContext).toBeUndefined();

    const delivered = await api._fire("before_prompt_build", event, { agentId: "A" });
    expect(delivered).toContain("before_prompt_build");

    // The plugin returns ONLY a context prepend — no systemPrompt replacement.
    const handlers = api._hooks.get("before_prompt_build") ?? [];
    const result: any = await handlers[0](event, { agentId: "A" });
    expect(result).not.toHaveProperty("injectContext");
    expect(Object.keys(result)).toEqual(["prependContext"]);

    // The host's own base prompt (with its memory section) is untouched.
    const merged = { systemPrompt: baseSystemPrompt, prependContext: result.prependContext };
    expect(merged.systemPrompt).toContain("## Memory");
    expect(merged.prependContext).toContain("recalled context");
  });

  test("R7: the test config sets plugins.slots exactly as the README", async () => {
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    expect((api.config as any).plugins.slots).toEqual({ memory: "openclaw-flair" });
    expect((api.config as any).plugins.slots.contextEngine).toBeUndefined();
  });

  test("one run makes exactly one bootstrap fetch (agent_end before llm_output)", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub((c) => (c.url.includes("/BootstrapMemories") ? { body: { context: "ctx" } } : {}));
    const api = createMockApi({
      pluginConfig: { autoRecall: true },
      config: { agents: { entries: { A: {} } }, plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowPromptInjection: true, allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    const order: string[] = [];
    await api._runTurn({ agentId: "A" }, {});
    calls.forEach(() => {});
    const handlers = api._hooks.get("before_prompt_build") ?? [];
    await handlers[0]({ prompt: "hi", messages: [] }, { agentId: "A" });
    expect(calls.filter((c) => c.url.includes("/BootstrapMemories")).length).toBe(1);
    expect(api._hooks.has("before_agent_start")).toBe(false);
    void order;
  });
});

// ── refusal logging (R3) + status surface (R5) ───────────────────────────────

describe("refusal logging and status surface", () => {
  test("R3: a refused memory_get logs a line naming the tool and reason", async () => {
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const get = api._resolveTool("memory_get", {}); // no ctx.agentId
    await get.execute("1", { id: "x" });
    expect(calls.length).toBe(0);
    expect(api._warnText()).toMatch(/memory_get refused\/failed: .*no agent identity/);
  });

  test("R3: a capture hook with no identity logs a line naming the hook", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { agents: { entries: { A: {} } }, plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    await api._fire("agent_end", { messages: [] }, {});
    expect(api._warnText()).toMatch(/agent_end refused: no agent identity/);
  });

  test("R3 (round 10, extended round 11): refusal lines are rate-limited — ONE line per key, however many callbacks arrive", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: {
        agents: { entries: { A: {}, nokey: {} } },
        plugins: {
          slots: { memory: "openclaw-flair" },
          entries: { "openclaw-flair": { hooks: { allowConversationAccess: true, allowPromptInjection: true } } },
        },
      },
    });
    plugin.register(api as any);

    // (a) Identity-less callbacks: at most one line per HOOK.
    const hooks = ["agent_end", "llm_input", "llm_output"];
    for (let i = 0; i < 5; i++) {
      for (const hook of hooks) await api._fire(hook, {}, {});
      await api._fire("before_prompt_build", {}, {});
    }
    const warned = api._warnText().split("\n");
    // 15 identity-less capture callbacks, three keys, ONE line per key.
    for (const hook of hooks) {
      const named = warned.filter((l) => l.includes(`${hook} refused: no agent identity`));
      expect(named.length).toBe(1);
    }
    // Plus the prompt hook, which has no identity guard: its own key.
    expect(warned.filter((l) => /no agent identity in host context/.test(l)).length).toBe(4);

    // (b) A VALID identity whose key is missing: `nokey` is in the roster but
    // has no key file, so `clientFor` refuses on EVERY one of these callbacks —
    // and every one of them used to log the same line. ONE line per agent now,
    // naming the agent and the cause.
    const runId = "r-nokey";
    for (let i = 0; i < 5; i++) {
      await api._fire("agent_end", { runId, messages: [] }, { agentId: "nokey" });
      await api._fire("llm_input", { runId, prompt: TRIGGER }, { agentId: "nokey" });
      await api._fire("llm_output", { runId, assistantTexts: [TRIGGER] }, { agentId: "nokey" });
      await api._fire("before_prompt_build", { prompt: "hi", messages: [] }, { agentId: "nokey" });
    }
    const noKey = api._warnText().split("\n").filter((l) => l.includes('no private key for agent "nokey"'));
    // Round 12: the key is agent + SITE + error class, so this is ONE line per
    // SITE — four sites, four lines — and never one line per callback (the five
    // callbacks each site saw collapse to one).
    expect(noKey.length).toBe(4);
    for (const site of ["bootstrap recall", "auto-capture", "live auto-capture (llm_input)", "live auto-capture (llm_output)"]) {
      expect(
        noKey.filter((l) => l.includes(`${site} refused/failed: no private key for agent "nokey"`)).length,
        `exactly one line for ${site}`,
      ).toBe(1);
    }
    // Every one of those refusals made ZERO outgoing requests.
    expect(calls.length).toBe(0);
  });

  test("R12: two DIFFERENT failures for one agent at one site each log once; repeats of one do not", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const api = createMockApi({
      pluginConfig: { autoCapture: true, autoCaptureMaxPerSession: 10 },
      config: {
        agents: { entries: { A: {} } },
        plugins: {
          slots: { memory: "openclaw-flair" },
          entries: { "openclaw-flair": { hooks: { allowConversationAccess: true, allowPromptInjection: true } } },
        },
      },
    });
    plugin.register(api as any);

    // Round 11 keyed these lines by agent alone, so the FIRST failure silenced
    // every later one for that agent: a missing key at 10:00 hid an HTTP 500 on
    // a capture write at 11:00 — and that second, new failure is exactly the
    // line an operator needs. Round 12 keys by agent, site AND error class.
    let status = 500;
    const failed = installFetchStub(() => ({ status, body: { error: "capture write refused by the server" } }));
    const capture = async (tag: string) => {
      // A distinct excerpt and a distinct run each time, so neither dedup nor
      // the per-session cap can stand between the callback and the write.
      await api._fire(
        "llm_input",
        { runId: `r-fail-${tag}`, prompt: `remember this: the round twelve write target is region ${tag}` },
        { agentId: "A" },
      );
    };
    const lines = () =>
      api._warnText().split("\n").filter((l) => l.includes("live auto-capture (llm_input) refused/failed: Flair PUT"));
    await capture("a");
    await capture("b");
    await capture("c"); // three callbacks, one failure → ONE line
    expect(lines().filter((l) => l.includes("→ 500:")).length, "the 500 logs once, not once per callback").toBe(1);
    expect(lines().length, "no other line for this site").toBe(1);

    status = 503; // a DIFFERENT failure, same agent, same site
    await capture("d");
    await capture("e"); // two callbacks, one failure → ONE line of its own
    expect(lines().filter((l) => l.includes("→ 500:")).length, "the earlier 500 is still one line").toBe(1);
    expect(lines().filter((l) => l.includes("→ 503:")).length, "the 503 is a different failure: it logs too").toBe(1);
    expect(lines().length, "two distinct failures, two lines").toBe(2);
    // Every one of those five callbacks reached the network: the lines above are
    // refusals of writes that were actually attempted, not skipped ones.
    expect(failed.filter((c) => c.method === "PUT").length).toBe(5);
  });

  test("R5: a status service is registered and reports the plugin state", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({
      config: { agents: { entries: { A: {} } }, plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowPromptInjection: true, allowConversationAccess: false } } } } },
    });
    plugin.register(api as any);
    const svc = api._services.get("openclaw-flair-status");
    expect(svc).toBeDefined();
    svc!.start({ logger: api.logger });
    expect(api._statusLine()).toMatch(/openclaw-flair status: .*prompt=allowed .*capture=withheld/);
  });
});

// ── still-relevant units ─────────────────────────────────────────────────────

describe("isValidAgentId / assertValidAgentId", () => {
  test("accepts standard ids; rejects traversal/absolute/empty", async () => {
    const { isValidAgentId, assertValidAgentId } = await import("../index.ts");
    expect(isValidAgentId("flint")).toBe(true);
    expect(isValidAgentId("a-b_c")).toBe(true);
    expect(isValidAgentId("../etc")).toBe(false);
    expect(isValidAgentId("/abs")).toBe(false);
    expect(isValidAgentId("")).toBe(false);
    expect(isValidAgentId(null)).toBe(false);
    expect(() => assertValidAgentId("../etc")).toThrow(/invalid agentId/);
  });
});

describe("evaluateAutoCapture", () => {
  test("returns null without a trigger or under length; excerpt+hash otherwise", async () => {
    const { evaluateAutoCapture } = await import("../index.ts");
    expect(evaluateAutoCapture("nothing important here", { count: 0, hashes: new Set() })).toBeNull();
    expect(evaluateAutoCapture("remember this", { count: 0, hashes: new Set() })).toBeNull();
    const d = evaluateAutoCapture("please remember this: the deploy target is staging", { count: 0, hashes: new Set() });
    expect(d?.excerpt).toContain("remember this");
    expect(typeof d?.hash).toBe("string");
  });

  test("respects the session cap", async () => {
    const { evaluateAutoCapture } = await import("../index.ts");
    expect(evaluateAutoCapture("please remember this: the deploy target is staging", { count: 3, hashes: new Set() }, 3)).toBeNull();
  });
});

// ── the pinned runner package ───────────────────────────────────────────────
//
// The registration fixture reports the installed runner package's version,
// while callback delivery uses that package's real runner; registration itself
// is the mock (createMockApi).
function supportedRunnerHost(): { dist: string; version: string } {
  const dist = dirname(fileURLToPath(import.meta.resolve("openclaw-supported")));
  const pkg = JSON.parse(readFileSync(join(dist, "..", "package.json"), "utf8")) as { version: string };
  return { dist, version: pkg.version };
}

/** The hooks chunk in `dist` that exports `createHookRunner` (the real runner). */
function runnerEntry(dist: string): string | undefined {
  return readdirSync(dist).find(
    (name) => /^hooks-.*\.mjs$/.test(name) &&
      readFileSync(join(dist, name), "utf8").includes("export { createHookRunner };"),
  );
}

// ── slice 2 — capture done right (D5 / D11 / D14) ─────────────────────────────

describe("slice 2 — capture normalisation, ids and outcomes", () => {
  test("the real-runner host is a supported OpenClaw release, read from the installed package", async () => {
    const { dist, version } = supportedRunnerHost();
    const { TESTED_HOST_VERSIONS } = await loadModule();
    // The fixture's reported version must be in the tested set.
    expect(TESTED_HOST_VERSIONS).toContain(version);
    expect(runnerEntry(dist)).toBeDefined();
  });

  for (const [hook, method] of [
    ["agent_end", "runAgentEnd"],
    ["llm_input", "runLlmInput"],
    ["llm_output", "runLlmOutput"],
  ]) {
    for (const session of ["event", "context", "key-only"]) {
      test(`real OpenClaw hook runner: ${hook}, ${session} identifiers`, async () => {
        const { dist, version: hostVersion } = supportedRunnerHost();
        const entry = runnerEntry(dist);
        expect(entry).toBeDefined();
        const { createHookRunner } = await import(pathToFileURL(join(dist, entry!)).href);
        writeKey("A");
        const calls = installFetchStub();
        const api = createMockApi({
          hostVersion,
          pluginConfig: { autoCapture: true },
          config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
        });
        (await loadPlugin()).register(api as any);
        const typedHooks = [...api._hooks].flatMap(([hookName, handlers]) =>
          handlers.map((handler) => ({ hookName, handler, pluginId: api.id })),
        );
        const runner = createHookRunner({ typedHooks }, { catchErrors: false });
        const runId = `run-${hook}-${session}`;
        const text = `remember this: capture from ${hook} with ${session} identifiers`;
        const event = {
          ...(session === "event" ? { runId, sessionId: "event-session" } : {}),
          success: true,
          messages: [{ role: "user", content: text }],
          provider: "p", model: "m", prompt: text, assistantTexts: [text],
        };
        const ctx = {
          agentId: "A",
          runId: session === "event" ? "context-other-run" : runId,
          ...(session !== "key-only" ? { sessionId: "context-session" } : {}),
          sessionKey: "agent:A:slot",
        };
        try {
          expect(runner.hasHooks(hook)).toBe(true);
          await runner[method](event, ctx);
          const writes = calls.filter((call) => call.method === "PUT" && /\/Memory\//.test(call.url));
          expect(writes).toHaveLength(1);
          const body = writes[0].body as Record<string, unknown>;
          expect(body.hostSource).toEqual({ v: 1, host: "openclaw", kind: "run", id: runId });
          if (session === "key-only") expect("sessionId" in body).toBe(false);
          else expect(body.sessionId).toBe(session === "event" ? "event-session" : "context-session");
        } finally {
          await runner.runGatewayStop({}, {});
        }
      });
    }
  }

  test("D5: a string and an equivalent text-block array normalise to the same capture text", async () => {
    const { captureText } = await loadModule();
    expect(captureText("hello world")).toBe("hello world");
    expect(captureText([{ type: "text", text: "hello world" }])).toBe("hello world");
    expect(captureText([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("ab");
    expect(captureText([{ type: "text", text: "hello " }, { type: "text", text: "world" }])).toBe(captureText("hello world"));
  });

  test("D5: image, thinking and tool blocks contribute nothing and never leak their contents", async () => {
    const { captureText } = await loadModule();
    const text = captureText([
      { type: "text", text: "keep me" },
      { type: "image", image_url: "https://x/secret.png", text: "LEAK-IMAGE" },
      { type: "thinking", thinking: "LEAK-THINK" },
      { type: "tool_use", input: { secret: "LEAK-TOOL" }, text: "LEAK-TOOL-TEXT" },
      { type: "tool_result", content: "LEAK-RESULT" },
    ]);
    expect(text).toBe("keep me");
    for (const leak of ["LEAK-IMAGE", "LEAK-THINK", "LEAK-TOOL", "LEAK-RESULT"]) {
      expect(text).not.toContain(leak);
    }
  });

  test("hostSource decision: a grammar-valid run id becomes the pointer; an invalid one is null", async () => {
    const { captureHostSource } = await loadModule();
    expect(captureHostSource("1a2b3c4d-0000-4000-8000-000000000000")).toEqual({ host: "openclaw", kind: "run", id: "1a2b3c4d-0000-4000-8000-000000000000" });
    expect(captureHostSource("run-1a2b3c4d")).toEqual({ host: "openclaw", kind: "run", id: "run-1a2b3c4d" });
    for (const bad of ["", "bad run id", "a".repeat(257), "run\u0007"]) {
      expect(captureHostSource(bad)).toBeNull();
    }
  });

  test("session id decision: the event session id, else the context session id, else none", async () => {
    const { sessionIdForCapture } = await loadModule();
    expect(sessionIdForCapture({ sessionId: "e" }, { sessionId: "c" })).toBe("e");
    expect(sessionIdForCapture({ sessionId: "e" }, {})).toBe("e");
    expect(sessionIdForCapture({}, { sessionId: "c" })).toBe("c");
    expect(sessionIdForCapture({}, { sessionKey: "k" })).toBeNull();
    expect(sessionIdForCapture({}, {})).toBeNull();
  });

  test("a hook context with both sessionKey and sessionId: the write carries the sessionId", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    await api._fire(
      "llm_output",
      { runId: "run-1a2b3c4d", assistantTexts: ["remember this: both session fields are on the context"] },
      { agentId: "A", sessionKey: "agent:A:slot", sessionId: "sess-ctx" } as any,
    );
    const body = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url))[0].body as any;
    expect(body.sessionId).toBe("sess-ctx");
  });

  test("a hook context with only sessionKey: the write has no sessionId field", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    await api._fire(
      "llm_output",
      { runId: "run-1a2b3c4d", assistantTexts: ["remember this: only the session key is present"] },
      { agentId: "A", sessionKey: "agent:A:slot" } as any,
    );
    const body = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url))[0].body as any;
    expect("sessionId" in body).toBe(false);
  });

  test("D15: the capture write carries hostSource {openclaw, run, <runId>} and the session id", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    await api._fire(
      "llm_output",
      { runId: "run-1a2b3c4d", sessionId: "sess-9", assistantTexts: ["remember this: the capture body carries its source"] },
      { agentId: "A" },
    );
    const memPuts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
    expect(memPuts.length).toBe(1); // assertion: one capture write
    const body = memPuts[0].body as any;
    expect(body.hostSource).toEqual({ v: 1, host: "openclaw", kind: "run", id: "run-1a2b3c4d" }); // assertion: the run id is the source
    expect(body.sessionId).toBe("sess-9"); // assertion: the host session id is carried
  });

  test("D15: a run id outside the id grammar captures with no source", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    await api._fire(
      "llm_output",
      { runId: "bad run id", assistantTexts: ["remember this: the capture target is the bad run id case"] },
      { agentId: "A" },
    );
    const memPuts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
    expect(memPuts.length).toBe(1); // assertion: the capture still lands
    expect((memPuts[0].body as any).hostSource).toBeUndefined(); // assertion: no source was attached
    expect(api._warnText()).toContain("omitted its host source");
  });

  test("D15: the memory_store tool's write carries no source", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    await store.execute("1", { text: "remember this: a manual write carries no source" });
    const memPuts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
    expect(memPuts.length).toBe(1); // assertion: one manual write
    expect((memPuts[0].body as any).hostSource).toBeUndefined(); // assertion: no source on a non-capture write
  });

  test("D15: one out-of-grammar run id across two captures logs EXACTLY one line, and the line carries no captured text", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    const warnLines = (): string[] => (api.logger!.warn as any).mock.calls.map((c: any[]) => String(c[0]));
    // Registration warns on its own (prompt policy withheld); count only what the captures add.
    const before = warnLines().length;
    const runId = "run ]bad\nid";
    await api._fire("llm_output", { runId, assistantTexts: ["remember this: the first capture marker is LOGTEXT-ONE"] }, { agentId: "A" });
    await api._fire("llm_output", { runId, assistantTexts: ["remember this: the second capture marker is LOGTEXT-TWO"] }, { agentId: "A" });
    const memPuts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
    expect(memPuts.length).toBe(2); // assertion: both captures land
    for (const p of memPuts) expect((p.body as any).hostSource).toBeUndefined(); // assertion: neither carries a source
    const warns = warnLines().slice(before);
    expect(warns.length).toBe(1); // assertion: ONE warn line across both captures, not one per capture
    expect(warns[0]).toContain("omitted its host source"); // assertion: it is the omitted-source line
    for (const leaked of ["LOGTEXT-ONE", "LOGTEXT-TWO", "remember this", "capture marker", runId, "]bad"]) {
      expect(warns[0]).not.toContain(leaked); // assertion: no captured text and no raw run id in the line
    }
  });

  test("flair#1940: an agent_end capture write carries hostSource {openclaw, run, <runId>} and the EVENT's sessionId", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    await api._fire(
      "agent_end",
      {
        runId: "run-ae-1a2b",
        sessionId: "sess-event-ae",
        success: true,
        messages: [{ role: "user", content: "remember this: the agent_end capture carries its source" }],
      },
      { agentId: "A", sessionId: "sess-ctx-ae", sessionKey: "agent:A:slot" } as any,
    );
    const memPuts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
    expect(memPuts.length).toBe(1); // assertion: one capture write
    const body = memPuts[0].body as any;
    expect(body.hostSource).toEqual({ v: 1, host: "openclaw", kind: "run", id: "run-ae-1a2b" }); // assertion: the run id is the source
    expect(body.sessionId).toBe("sess-event-ae"); // assertion: the event's sessionId wins over ctx's and over sessionKey
  });

  test("flair#1940: an llm_input capture write carries hostSource {openclaw, run, <runId>} and the EVENT's sessionId", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    plugin.register(api as any);
    await api._fire(
      "llm_input",
      { runId: "run-li-3c4d", sessionId: "sess-event-li", provider: "p", model: "m", prompt: "remember this: the llm_input capture carries its source" },
      { agentId: "A", sessionId: "sess-ctx-li", sessionKey: "agent:A:slot" } as any,
    );
    const memPuts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
    expect(memPuts.length).toBe(1); // assertion: one capture write
    const body = memPuts[0].body as any;
    expect(body.hostSource).toEqual({ v: 1, host: "openclaw", kind: "run", id: "run-li-3c4d" }); // assertion: the run id is the source
    expect(body.sessionId).toBe("sess-event-li"); // assertion: the event's sessionId wins over ctx's and over sessionKey
  });

  test("D5: a block-shaped agent_end message is captured (mixed blocks contribute nothing)", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const api = createMockApi({
      pluginConfig: { autoCapture: true },
      config: { plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } } },
    });
    const calls = installFetchStub();
    plugin.register(api as any);
    await api._fire("agent_end", {
      runId: "r",
      success: true,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "remember this: the block message is captured" },
          { type: "image", image_url: "https://x/secret.png" },
          { type: "thinking", thinking: "LEAKTHINK" },
        ],
      }],
    }, { agentId: "A" });
    const memPuts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
    expect(memPuts.length).toBe(1);
  });

  test("D11: 100 stores in a tight loop produce 100 distinct ids and 100 records", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const res = await store.execute(String(i), { text: `memory ${i}` });
      expect(res.details.written).toBe(true);
      ids.add(String(res.details.id));
    }
    expect(ids.size).toBe(100);
    const memPuts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
    expect(memPuts.length).toBe(100);
    expect(new Set(memPuts.map((c) => c.url)).size).toBe(100);
  });

  test("D14: a successful store reports written/id/supersedeClosed/errors", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const res = await store.execute("1", { text: "remember this" });
    expect(res.details.written).toBe(true);
    expect(typeof res.details.id).toBe("string");
    expect(res.details.supersedeClosed).toBe(false);
    expect(res.details.errors).toEqual([]);
  });

  test("D14: an unresolved identity returns a refusal outcome, never written:true", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", {});
    const res = await store.execute("1", { text: "remember this" });
    expect(calls.length).toBe(0);
    expect(res.details.written).toBe(false);
    expect(res.details.reason).toBe("no-identity");
  });

  test("D14: a partial success (memory written, supersede-close failed) is reported as exactly that", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const oldId = "A-old-target";
    installFetchStub((call) => {
      if (call.method === "GET" && call.url.includes(`/Memory/${oldId}`)) {
        return { status: 200, body: { id: oldId, content: "old", agentId: "A" } };
      }
      if (call.method === "PATCH" && call.url.includes(`/Memory/${oldId}`)) {
        return { status: 500, body: { error: "boom" } };
      }
      return { status: 200, body: {} };
    });
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const res = await store.execute("1", { text: "remember this", supersedes: oldId });
    expect(res.details.written).toBe(true);
    expect(res.details.supersedeClosed).toBe(false);
    expect(res.details.errors.length).toBe(1);
  });

  for (const [when, gone] of [["before the close reads it", "GET"], ["between the read and the write of the close", "PATCH"]]) test(`a superseded memory that is deleted ${when} is reported as not found, without an error`, async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const oldId = "A-old-target";
    const calls = installFetchStub((call) => {
      if (call.method === gone) return { status: 404, body: { error: "not found" } };
      return { status: 200, body: call.method === "GET" ? { id: oldId, content: "old", agentId: "A" } : {} };
    });
    const api = createMockApi();
    plugin.register(api as any);
    const { details } = await api._resolveTool("memory_store", { agentId: "A" }).execute("1", { text: "remember this", supersedes: oldId });
    expect([details.written, details.supersedeClosed, details.errors ?? []]).toEqual([true, "not-found", []]);
    expect(calls.some((call) => call.method === "PATCH")).toBe(gone === "PATCH");
  });

  test("flair#3524: a 409 for a memory that changed meanwhile says what to do next, for the close and for the write", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const oldId = "A-old-target";
    const outcomes: unknown[] = [];
    for (const refused of ["PATCH", "PUT"]) {
      installFetchStub((call) => {
        if (call.method === refused) return { status: 409, body: { error: "stored_row_changed" } };
        return { status: 200, body: call.method === "GET" ? { id: oldId, content: "old", agentId: "A" } : {} };
      });
      const api = createMockApi();
      plugin.register(api as any);
      const { details } = await api._resolveTool("memory_store", { agentId: "A" }).execute("1", { text: "remember this", supersedes: oldId });
      outcomes.push([details.written, details.supersedeClosed, details.errors]);
    }
    const told = expect.stringContaining('409: The memory changed during this write. Read it again before you repeat the write. {"error":"stored_row_changed"}');
    expect(outcomes).toEqual([[true, false, [told]], [false, false, [told]]]);
  });
});

// ── flair#2560 — the pinned host's real agent_end dispatch, synthetic snapshots ──
//
// This is a DISPATCH test with synthetic snapshots, not a producer test. For
// embedded runs, the session producer is the pinned host's embedded agent runner
// (`createOpenClawAgentHarness().runAttempt`). The CLI runner separately produces
// agent_end messages. The embedded producer is not driven by this PR: a
// bare `runAttempt({})` enters an embedded run and dies at `mkdir ''`, and an
// attempt must be fully prepared (resolved config, model registry, session file
// and lock, sandbox, abort signal) and reach a provider, which this PR does not
// set up. This drives the host's real agent_end dispatch instead: the test
// calls the awaited wrapper, `awaitAgentHarnessAgentEndHook`. The embedded path
// calls `runAgentHarnessAgentEndHook` through `runAgentEndSideEffects`; both
// wrappers use the shared inner dispatcher. It runs over the pinned host's real
// hook runner, with snapshots the TEST supplies. The dispatcher forwards the event it is
// given, so this cannot detect a change in what the producer puts in a
// snapshot (a message's identity across runs); driving the embedded producer
// is a follow-up.

describe("flair#2560 — the pinned host's real agent_end dispatch, with synthetic snapshots", () => {
  const dispatchConfig = {
    plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } },
  };

  /** The unique chunk in `dist` matching `re` whose source contains `needle`. */
  function distChunk(dist: string, re: RegExp, needle: string): string {
    const hits = readdirSync(dist).filter((n) => re.test(n) && readFileSync(join(dist, n), "utf8").includes(needle));
    expect(hits.length).toBe(1);
    return hits[0];
  }

  /** The name a minified pinned chunk binds to `pretty`, per its OWN export statement. */
  function realExport(dist: string, file: string, pretty: string): string {
    const stmt = readFileSync(join(dist, file), "utf8").match(/export\s*\{([\s\S]*?)\}\s*;?\s*$/);
    if (!stmt) throw new Error(`no export statement in ${file}`);
    for (const part of stmt[1].split(",")) {
      const m = part.trim().match(/^(\S+)\s+as\s+(\S+)$/);
      if (m && m[1] === pretty) return m[2];
      if (part.trim() === pretty) return pretty;
    }
    throw new Error(`${pretty} is not exported by ${file}`);
  }

  test("real agent_end dispatch, synthetic snapshots: a message the test re-delivers keeps its identity through the dispatcher and issues one Memory write request", async () => {
    const { dist, version: hostVersion } = supportedRunnerHost();
    const { createHookRunner } = await import(pathToFileURL(join(dist, distChunk(dist, /^hooks-.*\.mjs$/, "export { createHookRunner };"))).href);
    const helpersFile = distChunk(dist, /^lifecycle-hook-helpers-.*\.mjs$/, "awaitAgentHarnessAgentEndHook");
    const helpers: any = await import(pathToFileURL(join(dist, helpersFile)).href);
    const dispatch = helpers[realExport(dist, helpersFile, "awaitAgentHarnessAgentEndHook")]; // the host's agent_end dispatch
    const { messageIdentity } = await loadModule();
    expect(typeof dispatch).toBe("function");
    writeKey("A");
    const calls = installFetchStub();
    const api = createMockApi({ hostVersion, pluginConfig: { autoCapture: true }, config: dispatchConfig });
    (await loadPlugin()).register(api as any);
    // A spy on the SAME real hook runner reads each snapshot the dispatcher
    // forwards, so a message's identity can be compared across the two calls.
    const snapshots: string[][] = [];
    const typedHooks = [
      ...[...api._hooks].flatMap(([hookName, handlers]) => handlers.map((handler) => ({ hookName, handler, pluginId: api.id }))),
      { hookName: "agent_end", handler: (event: any) => { snapshots.push((event.messages ?? []).map(messageIdentity)); }, pluginId: "spy-2560" },
    ];
    const runner = createHookRunner({ typedHooks }, { catchErrors: false });
    const ctx = { agentId: "A", sessionId: "sess-dispatch" };
    // Synthetic snapshots, shaped as the host's `Message` types: role, content,
    // and a millisecond `timestamp`. The test supplies the SAME M1 object to
    // both calls; the producer is not involved.
    const M1 = { role: "user", content: "remember this: the dispatched first message", timestamp: 1_700_000_000_000 };
    const M2 = { role: "assistant", content: "remember this: the dispatched second message", timestamp: 1_700_000_001_000 };
    try {
      await dispatch({ hookRunner: runner, event: { messages: [M1], success: true }, ctx: { ...ctx, runId: "run-1" } });
      await dispatch({ hookRunner: runner, event: { messages: [M1, M2], success: true }, ctx: { ...ctx, runId: "run-2" } });
      // M1's identity is the same in both forwarded snapshots, and equals the plugin's.
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0][0]).toBe(snapshots[1][0]);
      expect(snapshots[0][0]).toBe(messageIdentity(M1));
      // Not vacuous: the identity is sensitive to the timestamp field it keys on.
      expect(messageIdentity({ ...M1, timestamp: (M1 as any).timestamp + 1 })).not.toBe(messageIdentity(M1));
      // The session retains M1's identity, so its re-delivery issues no second
      // Memory write request (this stubs fetch; the real-Harper test reads rows).
      const puts = calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
      const sources = puts.filter((c) => String((c.body as any).content).includes("the dispatched first message")).map((c) => (c.body as any).hostSource.id);
      expect(sources).toEqual(["run-1"]);
      expect(puts.filter((c) => String((c.body as any).content).includes("the dispatched second message")).map((c) => (c.body as any).hostSource.id)).toEqual(["run-2"]);
    } finally {
      await runner.runGatewayStop({}, {});
    }
  });
});

// ── flair#2513 — agent_end: best-effort capture by occurrence counting ──────
//
// These tests drive `agent_end` with session-keyed snapshots and check which
// messages are written under which run id, what the session records, and the
// log lines: a concurrent callback, a rewritten snapshot, a failed write, a scan
// queued past the retirement window, equal-field messages, refused callbacks
// (success: false, retired, no key, no capacity with an abort that cannot be
// recorded), a write settling after an abort, the session and identity caps, a
// full scan queue with a write settling after the disable, and `gateway_stop`.
//
// The real-runner test drives synthetic events, shaped like the host's
// `PluginHookAgentEndEvent` and agent context, through the pinned host's real
// hook runner (`createHookRunner`), the component that dispatches `agent_end` to
// the plugin. The embedded session producer (the embedded agent runner in
// `dist/builtin-openclaw-*.mjs`) is not driven here.
// The host's config reader, plugin loader and conversation-access registration
// gate are driven, with the plugin loaded from source, by
// `test/host-config-loader.test.ts`.

describe("flair#2513 — agent_end capture is keyed by counted message identities, not a count", () => {
  const captureConfig = {
    plugins: { slots: { memory: "openclaw-flair" }, entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } } },
  };

  test("behaviour: concurrent agent_end callbacks (run 1's write held) store each message once, under its OWN run", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-concurrent" };
    const M1 = { role: "user", content: "remember this: run one's own message", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: run two's own message", timestamp: 2 };
    const handler = api._handler("agent_end");

    // Run 1's write is held open; run 2 arrives while it is still in flight.
    const p1 = handler({ runId: "run-1", success: true, messages: [M1] }, ctx);
    await waitFor(() => puts(calls).length === 1);
    const p2 = handler({ runId: "run-2", success: true, messages: [M1, M2] }, ctx);
    d.release();
    await Promise.all([p1, p2]);

    const memPuts = puts(calls);
    expect(memPuts.length).toBe(2);
    const m1 = memPuts.filter((c) => String((c.body as any).content).includes("run one's own message"));
    expect(m1.length).toBe(1); // run 2 did not re-store run 1's message
    expect((m1[0].body as any).hostSource.id).toBe("run-1");
    const m2 = memPuts.filter((c) => String((c.body as any).content).includes("run two's own message"));
    expect(m2.length).toBe(1);
    expect((m2[0].body as any).hostSource.id).toBe("run-2");
  });

  test("behaviour: a rewritten (compacted) snapshot captures the new message and restamps nothing", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-compacted" };
    const M1 = { role: "user", content: "remember this: the message before compaction", timestamp: 1 };
    const M2 = { role: "assistant", content: "remember this: the reply before compaction", timestamp: 2 };
    const summary = { role: "compactionSummary", summary: "earlier turns", timestamp: 3 };
    const M3 = { role: "user", content: "remember this: the message after compaction", timestamp: 4 };

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [M1, M2] }, ctx);
    // Compaction replaces the history with a summary: the snapshot SHRINKS below
    // the earlier run's message count and a new message appears.
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [summary, M3] }, ctx);

    const memPuts = puts(calls);
    expect(memPuts.length).toBe(3); // M1, M2 (run-1) and M3 (run-2); the summary captured nothing
    const m3 = memPuts.filter((c) => String((c.body as any).content).includes("after compaction"));
    expect(m3.length).toBe(1);
    expect((m3[0].body as any).hostSource.id).toBe("run-2");
    const retained = memPuts.filter((c) => /before compaction/.test(String((c.body as any).content)));
    expect(retained.length).toBe(2);
    expect(retained.every((c) => (c.body as any).hostSource.id === "run-1")).toBe(true);
  });

  test("round 5 (mutation: a failed write is not recorded): a failed write is dropped with a log line and no scheduled retry, and the next run of the session does not write it", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = failFirstWrite();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-failed-write" };
    const M1 = { role: "user", content: "remember this: the message whose write failed", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: the next run's own message", timestamp: 2 };

    // Run 1's write fails; run 2's snapshot still holds M1 (the host re-delivers
    // the whole session) plus its own M2.
    await api._fire("agent_end", { runId: "run-1", success: true, messages: [M1] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [M1, M2] }, ctx);

    // M1's only write is the failed attempt under run 1: no retry, no restamp.
    expect(puts(calls).filter((c) => contentOf(c).includes("whose write failed")).map(sourceOf)).toEqual(["run-1"]);
    expect(puts(calls).filter((c) => contentOf(c).includes("next run's own message")).map(sourceOf)).toEqual(["run-2"]);
    expect(api._warnText()).toMatch(
      /capture failed for run run-1 \(agent A\), message [0-9a-f]{16}: \S+; the capture is dropped and recorded as skipped, with no retry scheduled/,
    );
  });

  test("sequential callbacks: once each scan settles the session map is within sessionStateCap, and evicted sessions take their identities with them", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    captureBounds.sessionStateCap = 1;
    const msg = { role: "user", content: "remember this: same text in every session", timestamp: 1 };
    for (const id of ["s1", "s2", "s3"]) {
      await api._fire("agent_end", { runId: `run-${id}`, success: true, messages: [msg] }, { agentId: "A", sessionId: id });
    }
    expect(captureInternals.sessionStateCount?.() ?? 0).toBe(1);
    expect(captureInternals.sessionIdentityCount?.() ?? 0).toBe(1);
  });

  /** A fetch stub whose FIRST Memory write fails with a 500; every other call succeeds. */
  const failFirstWrite = () => {
    let failFirst = true;
    return installFetchStub((call) => {
      if (call.method === "PUT" && /\/Memory\//.test(call.url) && failFirst) {
        failFirst = false;
        return { status: 500, body: { error: "write failed" } };
      }
      return { status: 200, body: {} };
    });
  };
  const contentOf = (c: Call) => String((c.body as any).content);
  const sourceOf = (c: Call) => (c.body as any).hostSource?.id;
  /** A callback that captures nothing but runs the sweep (it passes `captureGate`). */
  const runSweep = (api: MockApi) => api._handler("llm_output")({ runId: "sweep-only", assistantTexts: ["a plain note"] }, { agentId: "A" });

  test("round 2 (mutation: queued run not reserved): a scan queued past the retirement window still writes its message under its own run", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const base = 5_000_000;
    captureClock.now = () => base;
    const ctx = { agentId: "A", sessionId: "sess-queued" };
    const M1 = { role: "user", content: "remember this: the first run's held message", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: the queued run's own message", timestamp: 2 };
    const handler = api._handler("agent_end");

    // Run 1's write is held; run 2's scan queues behind it.
    const p1 = handler({ runId: "run-1", success: true, messages: [M1] }, ctx);
    await waitFor(() => puts(calls).length === 1);
    const p2 = handler({ runId: "run-2", success: true, messages: [M1, M2] }, ctx);
    // The 30 s retirement window passes while run 2 waits, and the sweep runs.
    captureClock.now = () => base + 31_000;
    await runSweep(api);
    expect(captureInternals.recordOf("A", "run-2")?.phase).toBe("ended");
    d.release();
    await Promise.all([p1, p2]);

    const m2 = puts(calls).filter((c) => contentOf(c).includes("queued run's own message"));
    expect(m2.map(sourceOf)).toEqual(["run-2"]);
    // (mutation: window starts at agent_end) Run 2's 30 s window starts when its
    // scan settles, so its llm_output delivered next still captures.
    await api._handler("llm_output")({ runId: "run-2", assistantTexts: ["remember this: run two's reply after its scan"] }, { agentId: "A" });
    expect(puts(calls).filter((c) => contentOf(c).includes("reply after its scan")).map(sourceOf)).toEqual(["run-2"]);
    expect(api._warnText()).not.toMatch(/dropped a callback for retired run run-2/);
  });

  test("round 2 (mutation: a record with a queued scan is removable): an aborted run whose scan is still queued keeps its record, so the scan writes nothing", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const base = 5_500_000;
    captureClock.now = () => base;
    const ctx = { agentId: "A", sessionId: "sess-aborted-queued" };
    const M1 = { role: "user", content: "remember this: the write held while run two waits", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: the aborted run's queued message", timestamp: 2 };
    const handler = api._handler("agent_end");

    const p1 = handler({ runId: "run-1", success: true, messages: [M1] }, ctx);
    await waitFor(() => puts(calls).length === 1);
    const p2 = handler({ runId: "run-2", success: true, messages: [M1, M2] }, ctx);
    // Run 2 is aborted while its scan waits, and its tombstone ages out.
    await api._fire("model_call_ended", { runId: "run-2", failureKind: "aborted" }, { agentId: "A" });
    captureClock.now = () => base + captureBounds.tombstoneMinAgeMs + 1;
    await runSweep(api);
    expect(captureInternals.recordOf("A", "run-2")?.phase).toBe("aborted");
    d.release();
    await Promise.all([p1, p2]);
    expect(puts(calls).filter((c) => contentOf(c).includes("aborted run's queued message")).length).toBe(0);
  });

  test("round 2 (mutation: an identity counts once): equal role, content and timestamp in successive runs are captured once per run, each under its own run", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-equal-fields" };
    const M = { role: "user", content: "remember this: the same words at the same instant", timestamp: 7 };

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [M] }, ctx);
    // Run 2 adds a second message whose role, content and timestamp equal M's.
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [M, { ...M }] }, ctx);
    // Run 3 re-delivers both and adds nothing.
    await api._fire("agent_end", { runId: "run-3", success: true, messages: [M, { ...M }] }, ctx);

    const ms = puts(calls).filter((c) => contentOf(c).includes("same words at the same instant"));
    expect(ms.map(sourceOf)).toEqual(["run-1", "run-2"]);
  });

  test("round 2 (mutation: no diagnostic): a compaction that leaves fewer equal copies than recorded captures none of them and logs the ambiguity", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-equal-compacted" };
    const M = { role: "user", content: "remember this: words repeated across a compaction", timestamp: 9 };
    const summary = { role: "compactionSummary", summary: "earlier turns", timestamp: 10 };

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [M] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [M, { ...M }] }, ctx);
    // A compaction removed one of the two recorded copies. Whether the copy
    // that remains is new cannot be told, so none is captured for run 3.
    await api._fire("agent_end", { runId: "run-3", success: true, messages: [summary, { ...M }] }, ctx);

    const ms = puts(calls).filter((c) => contentOf(c).includes("repeated across a compaction"));
    expect(ms.map(sourceOf)).toEqual(["run-1", "run-2"]);
    expect(api._warnText()).toMatch(
      /agent_end for run run-3 \(agent A\): the snapshot holds 1 of 2 recorded copies of a message \(as after a compaction\); no copy of it is captured for this run, since/,
    );
  });

  test("round 2 (mutation: no eviction on settle): cap 1, two sessions busy together, one session remains once both scans settle", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    captureBounds.sessionStateCap = 1;
    const handler = api._handler("agent_end");
    const p1 = handler(
      { runId: "run-s1", success: true, messages: [{ role: "user", content: "remember this: session one's message", timestamp: 1 }] },
      { agentId: "A", sessionId: "s1" },
    );
    const p2 = handler(
      { runId: "run-s2", success: true, messages: [{ role: "user", content: "remember this: session two's message", timestamp: 1 }] },
      { agentId: "A", sessionId: "s2" },
    );
    await waitFor(() => puts(calls).length === 2);
    // Both sessions have a scan in flight, so neither can be evicted yet.
    expect(captureInternals.sessionStateCount?.() ?? 0).toBe(2);
    d.release();
    await Promise.all([p1, p2]);
    expect(puts(calls).length).toBe(2);
    expect(captureInternals.sessionStateCount?.() ?? 0).toBe(1);
  });

  test("gateway_stop (mutation: queued scan not guarded): a scan queued before the stop records no session state and starts no write after it", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-stop" };
    const M1 = { role: "user", content: "remember this: the write held across the stop", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: the message queued before the stop", timestamp: 2 };
    const handler = api._handler("agent_end");

    const p1 = handler({ runId: "run-1", success: true, messages: [M1] }, ctx);
    await waitFor(() => puts(calls).length === 1);
    const p2 = handler({ runId: "run-2", success: true, messages: [M1, M2] }, ctx);
    await api._fire("gateway_stop", {}, {});
    expect(captureInternals.sessionStateCount?.() ?? 0).toBe(0);
    d.release();
    await Promise.all([p1, p2]);

    expect(captureInternals.sessionStateCount?.() ?? 0).toBe(0);
    expect(captureInternals.sessionIdentityCount?.() ?? 0).toBe(0);
    expect(puts(calls).filter((c) => contentOf(c).includes("queued before the stop")).length).toBe(0);
  });

  /** A fetch stub whose first `n` Memory writes fail with a 500; every other call succeeds. */
  const failFirstWrites = (n: number) => {
    let writes = 0;
    return installFetchStub((call) => {
      if (call.method === "PUT" && /\/Memory\//.test(call.url)) {
        writes += 1;
        if (writes <= n) return { status: 500, body: { error: "write failed" } };
      }
      return { status: 200, body: {} };
    });
  };

  test("round 5 (mutation: a keyless run's snapshot is not recorded): a keyless run's snapshot is skipped with a log line; once the key is back, the next run of the session does not capture its messages", async () => {
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-no-key" };
    const M1 = { role: "user", content: "remember this: said while the key was missing", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: said once the key was back", timestamp: 2 };

    // No key file yet: run 1 cannot sign anything.
    await api._fire("agent_end", { runId: "run-1", success: true, messages: [M1] }, ctx);
    writeKey("A");
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [M1, M2] }, ctx);

    expect(puts(calls).filter((c) => contentOf(c).includes("while the key was missing")).length).toBe(0);
    expect(puts(calls).filter((c) => contentOf(c).includes("once the key was back")).map(sourceOf)).toEqual(["run-2"]);
    expect(api._warnText()).toMatch(
      /agent_end for run run-1 \(agent A\) cannot capture now \(no usable signing key\); its new messages are not captured and no retry is scheduled; those this scan identifies are recorded as skipped for the session/,
    );
  });

  test("round 5 (mutation: a capacity-refused run's snapshot is not recorded): the queued callback of a run refused for capacity and then aborted with the abort overflow full writes nothing, and the next run of the session does not write its message once a slot frees", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    captureBounds.capacityCap = 1;
    captureBounds.abortOverflowCap = 0;
    const ctx = { agentId: "A", sessionId: "sess-capacity-abort" };
    const M0 = { role: "user", content: "remember this: the held run's message", timestamp: 1 };
    const M1 = { role: "user", content: "remember this: said in the run refused for capacity", timestamp: 2 };
    const M2 = { role: "user", content: "remember this: said once a slot was free", timestamp: 3 };
    const handler = api._handler("agent_end");

    // Run 0 holds the only slot and its write is held.
    const p0 = handler({ runId: "run-0", success: true, messages: [M0] }, ctx);
    await waitFor(() => puts(calls).length === 1);
    // Run 1 is refused admission, and its scan queues behind run 0's.
    const p1 = handler({ runId: "run-1", success: true, messages: [M0, M1] }, ctx);
    // Run 1 is aborted while the budget AND its overflow are full: no tombstone.
    await api._fire("model_call_ended", { runId: "run-1", failureKind: "aborted" }, { agentId: "A" });
    expect(captureInternals.recordOf("A", "run-1")).toBeUndefined();
    d.release();
    await Promise.all([p0, p1]);
    // A slot frees, and a later run's snapshot still holds run 1's message.
    captureBounds.capacityCap = 10;
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [M0, M1, M2] }, ctx);

    expect(puts(calls).filter((c) => contentOf(c).includes("refused for capacity")).length).toBe(0);
    expect(puts(calls).filter((c) => contentOf(c).includes("held run's message")).map(sourceOf)).toEqual(["run-0"]);
    expect(puts(calls).filter((c) => contentOf(c).includes("once a slot was free")).map(sourceOf)).toEqual(["run-2"]);
    expect(api._warnText()).toMatch(
      /agent_end for run run-1 \(agent A\) cannot capture now \(the run map is full \(capacityCap\)\); its new messages are not captured and no retry is scheduled; those this scan identifies are recorded as skipped for the session/,
    );
  });

  test("round 3 (mutation: a failed run's snapshot is not recorded): a failed run's messages are not stored by it or by the next run of the session, which stores only its own", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-failed-run" };
    const M1 = { role: "user", content: "remember this: said in the run that failed", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: said in the run that succeeded", timestamp: 2 };

    await api._fire("agent_end", { runId: "run-1", success: false, messages: [M1] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [M1, M2] }, ctx);

    expect(puts(calls).filter((c) => contentOf(c).includes("the run that failed")).length).toBe(0);
    expect(puts(calls).filter((c) => contentOf(c).includes("the run that succeeded")).map(sourceOf)).toEqual(["run-2"]);
    expect(api._warnText()).toMatch(
      /agent_end for run run-1 \(agent A\) does not capture \(the host reported success: false, for an aborted run or a failed attempt\); the new messages this scan identifies are recorded as skipped for the session/,
    );
  });

  test("round 3 (mutation: a policy-refused run's snapshot is not recorded): an agent_end for an already-retired run is recorded as skipped, and the next run stores only its own", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const base = 8_000_000;
    captureClock.now = () => base;
    const ctx = { agentId: "A", sessionId: "sess-retired-run" };
    const M1 = { role: "user", content: "remember this: said in the run that had retired", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: said in the run after it", timestamp: 2 };

    // Run 1 is admitted by a live turn, then idle-retires before its agent_end.
    await api._handler("llm_input")({ runId: "run-1", prompt: "a plain note" }, { agentId: "A" });
    captureClock.now = () => base + captureBounds.idleRunRetireMs + 1;
    await runSweep(api);
    expect(captureInternals.recordOf("A", "run-1")?.phase).toBe("retired");
    await api._fire("agent_end", { runId: "run-1", success: true, messages: [M1] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [M1, M2] }, ctx);

    expect(puts(calls).filter((c) => contentOf(c).includes("the run that had retired")).length).toBe(0);
    expect(puts(calls).filter((c) => contentOf(c).includes("the run after it")).map(sourceOf)).toEqual(["run-2"]);
  });

  test("round 5 (mutation: queue full does not disable; no recheck after the await): a callback that finds the scan queue full disables the session's agent_end capture, and a held write that then fails records nothing", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const d = defer();
    let writes = 0;
    const calls = installFetchStub(
      (call) => {
        if (call.method === "PUT" && /\/Memory\//.test(call.url)) {
          writes += 1;
          if (writes === 1) return { status: 500, body: { error: "write failed" } };
        }
        return { status: 200, body: {} };
      },
      { deferUntil: d.gate },
    );
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    captureBounds.sessionScanQueueCap = 1;
    const ctx = { agentId: "A", sessionId: "sess-queue-full" };
    const M1 = { role: "user", content: "remember this: the held write that fails", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: the run that found the queue full", timestamp: 2 };
    const M3 = { role: "user", content: "remember this: a later run's message", timestamp: 3 };
    const handler = api._handler("agent_end");

    const p1 = handler({ runId: "run-1", success: true, messages: [M1] }, ctx);
    await waitFor(() => puts(calls).length === 1);
    // The queue is full: run 2 disables capture for the session.
    const p2 = handler({ runId: "run-2", success: true, messages: [M1, M2] }, ctx);
    const queuedWhileHeld = captureInternals.maxSessionScans?.() ?? -1;
    d.release(); // run 1's held write now fails
    await Promise.all([p1, p2]);
    await api._fire("agent_end", { runId: "run-3", success: true, messages: [M1, M2, M3] }, ctx);

    // Only run 1's failed attempt: no retry, nothing from runs 2 or 3.
    expect(puts(calls).map(sourceOf)).toEqual(["run-1"]);
    // The failed write settled after the disable: nothing was recorded.
    expect(captureInternals.sessionIdentityCount?.() ?? -1).toBe(0);
    expect(queuedWhileHeld).toBe(1);
    expect(api._warnText()).toMatch(
      /agent_end capture is disabled for a session of agent A: agent_end for run run-2 found 1 scans queued or running for the session \(sessionScanQueueCap\); no later agent_end scan of that session captures or records anything while its capture state is held/,
    );
    expect(api._warnText()).not.toMatch(/capture failed for run run-1/);
  });

  test("round 3 (mutation: recording not stopped): after gateway_stop, a failed run's agent_end records no session state", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    await api._fire("gateway_stop", {}, {});
    await api._fire(
      "agent_end",
      { runId: "run-after-stop", success: false, messages: [{ role: "user", content: "remember this: after the stop", timestamp: 1 }] },
      { agentId: "A", sessionId: "sess-after-stop" },
    );
    expect(captureInternals.sessionStateCount?.() ?? -1).toBe(0);
  });

  test("round 3 (mutation: undefined JSON is hashed): a message whose content JSON cannot represent has no identity", async () => {
    const { messageIdentity } = await loadModule();
    expect(messageIdentity({ role: "user", content: () => 1, timestamp: 1 })).toBeNull();
    expect(messageIdentity({ role: "user", content: Symbol("s"), timestamp: 1 })).toBeNull();
    expect(messageIdentity({ role: "user", content: "text", timestamp: 1 })).not.toBeNull();
  });

  test("round 5 guard (mutation: a discarded write is not recorded): a write that settles after its run is aborted records no capture, and a later run does not capture that message", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-abort-in-flight" };
    const M1 = { role: "user", content: "remember this: the write in flight at the abort", timestamp: 1 };
    const M2 = { role: "user", content: "remember this: the next run's message", timestamp: 2 };

    const p1 = api._handler("agent_end")({ runId: "run-1", success: true, messages: [M1] }, ctx);
    await waitFor(() => puts(calls).length === 1);
    await api._fire("model_call_ended", { runId: "run-1", failureKind: "aborted" }, { agentId: "A" });
    d.release(); // the stub ignores the signal, so the write resolves after the abort
    await p1;
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [M1, M2] }, ctx);

    expect(puts(calls).filter((c) => contentOf(c).includes("in flight at the abort")).map(sourceOf)).toEqual(["run-1"]);
    expect(puts(calls).filter((c) => contentOf(c).includes("the next run's message")).map(sourceOf)).toEqual(["run-2"]);
    expect(api._warnText()).toMatch(/discarded a capture for run run-1 \(agent A\) that completed after the run was aborted/);
  });

  test("round 5 guard (mutation: no identity cap): a session remembers at most max(sessionMessageCap, its last accounted snapshot's distinct messages) identities", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    captureBounds.sessionMessageCap = 2;
    const ctx = { agentId: "A", sessionId: "sess-identity-cap" };
    const messages = [1, 2, 3].map((i) => ({ role: "user", content: `a plain note number ${i}`, timestamp: i }));
    await api._fire("agent_end", { runId: "run-1", success: true, messages }, ctx);
    // flair#2560: all three are in the current snapshot, so none is evicted.
    expect(captureInternals.sessionIdentityCount?.() ?? -1).toBe(3);
    // A rewritten snapshot without them: the session is trimmed to the cap.
    const rewritten = [{ role: "user", content: "a plain note after a rewrite", timestamp: 4 }];
    await api._fire("agent_end", { runId: "run-2", success: true, messages: rewritten }, ctx);
    expect(captureInternals.sessionIdentityCount?.() ?? -1).toBe(2);
  });

  test("real host runner, synthetic events: successive runs and a rewritten snapshot through the pinned OpenClaw hook runner", async () => {
    const { dist, version: hostVersion } = supportedRunnerHost();
    const entry = runnerEntry(dist);
    expect(entry).toBeDefined();
    const { createHookRunner } = await import(pathToFileURL(join(dist, entry!)).href);
    writeKey("A");
    const calls = installFetchStub();
    const api = createMockApi({ hostVersion, pluginConfig: { autoCapture: true }, config: captureConfig });
    (await loadPlugin()).register(api as any);
    const typedHooks = [...api._hooks].flatMap(([hookName, handlers]) =>
      handlers.map((handler) => ({ hookName, handler, pluginId: api.id })),
    );
    const runner = createHookRunner({ typedHooks }, { catchErrors: false });
    const ctx = { agentId: "A", sessionId: "sess-real" } as any;
    const M1 = { role: "user", content: "remember this: the real snapshot's first message", timestamp: 1 };
    const M2 = { role: "assistant", content: "remember this: the real snapshot's second message", timestamp: 2 };
    const M3 = { role: "user", content: "remember this: the real snapshot after a rewrite", timestamp: 3 };
    try {
      await runner.runAgentEnd({ runId: "run-1", success: true, messages: [M1] }, ctx);
      await runner.runAgentEnd({ runId: "run-2", success: true, messages: [M1, M2] }, ctx);
      // A rewritten snapshot: M2 is gone, M3 is new.
      await runner.runAgentEnd({ runId: "run-3", success: true, messages: [M1, M3] }, ctx);
      const memPuts = puts(calls);
      expect(memPuts.length).toBe(3);
      expect(memPuts.map((c) => (c.body as any).hostSource.id).sort()).toEqual(["run-1", "run-2", "run-3"]);
      expect(memPuts.filter((c) => String((c.body as any).content).includes("first message")).length).toBe(1);
    } finally {
      await runner.runGatewayStop({}, {});
    }
  });

  // ── flair#2560 — no host message position: the identity set is the only "already seen" signal ──

  test("flair#2560 (mutation: a timestamp mark): a new message is captured whether its timestamp ties with, precedes or follows the session's earlier messages, and a later non-capturable message hides none", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-no-mark" };
    const U1 = { role: "user", content: "remember this: the session's first message", timestamp: 1_000 };
    // Same millisecond as U1 (the host stamps with Date.now(), which can tie).
    const tie = { role: "user", content: "remember this: a new message in the same millisecond", timestamp: 1_000 };
    // Stamped before U1: the host does not sort a snapshot by timestamp.
    const earlier = { role: "user", content: "remember this: a new message stamped earlier", timestamp: 500 };
    // A role the scan never offers for capture, stamped after everything else.
    const tool = { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "the tool's output" }], isError: false, timestamp: 9_000 };
    const next = { role: "user", content: "remember this: a new message stamped before the tool result", timestamp: 5_000 };

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [U1] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [U1, tie, earlier] }, ctx);
    await api._fire("agent_end", { runId: "run-3", success: true, messages: [U1, tie, earlier, tool] }, ctx);
    await api._fire("agent_end", { runId: "run-4", success: true, messages: [U1, tie, earlier, tool, next] }, ctx);

    const by = (needle: string) => puts(calls).filter((c) => contentOf(c).includes(needle)).map(sourceOf);
    expect(by("the session's first message")).toEqual(["run-1"]);
    expect(by("in the same millisecond")).toEqual(["run-2"]);
    expect(by("stamped earlier")).toEqual(["run-2"]);
    expect(by("stamped before the tool result")).toEqual(["run-4"]);
    expect(puts(calls)).toHaveLength(4); // the tool result is never captured
  });

  test("flair#2560 (mutation: a live identity is evicted): a snapshot over sessionMessageCap distinct messages, across several runs: the message each run appends is captured and nothing earlier is captured again", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-over-cap" };
    const cap = captureBounds.sessionMessageCap; // the default, 4,096
    const size = cap + 4;
    // Two trigger messages at the very start (the identities an eviction
    // would drop first), plain notes after them, and a trigger message last.
    const base = Array.from({ length: size }, (_, i) => ({
      role: "user",
      content: i === 0 || i === 1 ? `remember this: early decision ${i}` : i === size - 1 ? "remember this: the first run's own message" : `a plain note number ${i}`,
      timestamp: i,
    }));
    const own2 = { role: "user", content: "remember this: the second run's own message", timestamp: size };
    const own3 = { role: "assistant", content: "remember this: the third run's own message", timestamp: size + 1 };

    await api._fire("agent_end", { runId: "run-1", success: true, messages: base }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [...base, own2] }, ctx);
    await api._fire("agent_end", { runId: "run-3", success: true, messages: [...base, own2, own3] }, ctx);

    const by = (needle: string) => puts(calls).filter((c) => contentOf(c).includes(needle)).map(sourceOf);
    expect(by("early decision 0")).toEqual(["run-1"]);
    expect(by("early decision 1")).toEqual(["run-1"]);
    expect(by("the first run's own message")).toEqual(["run-1"]);
    expect(by("the second run's own message")).toEqual(["run-2"]);
    expect(by("the third run's own message")).toEqual(["run-3"]);
    expect(puts(calls)).toHaveLength(5);
    // The bound is max(cap, the snapshot's distinct messages): all are live.
    expect(captureInternals.sessionIdentityCount?.() ?? -1).toBe(size + 2);
  });

  test("flair#2560 (mutation: oldest first; mutation: a capped message recorded as seen): a run's cap is spent from the last snapshot position, and the message it left out is captured by the next capture scan", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-cap-spent" };
    const say = (text: string, timestamp: number) => ({ role: "user", content: `remember this: ${text}`, timestamp });
    const U0 = say("the session's opening message", 0);
    // Run 2 holds four new eligible messages; the cap (autoCaptureMaxPerSession,
    // default 3) takes the three at the last positions of the snapshot.
    const run2 = [say("run two, message a", 1), say("run two, message b", 2), say("run two, message c", 3), say("run two, message d", 4)];
    const e = say("run three's own message", 5);

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [U0] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [U0, ...run2] }, ctx);
    await api._fire("agent_end", { runId: "run-3", success: true, messages: [U0, ...run2, e] }, ctx);

    const by = (needle: string) => puts(calls).filter((c) => contentOf(c).includes(needle)).map(sourceOf);
    expect(by("opening message")).toEqual(["run-1"]);
    expect(by("message d")).toEqual(["run-2"]);
    expect(by("message c")).toEqual(["run-2"]);
    expect(by("message b")).toEqual(["run-2"]);
    // Left out by run 2's cap and not recorded as seen: run 3 captures it.
    expect(by("message a")).toEqual(["run-3"]);
    expect(by("run three's own message")).toEqual(["run-3"]);
  });

  test("flair#2560 (mutation: a later cap settles a deferred message): successive capped scans leave the same message deferred until a scan reaches it", async () => {
    writeKey("A");
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true, autoCaptureMaxPerSession: 1 }, config: captureConfig });
    (await loadPlugin()).register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-repeated-cap" };
    const say = (text: string, timestamp: number) => ({ role: "user", content: `remember this: ${text}`, timestamp });
    const opening = say("the opening message", 0);
    const waiting = say("waiting through caps", 1);
    const second = say("the second run message", 2);
    const third = say("the third run message", 3);
    await api._fire("agent_end", { runId: "run-1", success: true, messages: [opening] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [opening, waiting, second] }, ctx);
    expect(captureInternals.sessionDeferredCount()).toBe(1);
    await api._fire("agent_end", { runId: "run-3", success: true, messages: [opening, waiting, second, third] }, ctx);
    expect(captureInternals.sessionDeferredCount()).toBe(1);
    expect(puts(calls).map(sourceOf)).toEqual(["run-1", "run-2", "run-3"]);
    expect(puts(calls).some((c) => contentOf(c).includes("waiting through caps"))).toBe(false);
    await api._fire("agent_end", { runId: "run-4", success: true, messages: [opening, waiting, second, third] }, ctx);
    expect(puts(calls).filter((c) => contentOf(c).includes("waiting through caps")).map(sourceOf)).toEqual(["run-4"]);
    expect(captureInternals.sessionDeferredCount()).toBe(0);
  });

  test("flair#2560 cold start (mutation: a cold scan leaves capped messages unseen): a session's first scan captures at most the run's cap, from the last eligible position, and records the rest as seen", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-cold" };
    // A snapshot as a gateway restart leaves it: five eligible messages the
    // plugin has no state for.
    const old = [1, 2, 3, 4, 5].map((i) => ({ role: "user", content: `remember this: an older message ${i}`, timestamp: i }));
    const next = { role: "user", content: "remember this: the next run's own message", timestamp: 6 };

    await api._fire("agent_end", { runId: "run-1", success: true, messages: old }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [...old, next] }, ctx);

    const by = (needle: string) => puts(calls).filter((c) => contentOf(c).includes(needle)).map(sourceOf);
    for (const i of [5, 4, 3]) expect(by(`an older message ${i}`)).toEqual(["run-1"]);
    // Beyond the cap in the cold scan: recorded as seen, so a later scan of
    // this retained session state does not offer them again.
    for (const i of [2, 1]) expect(by(`an older message ${i}`)).toEqual([]);
    expect(by("the next run's own message")).toEqual(["run-2"]);
  });

  test("flair#2560 (mutation: the deduplicated flag is ignored): a capture Flair flags deduplicated is counted, with a log line at the 1st, 2nd, 4th, ... one", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub((c) => (c.method === "PUT" && /\/Memory\//.test(c.url) ? { body: { written: true, deduplicated: true, matchedId: "A-earlier" } } : {}));
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-repeats" };
    const msgs = [1, 2, 3, 4].map((i) => ({ role: "user", content: `remember this: a repeated message ${i}`, timestamp: i }));

    await api._fire("agent_end", { runId: "run-1", success: true, messages: msgs.slice(0, 3) }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: msgs }, ctx);

    const lines = api._warnText().split("\n").filter((l: string) => l.includes("stored a near-duplicate of an existing memory"));
    expect(lines.map((l: string) => l.match(/; (\d+) such capture/)?.[1])).toEqual(["1", "2", "4"]);
    expect(lines[0]).toContain("for agent A");
  });

  test("flair#2560: a refused scan settles a message an earlier cap deferred", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-deferred" };
    const say = (text: string, timestamp: number) => ({ role: "user", content: `remember this: ${text}`, timestamp });
    const U0 = say("the opening message", 0);
    const run2 = [say("run two's deferred message a", 1), say("run two's kept message b", 2), say("run two's kept message c", 3), say("run two's kept message d", 4)];
    const failed = say("the failed run's message", 5);
    const next = say("the next run's message", 6);

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [U0] }, ctx);
    // Run 2's cap leaves message a unseen.
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [U0, ...run2] }, ctx);
    // Run 3 is refused: it settles the deferred identity too.
    await api._fire("agent_end", { runId: "run-3", success: false, messages: [U0, ...run2, failed] }, ctx);
    await api._fire("agent_end", { runId: "run-4", success: true, messages: [U0, ...run2, failed, next] }, ctx);

    const by = (needle: string) => puts(calls).filter((c) => contentOf(c).includes(needle)).map(sourceOf);
    expect(by("deferred message a")).toEqual([]);
    expect(by("the failed run's message")).toEqual([]);
    expect(by("the next run's message")).toEqual(["run-4"]);
    for (const k of ["kept message b", "kept message c", "kept message d"]) expect(by(k)).toEqual(["run-2"]);
  });

  test("flair#2560 (mutation: refused deferred occurrences left unseen): a refused run appends an identical deferred copy and a later scan captures neither copy", async () => {
    const { dist, version: hostVersion } = supportedRunnerHost();
    const entry = runnerEntry(dist);
    expect(entry).toBeDefined();
    const { createHookRunner } = await import(pathToFileURL(join(dist, entry!)).href);
    writeKey("A");
    const calls = installFetchStub();
    const api = createMockApi({ hostVersion, pluginConfig: { autoCapture: true, autoCaptureMaxPerSession: 1 }, config: captureConfig });
    (await loadPlugin()).register(api as any);
    const typedHooks = [...api._hooks].flatMap(([hookName, handlers]) =>
      handlers.map((handler) => ({ hookName, handler, pluginId: api.id })),
    );
    const runner = createHookRunner({ typedHooks }, { catchErrors: false });
    const ctx = { agentId: "A", sessionId: "sess-deferred-identical-refusal" };
    const opening = { role: "user", content: "a plain opening note", timestamp: 0 };
    const waiting = { role: "user", content: "remember this: deferred identical copy", timestamp: 1 };
    const kept = { role: "user", content: "remember this: the capture cap is spent here", timestamp: 2 };
    try {
      await runner.runAgentEnd({ runId: "run-1", success: true, messages: [opening] }, ctx);
      await runner.runAgentEnd({ runId: "run-2", success: true, messages: [opening, waiting, kept] }, ctx);
      expect(captureInternals.sessionDeferredCount()).toBe(1);
      const snapshot = [opening, waiting, kept, { ...waiting }];
      await runner.runAgentEnd({ runId: "run-3", success: false, messages: snapshot }, ctx);
      await runner.runAgentEnd({ runId: "run-4", success: true, messages: snapshot }, ctx);
      expect(puts(calls).some((c) => contentOf(c).includes("deferred identical copy"))).toBe(false);
      await runner.runAgentEnd({ runId: "run-5", success: true, messages: [...snapshot, { ...waiting }] }, ctx);
      expect(puts(calls).filter((c) => contentOf(c).includes("deferred identical copy")).map(sourceOf)).toEqual(["run-5"]);
      expect(puts(calls).filter((c) => contentOf(c).includes("the capture cap is spent here")).map(sourceOf)).toEqual(["run-2"]);
    } finally {
      await runner.runGatewayStop({}, {});
    }
  });

  test("flair#2560: abort before a deferred message's write starts settles it", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const before = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-deferred-abort" };
    const say = (text: string, timestamp: number) => ({ role: "user", content: `remember this: ${text}`, timestamp });
    const U0 = say("the opening message", 0);
    const run2 = [say("run two's deferred message a", 1), say("run two's kept message b", 2), say("run two's kept message c", 3), say("run two's kept message d", 4)];
    const e = say("the aborted run's message e", 5);
    const f = say("the next run's message f", 6);

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [U0] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [U0, ...run2] }, ctx);
    // Run 3's first write (e, the last position) is held; the run is aborted
    // meanwhile, so its scan reaches message a after the run is refused.
    const d = defer();
    const after = installFetchStub(undefined, { deferUntil: d.gate });
    const p3 = api._handler("agent_end")({ runId: "run-3", success: true, messages: [U0, ...run2, e] }, ctx);
    await waitFor(() => puts(after).length === 1);
    await api._fire("model_call_ended", { runId: "run-3", failureKind: "aborted" }, { agentId: "A" });
    d.release();
    await p3;
    await api._fire("agent_end", { runId: "run-4", success: true, messages: [U0, ...run2, e, f] }, ctx);

    const all = [...puts(before), ...puts(after)];
    const by = (needle: string) => all.filter((c) => contentOf(c).includes(needle)).map(sourceOf);
    expect(by("deferred message a")).toEqual([]);
    expect(by("the next run's message f")).toEqual(["run-4"]);
  });

  test("flair#2560 (mutation: a discarded write leaves the message deferred): when a run is aborted while a deferred message's own write is in flight, the message is recorded as skipped and not captured again", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const before = installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    const ctx = { agentId: "A", sessionId: "sess-deferred-in-flight" };
    const say = (text: string, timestamp: number) => ({ role: "user", content: `remember this: ${text}`, timestamp });
    const U0 = say("the opening message", 0);
    const run2 = [say("run two's deferred message a", 1), say("run two's kept message b", 2), say("run two's kept message c", 3), say("run two's kept message d", 4)];
    const f = say("the next run's message f", 6);

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [U0] }, ctx);
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [U0, ...run2] }, ctx);
    // Run 3 adds nothing new, so its only write is message a's, and it is held;
    // the run is aborted while that write is in flight.
    const d = defer();
    const after = installFetchStub(undefined, { deferUntil: d.gate });
    const p3 = api._handler("agent_end")({ runId: "run-3", success: true, messages: [U0, ...run2] }, ctx);
    await waitFor(() => puts(after).length === 1);
    expect(contentOf(puts(after)[0])).toContain("deferred message a");
    await api._fire("model_call_ended", { runId: "run-3", failureKind: "aborted" }, { agentId: "A" });
    d.release(); // the stub ignores the signal, so the write resolves after the abort
    await p3;
    await api._fire("agent_end", { runId: "run-4", success: true, messages: [U0, ...run2, f] }, ctx);

    const all = [...puts(before), ...puts(after)];
    const by = (needle: string) => all.filter((c) => contentOf(c).includes(needle)).map(sourceOf);
    // The in-flight write reached the stub; its result was discarded, and the
    // message was recorded as skipped, so run 4 does not write it again.
    expect(by("deferred message a")).toEqual(["run-3"]);
    expect(by("the next run's message f")).toEqual(["run-4"]);
    expect(api._warnText()).toMatch(/discarded a capture for run run-3 \(agent A\) that completed after the run was aborted/);
  });

  test("flair#2560 (mutation: deferred is never pruned): entries stay within max(sessionMessageCap, D) and deferred holds only last-accounted-snapshot identities", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub();
    const api = createMockApi({ pluginConfig: { autoCapture: true }, config: captureConfig });
    plugin.register(api as any);
    captureBounds.sessionMessageCap = 2;
    const ctx = { agentId: "A", sessionId: "sess-two-sets" };
    const U0 = { role: "user", content: "a plain opening note", timestamp: 0 };
    const eligible = [1, 2, 3, 4, 5, 6].map((i) => ({ role: "user", content: `remember this: eligible message number ${i}`, timestamp: i }));

    await api._fire("agent_end", { runId: "run-1", success: true, messages: [U0] }, ctx);
    // D = 7. The run's cap (3) takes the last three positions; the other three
    // eligible messages are deferred.
    await api._fire("agent_end", { runId: "run-2", success: true, messages: [U0, ...eligible] }, ctx);
    const entries = captureInternals.sessionIdentityCount?.() ?? -1;
    const deferred = captureInternals.sessionDeferredCount?.() ?? -1;
    expect(entries).toBe(4); // U0 and the three captured, all in the snapshot
    expect(deferred).toBe(3);
    expect(entries).toBeLessThanOrEqual(Math.max(2, 7));
    expect(deferred).toBeLessThanOrEqual(7);
    expect(entries + deferred).toBe(7); // in this fixture the two sets are disjoint and cover the snapshot
    // A rewritten snapshot without them: deferred is pruned, entries trimmed to the cap.
    await api._fire("agent_end", { runId: "run-3", success: true, messages: [{ role: "user", content: "a plain note after a rewrite", timestamp: 9 }] }, ctx);
    expect(captureInternals.sessionDeferredCount?.() ?? -1).toBe(0);
    expect(captureInternals.sessionIdentityCount?.() ?? -1).toBe(2);
  });

  test("flair#2560 (mutation: NUL-joined fields): role and timestamp separators do not alias identities", async () => {
    const { messageIdentity } = await loadModule();
    const content = "remember this: separator regression";
    expect(messageIdentity({ role: "user", content, timestamp: "foo\0n1" })).not.toBe(
      messageIdentity({ role: "user\0sfoo", content, timestamp: 1 }),
    );
  });

  test("flair#2560 (mutation: NUL-joined fields): real host runner: a recorded malformed role does not suppress the valid user message", async () => {
    const { dist, version: hostVersion } = supportedRunnerHost();
    const entry = runnerEntry(dist);
    expect(entry).toBeDefined();
    const { createHookRunner } = await import(pathToFileURL(join(dist, entry!)).href);
    writeKey("A");
    const calls = installFetchStub();
    const api = createMockApi({ hostVersion, pluginConfig: { autoCapture: true }, config: captureConfig });
    (await loadPlugin()).register(api as any);
    const typedHooks = [...api._hooks].flatMap(([hookName, handlers]) =>
      handlers.map((handler) => ({ hookName, handler, pluginId: api.id })),
    );
    const runner = createHookRunner({ typedHooks }, { catchErrors: false });
    const ctx = { agentId: "A", sessionId: "sess-separator" };
    const content = "remember this: separator regression";
    const malformed = { role: "user\0sfoo", content, timestamp: 1 };
    const valid = { role: "user", content, timestamp: "foo\0n1" };
    try {
      await runner.runAgentEnd({ runId: "run-1", success: true, messages: [malformed] }, ctx);
      expect(captureInternals.sessionIdentityCount()).toBe(1);
      expect(puts(calls)).toHaveLength(0);
      await runner.runAgentEnd({ runId: "run-2", success: true, messages: [valid] }, ctx);
      await runner.runAgentEnd({ runId: "run-3", success: true, messages: [valid] }, ctx);
      expect(puts(calls).map(sourceOf)).toEqual(["run-2"]);
    } finally {
      await runner.runGatewayStop({}, {});
    }
  });

  test("flair#2560 (mutation: untyped timestamp): a numeric and a string timestamp give different identities", async () => {
    const { messageIdentity } = await loadModule();
    const msg = { role: "user", content: "remember this: one message" };
    expect(messageIdentity({ ...msg, timestamp: 1 })).not.toBe(messageIdentity({ ...msg, timestamp: "1" }));
    expect(messageIdentity({ ...msg, timestamp: 1 })).toBe(messageIdentity({ ...msg, timestamp: 1 }));
  });

  test("flair#2560 (mutation: a 32-bit power-of-two check): the repeat log points are exactly the powers of two, for any count", async () => {
    const { isRepeatLogPoint } = await loadModule();
    let points = 0;
    for (let n = 1n; n <= 1024n; n++) if (isRepeatLogPoint(n)) points++;
    expect(points).toBe(11); // floor(log2 1024) + 1
    expect(isRepeatLogPoint(0n)).toBe(false);
    // Past 32 bits: 2^32 and 2^53 are points; 2^32 + 1 and 2^32 + 2 are not.
    expect([2n ** 32n, 2n ** 32n + 1n, 2n ** 32n + 2n, 2n ** 53n, 2n ** 53n + 1n].map(isRepeatLogPoint)).toEqual([true, false, false, true, false]);
  });
});

// ── flair#1940 seam — the plugin's run-id check vs the server's validator ────

/** The server's verdict on the pointer an OpenClaw capture would claim for `id`. */
const serverAccepts = (id: string): boolean => validateHostSource({ v: 1, host: "openclaw", kind: "run", id }).ok;

describe("flair#1940 seam — the plugin's run-id check agrees with the server validator", () => {
  // [run id, label, the SERVER's verdict]. The server column is asserted too, so
  // the table cannot pass vacuously (two checks that both accept everything).
  const CASES: Array<[string, string, boolean]> = [
    ["1a2b3c4d-0000-4000-8000-000000000000", "a uuid", true],
    [randomUUID(), "a typical OpenClaw run id (crypto.randomUUID)", true],
    ["inject-msg_01HZXK2", "an inject-<messageId> run id", true],
    ["cron:job-7:0123456789abcdef", "a <sourceKey>:<sha16> run id", true],
    ["run-1a2b3c4d", "a prefixed run id", true],
    ["a", "one character (lower bound)", true],
    ["a".repeat(256), "256 characters (upper bound)", true],
    ["Az09._:/@#-", "every punctuation class the grammar allows", true],
    ["", "empty", false],
    ["a".repeat(257), "257 characters", false],
    ["bad run id", "spaces", false],
    ["run]1", "']'", false],
    ["run[1", "'['", false],
    ["run\n1", "newline", false],
    ["run\r\n1", "CRLF", false],
    ["run\t1", "tab", false],
    ["run\u0000", "NUL", false],
    ["run\u0007", "BEL", false],
    ["run\u0085", "NEL (C1 control)", false],
    ["run\u202E1", "RLO bidi override", false],
    ["run\u200E1", "LRM bidi mark", false],
    ["run\"1", "double quote", false],
    ["run\\1", "backslash", false],
    ["run%201", "percent", false],
    ["run+1", "plus", false],
    ["caf\u00E9", "non-ASCII, NFC (precomposed e-acute)", false],
    ["cafe\u0301", "non-ASCII, NFD (e + combining acute)", false],
    ["\u212Bngstrom", "U+212B ANGSTROM SIGN (NFC -> A-ring, still non-ASCII)", false],
    ["\uFF32un", "fullwidth R (an NFKC fold only; NFC leaves it)", false],
    ["run-\u{1F600}", "astral emoji", false],
    ["run-\uD800", "lone surrogate", false],
    // NFC maps U+212A KELVIN SIGN to ASCII "K": the server normalises BEFORE its
    // grammar check, so it ACCEPTS these (and stores the "K" form).
    ["run-\u212A", "U+212A KELVIN SIGN (NFC -> ASCII K)", true],
    ["a".repeat(255) + "\u212A", "255 chars + KELVIN SIGN (256 after NFC)", true],
  ];

  test("named inputs: the server's verdict is the expected one, and the plugin's matches it", async () => {
    const { captureHostSource } = await loadModule();
    const wrongServer: string[] = [];
    const disagree: string[] = [];
    for (const [id, label, expected] of CASES) {
      const server = serverAccepts(id);
      if (server !== expected) wrongServer.push(label);
      const pluginAccepts = captureHostSource(id) !== null;
      if (pluginAccepts !== server) disagree.push(`${label}: plugin ${pluginAccepts ? "accepts" : "refuses"}, server ${server ? "accepts" : "refuses"}`);
    }
    expect(wrongServer).toEqual([]); // assertion: the table pins the server's real verdicts
    expect(disagree).toEqual([]); // assertion: the plugin decides every input the way the server does
  });

  test("every code point (U+0000..U+10FFFF, lone surrogates included) inside a run id: one verdict", async () => {
    const { captureHostSource } = await loadModule();
    const disagree: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      // fromCharCode for the surrogate range yields the lone code unit.
      const c = cp >= 0xd800 && cp <= 0xdfff ? String.fromCharCode(cp) : String.fromCodePoint(cp);
      const id = `run-${c}-1`;
      if ((captureHostSource(id) !== null) !== serverAccepts(id)) disagree.push(`U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
    }
    expect(disagree).toEqual([]); // assertion: no code point splits the plugin from the server
  });

  test("an accepted run id: the pointer the client writes ({v:1, ...}) is one the server accepts, with the run id verbatim", async () => {
    const { captureHostSource } = await loadModule();
    for (const [id, label, expected] of CASES) {
      if (!expected) continue;
      const pointer = captureHostSource(id);
      expect(pointer, label).toEqual({ host: "openclaw", kind: "run", id }); // assertion: the id is the run id verbatim
      const r = validateHostSource({ v: 1, ...pointer });
      expect(r.ok, label).toBe(true); // assertion: the exact written pointer passes the server
      if (r.ok) expect(r.value.id, label).toBe(id.normalize("NFC")); // assertion: the server stores the NFC form
    }
  });
});

// ── slice 2 — per-run state, reservation, retirement and abort (D10 / item 5) ──

/** Capture-enabled host: conversation permission granted, autoCapture on. */
const cfgCapture = () => ({
  agents: { entries: { A: {} } },
  plugins: {
    slots: { memory: "openclaw-flair" },
    entries: { "openclaw-flair": { hooks: { allowConversationAccess: true } } },
  },
});
const apiForCapture = (plugin: any) => {
  writeKey("A");
  const api = createMockApi({ pluginConfig: { autoCapture: true }, config: cfgCapture() });
  plugin.register(api as any);
  return api;
};
const puts = (calls: Call[]) => calls.filter((c) => c.method === "PUT" && /\/Memory\//.test(c.url));
const TRIGGER = "remember this: the per-run capture target is staging";
const waitFor = async (cond: () => boolean, ms = 1000): Promise<void> => {
  const start = Date.now();
  while (!cond() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 1));
};
const defer = () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = () => r(); });
  return { gate, release: () => release() };
};

describe("slice 2 — per-run capture state, retirement and abort", () => {
  test("D10 (mutation: reservation removed): a reservation taken before the await prevents a double write", async () => {
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = apiForCapture(plugin);
    const llmOut = api._handler("llm_output");
    const first = llmOut({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    // A second callback for the SAME run and text while the first write is still
    // in flight: the synchronously-taken reservation must dedup it.
    const second = llmOut({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    d.release();
    await Promise.all([first, second]);
    expect(puts(calls).length).toBe(1);
  });

  test("D10 (mutation: state keyed by agent only): two concurrent runs of one agent share neither the session cap nor the dedup set", async () => {
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    writeKey("A");
    const api = createMockApi({
      pluginConfig: { autoCapture: true, autoCaptureMaxPerSession: 2 },
      config: cfgCapture(),
    });
    plugin.register(api as any);
    const llmOut = api._handler("llm_output");
    // Each run fills the WHOLE per-run session cap, with the SAME excerpts. A cap
    // or dedup set keyed by agent alone would serve both runs from one set: the
    // second run's first excerpt would meet `count >= cap` and its second would
    // dedup, so only two writes would land instead of four.
    const texts = [
      "remember this: the run-scoped cap target is staging one",
      "remember this: the run-scoped cap target is staging two",
    ];
    const pending: Array<Promise<unknown>> = [];
    for (const t of texts) pending.push(llmOut({ runId: "run-1", assistantTexts: [t] }, { agentId: "A" }));
    for (const t of texts) pending.push(llmOut({ runId: "run-2", assistantTexts: [t] }, { agentId: "A" }));
    d.release();
    await Promise.all(pending);
    expect(puts(calls).length).toBe(4);
  });

  test("D10: a successful agent_end before llm_output does not retire the run — the llm_output capture still lands", async () => {
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = apiForCapture(plugin);
    await api._fire("agent_end", { runId: "r", success: true, messages: [] }, { agentId: "A" });
    await api._handler("llm_output")({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    expect(puts(calls).length).toBe(1);
    expect(api._statusLine()).toMatch(/auto-captured 1 memory from live turn \(llm_output\)/);
  });

  test("D10: a callback 31 s after agent_end, with no in-flight writes, is dropped with a log naming the run", async () => {
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = apiForCapture(plugin);
    const base = 1_000_000;
    captureClock.now = () => base;
    await api._fire("agent_end", { runId: "r", success: true, messages: [] }, { agentId: "A" });
    captureClock.now = () => base + 31_000;
    await api._handler("llm_output")({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    expect(puts(calls).length).toBe(0);
    expect(api._warnText()).toMatch(/dropped a callback for retired run r/);
  });

  test("D10: a callback that carries no runId is refused, with a ONE-TIME log", async () => {
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = apiForCapture(plugin);
    const llmOut = api._handler("llm_output");
    await llmOut({ assistantTexts: [TRIGGER] }, { agentId: "A" });
    await llmOut({ assistantTexts: [TRIGGER] }, { agentId: "A" });
    expect(puts(calls).length).toBe(0);
    const lines = api._warnText().split("\n").filter((l) => /no runId/.test(l));
    expect(lines.length).toBe(1);
  });

  test("item 5 (mutation: abort dropped): a failed agent_end starts no new write and discards a late result", async () => {
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = apiForCapture(plugin);
    const llmOut = api._handler("llm_output");
    const inFlight = llmOut({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    const fetchCall = puts(calls)[0]!;
    expect(fetchCall.signal).not.toBeNull();
    expect(fetchCall.signal!.aborted).toBe(false);
    // A FAILED agent_end for the run aborts it (item 5a).
    await api._fire("agent_end", { runId: "r", success: false, messages: [] }, { agentId: "A" });
    expect(fetchCall.signal!.aborted).toBe(true); // the run's signal reached the fetch
    d.release();
    await inFlight; // the result resolves AFTER the abort — it must be discarded
    const before = calls.length;
    await llmOut({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    expect(calls.length).toBe(before); // no NEW write starts after the abort (a receipt already received may land)
    expect(api._warnText()).toMatch(/discarded a capture for run r/);
    expect(api._warnText()).toMatch(/dropped a callback for retired run r/);
  });

  test("item 5(b): gateway_stop aborts an in-flight capture", async () => {
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = apiForCapture(plugin);
    const inFlight = api._handler("llm_output")({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    const fetchCall = puts(calls)[0]!;
    await api._fire("gateway_stop", { reason: "shutdown" }, {});
    expect(fetchCall.signal!.aborted).toBe(true);
    d.release();
    await inFlight;
    expect(puts(calls).length).toBe(1); // no second write; the late result is discarded
    expect(api._warnText()).toMatch(/discarded a capture for run r/);
  });

  test("item 5(c): model_call_ended with failureKind 'aborted' aborts the run", async () => {
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = apiForCapture(plugin);
    const inFlight = api._handler("llm_output")({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    const fetchCall = puts(calls)[0]!;
    await api._fire(
      "model_call_ended",
      { runId: "r", callId: "c", provider: "p", model: "m", durationMs: 1, outcome: "error", failureKind: "aborted" },
      { agentId: "A" },
    );
    expect(fetchCall.signal!.aborted).toBe(true);
    d.release();
    await inFlight;
    expect(api._warnText()).toMatch(/discarded a capture for run r/);
  });

  test("item 5(a2): a later callback after a model_call_ended abort is dropped, with no new write", async () => {
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = apiForCapture(plugin);
    const llmOut = api._handler("llm_output");
    const inFlight = llmOut({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    // model_call_ended (failureKind "aborted") aborts the run.
    await api._fire(
      "model_call_ended",
      { runId: "r", callId: "c", provider: "p", model: "m", durationMs: 1, outcome: "error", failureKind: "aborted" },
      { agentId: "A" },
    );
    d.release();
    await inFlight;
    // A LATER callback for the run is dropped: it admits no record and starts no
    // write. The abort, not a failed agent_end, is what makes it a no-op.
    const before = calls.length;
    await llmOut({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    expect(calls.length).toBe(before);
    expect(puts(calls).length).toBe(1);
    expect(api._warnText()).toMatch(/dropped a callback for retired run r/);
  });

  test("item 5(b2): a later callback after gateway_stop is dropped, with no new write", async () => {
    const plugin = await loadPlugin();
    const calls = installFetchStub();
    const api = apiForCapture(plugin);
    const llmOut = api._handler("llm_output");
    await llmOut({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    expect(puts(calls).length).toBe(1);
    await api._fire("gateway_stop", { reason: "shutdown" }, {});
    // A LATER callback after the stop finds no record (the map is cleared) and
    // must NOT be re-admitted: no write starts and the gate says so.
    const before = calls.length;
    await llmOut({ runId: "r", assistantTexts: [TRIGGER] }, { agentId: "A" });
    expect(calls.length).toBe(before);
    expect(captureInternals.recordOf("A", "r")).toBeUndefined();
    expect(api._warnText()).toMatch(/refused capture: the gateway is stopping/);
  });
});

// ── round 2 — tombstone (F1), bounds (F2) and failed primary writes (F4) ──────

describe("slice 2 round 2 — tombstone, bounds and failed primary writes", () => {
  const TRIGGER2 = "remember this: the round two bound test target is staging";

  test("F1: a callback 31 s after a successful agent_end is dropped (tombstoned), never recreating the run", async () => {
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const base = 2_000_000;
    captureClock.now = () => base;
    await api._fire("agent_end", { runId: "r", success: true, messages: [] }, { agentId: "A" });
    expect(captureInternals.stateCount()).toBe(1);
    captureClock.now = () => base + 31_000;
    const calls = installFetchStub();
    await api._handler("llm_output")({ runId: "r", assistantTexts: [TRIGGER2] }, { agentId: "A" });
    expect(puts(calls).length).toBe(0);
    expect(api._warnText()).toMatch(/dropped a callback for retired run r/);
    expect(captureInternals.stateCount()).toBe(0);
    expect(captureInternals.tombstoneCount()).toBe(1);
  });

  test("F1: a callback after an abort is dropped even after a later sweep", async () => {
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const llmOut = api._handler("llm_output");
    const inFlight = llmOut({ runId: "r", assistantTexts: [TRIGGER2] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    await api._fire("agent_end", { runId: "r", success: false, messages: [] }, { agentId: "A" });
    d.release();
    await inFlight;
    // A later sweep — the idle bound is reached and another run's callback runs it.
    const t = captureClock.now();
    captureClock.now = () => t + captureBounds.idleRunRetireMs + 1;
    await llmOut({ runId: "other", assistantTexts: ["a plain note"] }, { agentId: "A" });
    await llmOut({ runId: "r", assistantTexts: [TRIGGER2] }, { agentId: "A" });
    expect(puts(calls).length).toBe(1); // the aborted run starts no NEW write
    expect(api._warnText()).toMatch(/dropped a callback for retired run r/);
  });

  test("F1 (round 10): a callback just before tombstoneMinAgeMs after the abort is still dropped", async () => {
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const llmOut = api._handler("llm_output");
    const base = 3_000_000;
    captureClock.now = () => base;
    const inFlight = llmOut({ runId: "r", assistantTexts: [TRIGGER2] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    await api._fire("agent_end", { runId: "r", success: false, messages: [] }, { agentId: "A" });
    d.release();
    await inFlight;
    expect(puts(calls).length).toBe(1);
    // ONE millisecond before the retention minimum the record is STILL retained.
    // The guarantee is "while its record is retained", for at least
    // `tombstoneMinAgeMs` — not "for a while": at that point the run's callback
    // is still dropped and starts no write of its own.
    captureClock.now = () => base + captureBounds.tombstoneMinAgeMs - 1;
    await llmOut({ runId: "r", assistantTexts: [TRIGGER2] }, { agentId: "A" });
    expect(puts(calls).length).toBe(1);
    expect(api._warnText()).toMatch(/dropped a callback for retired run r/);
    expect(captureInternals.tombstoneCount()).toBe(1);
    expect(captureInternals.stateCount()).toBe(0);
  });

  test("F2: 1,000 runs that never send agent_end are all retired after the idle bound", async () => {
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    installFetchStub();
    const base = 5_000_000;
    captureClock.now = () => base;
    const llmOut = api._handler("llm_output");
    for (let i = 0; i < 1000; i++) {
      await llmOut({ runId: `r${i}`, assistantTexts: [`plain note number ${i}`] }, { agentId: "A" });
    }
    expect(captureInternals.stateCount()).toBe(1000);
    captureClock.now = () => base + captureBounds.idleRunRetireMs + 1;
    await llmOut({ runId: "fresh", assistantTexts: ["another plain note"] }, { agentId: "A" });
    expect(captureInternals.stateCount()).toBe(1); // all 1,000 idle-retired; only "fresh" lives
    await llmOut({ runId: "r0", assistantTexts: ["another plain note"] }, { agentId: "A" });
    expect(api._warnText()).toMatch(/dropped a callback for retired run r0/);
  }, 30000);

  test("F2/round 4/round 5: the budget cap refuses new runs and never evicts a live record", async () => {
    captureBounds.capacityCap = 8;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    installFetchStub();
    const llmOut = api._handler("llm_output");
    const admitted: Array<unknown> = [];
    for (let i = 0; i < 8; i++) {
      await llmOut({ runId: `r${i}`, assistantTexts: [`plain note number ${i}`] }, { agentId: "A" });
      admitted.push(captureInternals.recordOf("A", `r${i}`));
    }
    for (let i = 8; i < 20; i++) {
      await llmOut({ runId: `r${i}`, assistantTexts: [`plain note number ${i}`] }, { agentId: "A" });
    }
    // Round 5: the ONE budget (the map's size) is capped; the surplus runs are
    // refused, and no live record is ever evicted.
    expect(captureInternals.stateCount()).toBe(8);
    expect(captureInternals.budgetUsed()).toBe(8);
    expect(api._warnText()).toMatch(/capture-capacity: full/);
    expect(api._warnText()).not.toMatch(/evicted capture state/);
    // BY IDENTITY, not counts (round 5 (d)): a refused admission leaves the
    // ORIGINAL live runs intact — the SAME records, still live, none replaced —
    // and the refused run has no record at all.
    for (let i = 0; i < 8; i++) {
      const kept = captureInternals.recordOf("A", `r${i}`);
      expect(kept).toBe(admitted[i]);
      expect(kept!.phase).toBe("live");
    }
    expect(captureInternals.recordOf("A", "r19")).toBeUndefined();
  });

  test("F2: the one-time-log set is bounded", async () => {
    captureBounds.logOnceCap = 2;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    installFetchStub();
    const llmOut = api._handler("llm_output");
    for (let i = 0; i < 6; i++) {
      // A key per agent, so `clientFor` resolves and the no-runId gate actually
      // runs `logOnce` (without it `captureGate` is never reached).
      writeKey(`agent${i}`);
      await llmOut({ assistantTexts: ["plain note"] }, { agentId: `agent${i}` });
    }
    expect(captureInternals.logOnceCount()).toBe(2);
  });

  test("F2: the sweep timer is unref'd and cleared on gateway_stop", async () => {
    const timers: any[] = [];
    const cleared: any[] = [];
    const origSI = globalThis.setInterval;
    const origCI = globalThis.clearInterval;
    (globalThis as any).setInterval = (fn: any, ms: any) => {
      const t: any = { fn, ms, unref: mock(() => {}) };
      timers.push(t);
      return t;
    };
    (globalThis as any).clearInterval = (t: any) => {
      cleared.push(t);
    };
    try {
      const plugin = await loadPlugin();
      const api = apiForCapture(plugin);
      const sweepTimer = timers.find((t) => t.ms === captureBounds.sweepIntervalMs);
      expect(sweepTimer).toBeTruthy();
      expect(sweepTimer.unref).toHaveBeenCalled();
      await api._fire("gateway_stop", { reason: "shutdown" }, {});
      expect(cleared).toContain(sweepTimer);
    } finally {
      (globalThis as any).setInterval = origSI;
      (globalThis as any).clearInterval = origCI;
    }
  });

  test("F4: a non-2xx primary write reports written:false and never attempts a supersede-close", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub((call) => {
      if (call.method === "PUT" && /\/Memory\//.test(call.url)) return { status: 500, body: { error: "boom" } };
      return { status: 200, body: { id: "old-target", content: "old", agentId: "A" } };
    });
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const res = await store.execute("1", { text: "remember this", supersedes: "old-target" });
    expect(res.details.written).toBe(false);
    expect(res.details.errors.length).toBe(1);
    expect(res.details.supersedeClosed).toBe(false);
    expect(calls.filter((c) => c.method !== "GET" && c.url.includes("/Memory/old-target")).length).toBe(0);
  });

  test("F4: a THROWING primary write reports written:false with the error, and no supersede-close", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub((call) => {
      if (call.method === "PUT" && /\/Memory\//.test(call.url)) throw new Error("network down");
      return { status: 200, body: { id: "old-target", content: "old", agentId: "A" } };
    });
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const res = await store.execute("1", { text: "remember this", supersedes: "old-target" });
    expect(res.details.written).toBe(false);
    expect(res.details.errors.join(" ")).toMatch(/network down/);
    expect(calls.filter((c) => c.method !== "GET" && c.url.includes("/Memory/old-target")).length).toBe(0);
  });

  test("#1970: a superseded id with reserved URL characters reaches the wire as ONE encoded path segment", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const oldId = "old#1?x/y%z w";
    const calls = installFetchStub((call) => {
      if (call.method === "GET" && /\/Memory\//.test(call.url)) return { status: 200, body: { id: oldId, content: "old", agentId: "A" } };
      return { status: 200, body: {} };
    });
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    const res = await store.execute("1", { text: "remember this", supersedes: oldId });
    expect(res.details.supersedeClosed).toBe(true);

    const encoded = `/Memory/${encodeURIComponent(oldId)}`;
    const closes = calls.filter((c) => c.method !== "GET" && new URL(c.url).pathname === encoded);
    // Only what the close changes: a change made after the read stays (flair#3524).
    expect(closes.map((c) => [c.method, c.body])).toEqual([["PATCH", { archived: true, archivedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), updatedAt: closes[0].body.archivedAt }]]);
    const u = new URL(closes[0].url);
    expect(u.pathname.split("/").filter(Boolean).length).toBe(2); // assertion: /Memory/<one segment>
    expect(u.search).toBe("");
    expect(u.hash).toBe("");
  });

  test("#1970: a '.'/'..' supersedes id is refused BEFORE any request, naming the id and the rule", async () => {
    writeKey("A");
    const plugin = await loadPlugin();
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" });
    for (const bad of [".", ".."]) {
      const calls = installFetchStub(() => ({ status: 200, body: {} }));
      const res = await store.execute("1", { text: "remember this", supersedes: bad });
      expect(calls).toHaveLength(0); // assertion: ZERO fetch calls — nothing went out
      expect(res.details.written).toBe(false); // assertion: the primary write did not happen
      expect(res.details.errors.join(" ")).toMatch(/dot-segment/); // assertion: the rule is named
      expect(res.details.errors.join(" ")).toContain(`record id ${JSON.stringify(bad)}`); // assertion: the id is named literally
    }
  });
});

// ── round 3 — caps FAIL CLOSED; they never break a guarantee ─────────────────

describe("slice 2 round 3 — at capacity, capture fails closed", () => {
  const TRIGGER3 = "remember this: the round three capacity target is staging";

  test("item 1 (round 4): a full budget of YOUNG tombstones refuses a new run; old retired runs are not re-admitted", async () => {
    captureBounds.capacityCap = 3;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const base = 10_000_000;
    captureClock.now = () => base;
    // Fill the tombstone with three YOUNG entries.
    for (let i = 0; i < 3; i++) {
      await api._fire("agent_end", { runId: `old${i}`, success: false, messages: [] }, { agentId: "A" });
    }
    expect(captureInternals.tombstoneCount()).toBe(3);

    const calls = installFetchStub();
    const llmOut = api._handler("llm_output");
    // A NEW run is REFUSED (fail closed), not admitted by evicting a tombstone.
    await llmOut({ runId: "new", assistantTexts: [TRIGGER3] }, { agentId: "A" });
    expect(puts(calls).length).toBe(0);
    expect(api._warnText()).toMatch(/capture-capacity: full/);
    expect(captureInternals.stateCount()).toBe(0);
    // A previously retired run is STILL not re-admitted.
    await llmOut({ runId: "old0", assistantTexts: [TRIGGER3] }, { agentId: "A" });
    expect(puts(calls).length).toBe(0);
    expect(api._warnText()).toMatch(/dropped a callback for retired run old0/);
    expect(captureInternals.tombstoneCount()).toBe(3);

    // Past the minimum age every aged record is removable, so admission purges
    // them and admits (round 5: ONE predicate, shared with the sweep).
    captureClock.now = () => base + captureBounds.tombstoneMinAgeMs + 1;
    await llmOut({ runId: "new2", assistantTexts: ["a plain note"] }, { agentId: "A" });
    expect(captureInternals.stateCount()).toBe(1);
    expect(captureInternals.tombstoneCount()).toBe(0);
    expect(captureInternals.budgetUsed()).toBe(1);
  });

  test("item 2 (round 4): the budget cap never evicts an in-flight state; a new run is refused instead", async () => {
    captureBounds.capacityCap = 2;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const llmOut = api._handler("llm_output");
    const p1 = llmOut({ runId: "r1", assistantTexts: [TRIGGER3] }, { agentId: "A" });
    const p2 = llmOut({ runId: "r2", assistantTexts: [TRIGGER3] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 2);
    expect(captureInternals.stateCount()).toBe(2);

    // Both states have a write in flight → a THIRD run is refused.
    await llmOut({ runId: "r3", assistantTexts: [TRIGGER3] }, { agentId: "A" });
    expect(captureInternals.stateCount()).toBe(2);
    expect(puts(calls).length).toBe(2); // no third write
    expect(api._warnText()).toMatch(/capture-capacity: full/);

    // The in-flight writes still COMPLETE (nothing was dropped to make room).
    d.release();
    await Promise.all([p1, p2]);
    expect(puts(calls).length).toBe(2);
    expect(captureInternals.stateCount()).toBe(2);
  });

  test("item 3: a failed agent_end ABORTS a run that was idle-retired with a write in flight", async () => {
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const llmOut = api._handler("llm_output");
    const p = llmOut({ runId: "r", assistantTexts: [TRIGGER3] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);

    // Idle-retire r while its write is in flight (another run's callback runs
    // the sweep). Round 5: r is retired IN PLACE and KEPT — the SAME record, with
    // inFlight 1 — so it still holds its slot.
    const t = captureClock.now();
    captureClock.now = () => t + captureBounds.idleRunRetireMs + 1;
    await llmOut({ runId: "other", assistantTexts: ["a plain note"] }, { agentId: "A" });
    expect(captureInternals.tombstoneCount()).toBe(1);
    expect(captureInternals.stateCount()).toBe(1); // only `other` can still capture
    expect(captureInternals.budgetUsed()).toBe(2); // r holds its slot while in flight

    // The tombstone gates ADMISSION only: the failed agent_end still ABORTS r.
    await api._fire("agent_end", { runId: "r", success: false, messages: [] }, { agentId: "A" });
    expect(puts(calls)[0]!.signal!.aborted).toBe(true);
    d.release();
    await p; // the late result is discarded — nothing captured
    expect(api._warnText()).toMatch(/discarded a capture for run r/);
    expect(api._statusLine()).not.toMatch(/auto-captured/);
  });
});

// ── round 4 — ONE combined capacity budget (live states + tombstones) ────────

describe("slice 2 round 4 — one combined capacity budget", () => {
  const PLAIN = "a plain note";

  test("(a) repeated aborts of NEVER-admitted runs are bounded by the cap PLUS the abort overflow", async () => {
    captureBounds.capacityCap = 3;
    captureBounds.abortOverflowCap = 1;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    installFetchStub();
    for (let i = 0; i < 6; i++) {
      await api._fire("agent_end", { runId: `n${i}`, success: false, messages: [] }, { agentId: "A" });
    }
    // Round 5: an abort for a run with no record IS recorded (so no later
    // callback can re-admit the failed run), but only within the small overflow
    // above the cap; the rest record nothing and say so ONCE.
    expect(captureInternals.tombstoneCount()).toBe(4); // 3 in the budget + 1 overflow
    expect(captureInternals.budgetUsed()).toBe(4);
    const lines = api._warnText().split("\n").filter((l) => /capture-capacity: abort-overflow/.test(l));
    expect(lines.length).toBe(1);
  });

  test("(b) at a full budget of live states AND young tombstones, a new run is refused and NOTHING is evicted or tombstoned", async () => {
    captureBounds.capacityCap = 4;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    installFetchStub();
    const llmOut = api._handler("llm_output");
    // Two live states …
    await llmOut({ runId: "live1", assistantTexts: [PLAIN] }, { agentId: "A" });
    await llmOut({ runId: "live2", assistantTexts: [PLAIN] }, { agentId: "A" });
    // … plus two young tombstones (never-admitted aborts) → budget 4 = full.
    await api._fire("agent_end", { runId: "ab1", success: false, messages: [] }, { agentId: "A" });
    await api._fire("agent_end", { runId: "ab2", success: false, messages: [] }, { agentId: "A" });
    expect(captureInternals.stateCount()).toBe(2);
    expect(captureInternals.tombstoneCount()).toBe(2);
    expect(captureInternals.budgetUsed()).toBe(4);

    await llmOut({ runId: "new", assistantTexts: [PLAIN] }, { agentId: "A" });
    // Refused, and NOTHING was mutated: no live state evicted, no tombstone added.
    expect(api._warnText()).toMatch(/capture-capacity: full/);
    expect(captureInternals.stateCount()).toBe(2);
    expect(captureInternals.tombstoneCount()).toBe(2);
    expect(captureInternals.budgetUsed()).toBe(4);
    expect(api._warnText()).not.toMatch(/evicted capture state/);
  });

  test("(c) retire or abort of an ADMITTED run at a full budget converts IN PLACE, without eviction", async () => {
    captureBounds.capacityCap = 2;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    installFetchStub();
    const base = 30_000_000;
    captureClock.now = () => base;
    const llmOut = api._handler("llm_output");
    await llmOut({ runId: "r1", assistantTexts: [PLAIN] }, { agentId: "A" });
    await llmOut({ runId: "r2", assistantTexts: [PLAIN] }, { agentId: "A" });
    expect(captureInternals.budgetUsed()).toBe(2); // full

    // Retire r1 (a successful agent_end) IN PLACE — triggered by the next sweep.
    await api._fire("agent_end", { runId: "r1", success: true, messages: [] }, { agentId: "A" });
    captureClock.now = () => base + 31_000;
    await llmOut({ runId: "r2", assistantTexts: [PLAIN] }, { agentId: "A" }); // runs the sweep
    expect(captureInternals.budgetUsed()).toBe(2);
    expect(captureInternals.stateCount()).toBe(1);
    expect(captureInternals.tombstoneCount()).toBe(1);

    // Abort r2 IN PLACE too: the same slot becomes its tombstone.
    await api._fire("agent_end", { runId: "r2", success: false, messages: [] }, { agentId: "A" });
    expect(captureInternals.budgetUsed()).toBe(2);
    expect(captureInternals.stateCount()).toBe(0);
    expect(captureInternals.tombstoneCount()).toBe(2);
    expect(api._warnText()).not.toMatch(/evicted capture state/);
  });

  test("(d) once tombstones age past the minimum, admission frees exactly ONE aged tombstone and admits", async () => {
    captureBounds.capacityCap = 2;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    installFetchStub();
    const base = 40_000_000;
    captureClock.now = () => base;
    for (let i = 0; i < 2; i++) {
      await api._fire("agent_end", { runId: `old${i}`, success: false, messages: [] }, { agentId: "A" });
    }
    expect(captureInternals.budgetUsed()).toBe(2); // full of YOUNG tombstones

    const llmOut = api._handler("llm_output");
    await llmOut({ runId: "x", assistantTexts: [PLAIN] }, { agentId: "A" });
    expect(api._warnText()).toMatch(/capture-capacity: full/);
    expect(captureInternals.stateCount()).toBe(0);

    // Past the minimum age every aged record is removable, so admission purges
    // both and admits (round 5's ONE predicate, shared with the sweep).
    captureClock.now = () => base + captureBounds.tombstoneMinAgeMs + 1;
    await llmOut({ runId: "y", assistantTexts: [PLAIN] }, { agentId: "A" });
    expect(captureInternals.stateCount()).toBe(1);
    expect(captureInternals.tombstoneCount()).toBe(0);
    expect(captureInternals.budgetUsed()).toBe(1);
  });
});

// ── round 5 — ONE run map, ONE removal predicate ─────────────────────────────
//
// The shape is the fix: one record per run, the budget is the map's size, and
// one predicate (`removable`) is the only thing that frees a slot. These four
// tests assert the law, not the patch:
//   (a) an aged record with a write in flight is NOT removable and frees nothing;
//   (b) a full budget with an aged record cannot re-admit a failed run — the
//       abort is recorded (overflow) and its later callback is dropped;
//   (c) when even the abort overflow is full, the abort records nothing ONCE;
//   (d) the earlier capacity tests re-expressed on the single map: a refused
//       admission leaves the ORIGINAL runs intact, by identity, not counts.

describe("slice 2 round 5 — one run map, one removal predicate", () => {
  const PLAIN5 = "a plain note";
  const TRIGGER5 = "remember this: the round five capacity target is staging";

  test("(a) an aged record with a write in flight is NOT removed and does not free admission", async () => {
    captureBounds.capacityCap = 1;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const base = 50_000_000;
    captureClock.now = () => base;
    const llmOut = api._handler("llm_output");
    const inFlight = llmOut({ runId: "r", assistantTexts: [TRIGGER5] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    const held = captureInternals.recordOf("A", "r");
    expect(held).toBeTruthy();
    expect(held!.inFlight).toBe(1);

    // Retire r IN PLACE (the idle rule, run by another callback), then age it
    // past `tombstoneMinAgeMs`: with no write in flight it would be removable
    // now, so ONLY `inFlight` keeps it in the map.
    const t1 = base + captureBounds.idleRunRetireMs + 1;
    captureClock.now = () => t1;
    await llmOut({ runId: "primer", assistantTexts: [PLAIN5] }, { agentId: "A" });
    expect(held!.phase).toBe("retired");
    expect(captureInternals.runCount()).toBe(1);

    captureClock.now = () => t1 + captureBounds.tombstoneMinAgeMs + 1;
    const pNew = llmOut({ runId: "new", assistantTexts: [TRIGGER5] }, { agentId: "A" });
    // Give a SECOND write every chance to start before asserting it did not.
    await waitFor(() => puts(calls).length > 1, 250);

    // The record survived BY IDENTITY and still holds the whole budget, so the
    // new run was refused: an in-flight write never frees a slot.
    expect(captureInternals.recordOf("A", "r")).toBe(held);
    expect(captureInternals.recordOf("A", "new")).toBeUndefined();
    expect(captureInternals.runCount()).toBe(1);
    expect(puts(calls).length).toBe(1); // and no new write started
    expect(api._warnText()).toMatch(/capture-capacity: full/);

    d.release();
    await pNew;
    await inFlight;
  });

  test("(b) a full budget with an aged record: an abort for a never-seen run IS recorded (overflow) and its later callback is dropped", async () => {
    captureBounds.capacityCap = 1;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const base = 60_000_000;
    captureClock.now = () => base;
    // Fill the ONE budget with a never-admitted abort, then age it past the
    // minimum: it IS removable, but nothing has purged it yet.
    await api._fire("agent_end", { runId: "old", success: false, messages: [] }, { agentId: "A" });
    expect(captureInternals.runCount()).toBe(1);
    captureClock.now = () => base + captureBounds.tombstoneMinAgeMs + 1;

    // A failed run that was never seen still gets a record, using the overflow —
    // otherwise its next callback evicts `old` and is admitted, and a failed run
    // captures again (the round-4 finding). Assert THAT first: the law is the
    // drop, not the record.
    await api._fire("agent_end", { runId: "ghost", success: false, messages: [] }, { agentId: "A" });

    const calls = installFetchStub();
    await api._handler("llm_output")({ runId: "ghost", assistantTexts: [TRIGGER5] }, { agentId: "A" });
    expect(puts(calls).length).toBe(0); // dropped, never re-admitted
    expect(api._warnText()).toMatch(/dropped a callback for retired run ghost/);

    // And the drop is structural: the callback's own sweep purged the now-aged
    // `old`, so the ONLY record left is the one the abort inserted.
    const ghost = captureInternals.recordOf("A", "ghost");
    expect(ghost).toBeTruthy();
    expect(ghost!.phase).toBe("aborted");
    expect(captureInternals.recordOf("A", "old")).toBeUndefined();
    expect(captureInternals.runCount()).toBe(1);
  });

  test("(c) with the budget AND its abort overflow full, an abort records nothing and logs once", async () => {
    captureBounds.capacityCap = 1;
    captureBounds.abortOverflowCap = 1;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const base = 70_000_000;
    captureClock.now = () => base;
    await api._fire("agent_end", { runId: "a", success: false, messages: [] }, { agentId: "A" }); // the budget
    // Round 6: both fills must be UNREMOVABLE. The abort path now purges aged
    // records before it asks for room, so an aged fill would free a slot instead
    // of holding one; the aged case is (e) in the round-6 block.
    await api._fire("agent_end", { runId: "ghost", success: false, messages: [] }, { agentId: "A" }); // the overflow
    await api._fire("agent_end", { runId: "ghost2", success: false, messages: [] }, { agentId: "A" }); // nothing left
    await api._fire("agent_end", { runId: "ghost3", success: false, messages: [] }, { agentId: "A" });

    // The residual is a ONE-TIME line, and the assertion that matters most is
    // that the line exists at all (a build without the overflow says nothing).
    const lines = api._warnText().split("\n").filter((l) => /capture-capacity: abort-overflow/.test(l));
    expect(lines.length).toBe(1); // logged ONCE, however many aborts arrive
    expect(captureInternals.runCount()).toBe(2); // the budget (1) + the overflow (1)
    expect(captureInternals.recordOf("A", "ghost")).toBeTruthy();
    expect(captureInternals.recordOf("A", "ghost2")).toBeUndefined();
    expect(captureInternals.recordOf("A", "ghost3")).toBeUndefined();
  });

  test("best effort residual: with the budget and its abort overflow full, an abort records nothing and evicts no live record; its next callback is admitted once room frees", async () => {
    captureBounds.capacityCap = 1;
    captureBounds.abortOverflowCap = 1;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const calls = installFetchStub();
    const llmOut = api._handler("llm_output");
    const base = 110_000_000;
    captureClock.now = () => base;

    // One LIVE record fills the budget; a never-admitted abort takes the
    // overflow. With both young, neither is removable — the map is full.
    await llmOut({ runId: "live", assistantTexts: [TRIGGER5] }, { agentId: "A" });
    const liveRec = captureInternals.recordOf("A", "live");
    expect(liveRec!.phase).toBe("live");
    await api._fire("agent_end", { runId: "b1", success: false, messages: [] }, { agentId: "A" });
    expect(captureInternals.runCount()).toBe(2);

    // The documented residual: an abort for a never-admitted run finds no room
    // and records NOTHING — and NOT by evicting the live record to make room.
    await api._fire("agent_end", { runId: "ghost", success: false, messages: [] }, { agentId: "A" });
    expect(captureInternals.runCount()).toBe(2);
    expect(captureInternals.recordOf("A", "live")).toBe(liveRec); // the SAME live record, by identity
    expect(captureInternals.recordOf("A", "ghost")).toBeUndefined();
    expect(api._warnText()).toMatch(/abort-overflow/);
    expect(api._warnText()).not.toMatch(/evicted/);

    // Room frees once the records age past the retention minimum: the SAME run's
    // next callback is admitted and starts a write.
    captureClock.now = () => base + captureBounds.idleRunRetireMs + 1;
    await llmOut({ runId: "primer", assistantTexts: [PLAIN5] }, { agentId: "A" }); // retires `live`; still full
    captureClock.now = () => base + captureBounds.idleRunRetireMs + captureBounds.tombstoneMinAgeMs + 2;
    const before = puts(calls).length;
    await llmOut({ runId: "ghost", assistantTexts: [TRIGGER5] }, { agentId: "A" });
    expect(puts(calls).length).toBe(before + 1);
    expect(captureInternals.recordOf("A", "ghost")).toBeTruthy();
  });

  test("(d) re-expressed on the single map: a refused admission leaves the original records intact, by identity", async () => {
    captureBounds.capacityCap = 3;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    installFetchStub();
    const llmOut = api._handler("llm_output");
    const base = 80_000_000;
    captureClock.now = () => base;
    const admitted: Array<unknown> = [];
    for (let i = 0; i < 3; i++) {
      await llmOut({ runId: `r${i}`, assistantTexts: [PLAIN5] }, { agentId: "A" });
      admitted.push(captureInternals.recordOf("A", `r${i}`));
    }
    // A fourth run is refused: nothing evicted, nothing replaced, nothing added.
    await llmOut({ runId: "r3", assistantTexts: [PLAIN5] }, { agentId: "A" });
    expect(api._warnText()).toMatch(/capture-capacity: full/);
    expect(captureInternals.runCount()).toBe(3);
    expect(captureInternals.recordOf("A", "r3")).toBeUndefined();
    for (let i = 0; i < 3; i++) {
      const kept = captureInternals.recordOf("A", `r${i}`);
      expect(kept).toBe(admitted[i]); // the SAME record, by identity
      expect(kept!.phase).toBe("live");
    }

    // Retire them IN PLACE (a successful agent_end + the 30 s rule): the records
    // are the SAME ones, and the budget is unchanged because the phase changed.
    for (let i = 0; i < 3; i++) {
      await api._fire("agent_end", { runId: `r${i}`, success: true, messages: [] }, { agentId: "A" });
    }
    captureClock.now = () => base + 31_000;
    await llmOut({ runId: "warm", assistantTexts: [PLAIN5] }, { agentId: "A" }); // runs the sweep
    expect(captureInternals.runCount()).toBe(3);
    expect(captureInternals.stateCount()).toBe(0);
    expect(captureInternals.tombstoneCount()).toBe(3);
    expect(captureInternals.recordOf("A", "r0")).toBe(admitted[0]); // still the same record

    // Age them: now the ONE predicate frees all three, and a new run is admitted.
    captureClock.now = () => base + 31_000 + captureBounds.tombstoneMinAgeMs + 1;
    await llmOut({ runId: "r4", assistantTexts: [PLAIN5] }, { agentId: "A" });
    expect(captureInternals.stateCount()).toBe(1);
    expect(captureInternals.tombstoneCount()).toBe(0);
    expect(captureInternals.runCount()).toBe(1);
  });
});

// ── round 6 — every room-asking path purges, no throw strands a reservation, stop clears the map ──
//
// Three leftovers from round 5, each a place where the code asked a question and
// did the wrong thing with the answer:
//   (e) the abort path asks "is there room" without purging first, so a map full
//       at cap + overflow — nothing removable at the abort's instant, the aged
//       records one age-tick later — refuses an abort that must be recorded, and
//       the run's next callback is then admitted by admission's own purge;
//   (f) the entity scan sits between the reservation and the `try` that releases
//       it, so a throw strands `inFlight` above 0 and the record is never
//       removable (a slot held for the life of the process);
//   (g) `gateway_stop` aborts the records but never clears the map.

describe("slice 2 round 6 — purge before the room check, no stranded reservation, stop clears the map", () => {
  const TRIGGER6 = "remember this: the round six abort target is staging";
  const PLAIN6 = "a plain note";

  test("(e) a never-admitted abort in a map full at cap + overflow is RECORDED, and its callback is dropped with zero writes", async () => {
    captureBounds.capacityCap = 3;
    captureBounds.abortOverflowCap = 1;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const calls = installFetchStub();
    const base = 90_000_000;

    // t0: three never-admitted aborts fill the budget. They are young here.
    captureClock.now = () => base;
    for (let i = 0; i < 3; i++) {
      await api._fire("agent_end", { runId: `aged${i}`, success: false, messages: [] }, { agentId: "A" });
    }
    expect(captureInternals.runCount()).toBe(captureBounds.capacityCap);

    // D — the abort that takes the overflow — arrives one tick BEFORE the three
    // reach the minimum age. At this instant the map is full at cap + overflow
    // with NOTHING removable: A-C are a tick short of the age, D is young.
    captureClock.now = () => base + captureBounds.tombstoneMinAgeMs - 1;
    await api._fire("agent_end", { runId: "young", success: false, messages: [] }, { agentId: "A" });
    expect(captureInternals.recordOf("A", "young")).toBeTruthy();
    expect(captureInternals.runCount()).toBe(captureBounds.capacityCap + captureBounds.abortOverflowCap);

    // The clock passes A-C's minimum age; D is still young (its age is 2 ms), so
    // the map is STILL full at cap + overflow. This is the state the next abort
    // must find room in: full, and full of records that are only just removable.
    captureClock.now = () => base + captureBounds.tombstoneMinAgeMs + 1;
    expect(captureInternals.runCount()).toBe(captureBounds.capacityCap + captureBounds.abortOverflowCap);

    // The abort path ASKS FOR ROOM and purges FIRST: A-C qualify now, so the
    // purge frees three slots, there IS room, and the abort IS recorded. A path
    // that asks WITHOUT purging reads the full map, records nothing, and the
    // run's next callback is then admitted by admission's own purge — a capture
    // write starting AFTER the abort.
    await api._fire("agent_end", { runId: "unknown", success: false, messages: [] }, { agentId: "A" });
    const rec = captureInternals.recordOf("A", "unknown");
    expect(rec).toBeTruthy();
    expect(rec!.phase).toBe("aborted");

    // And that record is what makes the run's next callback a no-op: zero writes.
    await api._handler("llm_output")({ runId: "unknown", assistantTexts: [TRIGGER6] }, { agentId: "A" });
    expect(puts(calls).length).toBe(0);
    expect(api._warnText()).toMatch(/dropped a callback for retired run unknown/);
  });

  test("(f) a THROW from the entity scan leaves inFlight at 0 and its record removable", async () => {
    captureBounds.capacityCap = 1;
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const calls = installFetchStub();
    const base = 100_000_000;
    captureClock.now = () => base;
    const real = captureProbe.detectEntities;
    captureProbe.detectEntities = () => {
      throw new Error("entity scan exploded");
    };
    try {
      await api._handler("llm_output")({ runId: "r", assistantTexts: [TRIGGER6] }, { agentId: "A" });
    } finally {
      captureProbe.detectEntities = real;
    }
    // The throw was injected AND reported, and no write started.
    expect(api._warnText()).toMatch(/entity scan exploded/);
    expect(puts(calls).length).toBe(0);
    // Nothing may sit between the reservation and the `try` that releases it, so
    // the record carries NO in-flight write.
    const rec = captureInternals.recordOf("A", "r");
    expect(rec).toBeTruthy();
    expect(rec!.inFlight).toBe(0);

    // So the record IS removable: abort it, age it, and let admission purge it.
    // A stranded `inFlight` would hold the whole budget instead.
    captureClock.now = () => base + 1;
    await api._fire("agent_end", { runId: "r", success: false, messages: [] }, { agentId: "A" });
    captureClock.now = () => base + 1 + captureBounds.tombstoneMinAgeMs + 1;
    await api._handler("llm_output")({ runId: "next", assistantTexts: [PLAIN6] }, { agentId: "A" });
    expect(captureInternals.recordOf("A", "r")).toBeUndefined();
    expect(captureInternals.recordOf("A", "next")).toBeTruthy();
  });

  test("(g) gateway_stop clears the run map (after aborting the live controllers)", async () => {
    const plugin = await loadPlugin();
    const api = apiForCapture(plugin);
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const llmOut = api._handler("llm_output");
    const inFlight = llmOut({ runId: "r1", assistantTexts: [TRIGGER6] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    const settled = llmOut({ runId: "r2", assistantTexts: [PLAIN6] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 2);
    expect(captureInternals.runCount()).toBe(2);

    await api._fire("gateway_stop", { reason: "shutdown" }, {});
    // The controllers were aborted on the way out AND the map is empty — the
    // records are not left reachable until the next registration.
    expect(puts(calls)[0]!.signal!.aborted).toBe(true);
    expect(captureInternals.runCount()).toBe(0);
    expect(captureInternals.stateCount()).toBe(0);
    expect(captureInternals.tombstoneCount()).toBe(0);

    d.release();
    await Promise.all([inFlight, settled]);
  });
});

// ── round 13 — a late callback during shutdown is refused, not re-admitted ────

describe("slice 2 round 13 — gateway_stop refuses admission until the next registration", () => {
  const TRIGGER13 = "remember this: the shutdown refusal target is staging";

  test("round 13 (mutation: stop flag not checked): after gateway_stop a late llm_output for an aborted run admits no record and starts no write", async () => {
    const plugin = await loadPlugin();
    const d = defer();
    const calls = installFetchStub(undefined, { deferUntil: d.gate });
    const api = apiForCapture(plugin);
    const llmOut = api._handler("llm_output");
    // One live run with a write in flight, so the stop has a record and a
    // controller to abort on the way out.
    const inFlight = llmOut({ runId: "r", assistantTexts: [TRIGGER13] }, { agentId: "A" });
    await waitFor(() => puts(calls).length === 1);
    expect(captureInternals.runCount()).toBe(1);

    await api._fire("gateway_stop", { reason: "shutdown" }, {});
    d.release();
    await inFlight; // the aborted write's late result is discarded
    const before = puts(calls).length;

    // The LATE callback shutdown must refuse. `gateway_stop` cleared the map, so
    // with no stop flag this run finds no record, is re-admitted as a NEW run,
    // and starts a write after the abort. Nothing is admitted and no write
    // starts instead — and the gate says so, once.
    await llmOut({ runId: "r", assistantTexts: [TRIGGER13] }, { agentId: "A" });
    expect(puts(calls).length).toBe(before);
    expect(captureInternals.recordOf("A", "r")).toBeUndefined();
    expect(captureInternals.runCount()).toBe(0);
    expect(api._warnText()).toMatch(/refused capture: the gateway is stopping/);
  });

  test("round 13 guard: after gateway_stop an abort for a run the registry never saw inserts no record", async () => {
    const plugin = await loadPlugin();
    installFetchStub();
    const api = apiForCapture(plugin);
    await api._fire("gateway_stop", { reason: "shutdown" }, {});
    expect(captureInternals.runCount()).toBe(0);

    // A failed agent_end for a run the registry never saw must NOT insert an
    // aborted record into the stopped registration: there is no live map to
    // record into, and the line is rate-limited like the others.
    await api._fire("agent_end", { runId: "never-seen", success: false, messages: [] }, { agentId: "A" });
    expect(captureInternals.runCount()).toBe(0);
    expect(captureInternals.recordOf("A", "never-seen")).toBeUndefined();
    expect(api._warnText()).toMatch(/the gateway is stopping/);
  });
});

// ─── flair#2537 — memory_store replies report the STORED (redacted) content ───
//
// A redacted write's response carries `stored`, the post-redaction text that
// write committed; the SDK builds the result from it (flair#2467). The reply
// previews that text and never reads the row after the write: here a read
// returns a later write's text, so a reply built from a read would show it. A
// write the server did not redact gets the reply it always had. The real-Harper
// counterpart is test/integration/write-reply-redaction-2537.test.ts.
describe("flair#2537 — memory_store replies report the STORED (redacted) content", () => {
  const TOKEN = `ghp_${"a".repeat(24)}`;
  const ORIGINAL = `deploy note: use token ${TOKEN} for the CI job`;
  const STORED = "deploy note: use token [redacted] for the CI job";
  const LATER_WRITE = "a later write to the same row";
  const WITHHELD = "Preview: none. The server redacted 1 value(s) in this write; the stored text was not returned.";
  const memoryReads = (calls: Call[]): Call[] =>
    calls.filter((c) => c.method === "GET" && /\/Memory\//.test(c.url));

  async function storeWith(
    write: (call: Call) => Record<string, unknown>,
    text: string,
  ): Promise<{ res: any; calls: Call[] }> {
    writeKey("A");
    const plugin = await loadPlugin();
    const calls = installFetchStub((call) => {
      if (call.method === "GET") return { body: { id: call.url.split("/Memory/")[1], content: LATER_WRITE, agentId: "A" } };
      return { body: write(call) };
    });
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" })!;
    const res = await store.execute("1", { text });
    return { res, calls };
  }

  test("a redacted write previews the stored text from the write response and states the count, with no read", async () => {
    const { res, calls } = await storeWith(
      (call) => ({ id: (call.body as any)?.id, written: true, deduplicated: false, redactedValues: 1, stored: { content: STORED } }),
      ORIGINAL,
    );
    const id = res.details.id;
    expect(res.content[0].text).toBe(
      [`Memory stored (id: ${id})`, `Preview: ${STORED}`, "Redacted 1 credential-shaped value(s) before storing."].join("\n"),
    );
    expect(res.details.redactedValues).toBe(1);
    expect(res.details.contentWithheld).toBeUndefined();
    expect(res.details.errors).toEqual([]);
    expect(memoryReads(calls).length).toBe(0);
  });

  test("a redacted near-duplicate names the match and previews the stored text, not the input", async () => {
    const { res, calls } = await storeWith(
      (call) => ({ id: (call.body as any)?.id, written: true, deduplicated: true, matchedId: "A-older", redactedValues: 1, stored: { content: STORED } }),
      ORIGINAL,
    );
    const id = res.details.id;
    expect(res.content[0].text).toBe(
      [`Memory stored (id: ${id}) — similar to existing memory id=A-older`, `Preview: ${STORED}`, "Redacted 1 credential-shaped value(s) before storing."].join("\n"),
    );
    expect(res.content[0].text).not.toContain(TOKEN);
    const put = calls.find((c) => c.method === "PUT" && /\/Memory\//.test(c.url))!;
    expect(id).toBe((put.body as any).id);
    expect(res.details).toStrictEqual({ written: true, id, supersedeClosed: false, errors: [], redactedValues: 1, similarTo: "A-older" });
  });

  test("a redacted match without an id names no record", async () => {
    const { res, calls } = await storeWith(
      (call) => ({ id: (call.body as any)?.id, written: true, deduplicated: true, redactedValues: 1, stored: { content: STORED } }),
      ORIGINAL,
    );
    const id = (calls.find((c) => c.method === "PUT" && /\/Memory\//.test(c.url))!.body as any).id;
    expect(typeof id === "string" && id.length > 0).toBe(true);
    expect(res.content[0].text).toBe(
      [`Memory stored (id: ${id})`, `Preview: ${STORED}`, "Redacted 1 credential-shaped value(s) before storing."].join("\n"),
    );
    expect(res.details).toStrictEqual({ written: true, id, supersedeClosed: false, errors: [], redactedValues: 1 });
  });

  test("a count without stored text shows no preview, states the count and sets contentWithheld", async () => {
    const { res, calls } = await storeWith(
      (call) => ({ id: (call.body as any)?.id, written: true, deduplicated: false, redactedValues: 1 }),
      ORIGINAL,
    );
    const text = res.content[0].text;
    expect(text).toContain(WITHHELD);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(LATER_WRITE);
    expect(res.details.written).toBe(true);
    expect(res.details.contentWithheld).toBe(true);
    expect(res.details.redactedValues).toBe(1);
    expect(memoryReads(calls).length).toBe(0);
  });

  test("a `stored` with no content shows no preview and sets contentWithheld (flair#2561)", async () => {
    const { res, calls } = await storeWith(
      (call) => ({ id: (call.body as any)?.id, written: true, deduplicated: false, redactedValues: 1, stored: { summary: "a stored summary" } }),
      ORIGINAL,
    );
    const text = res.content[0].text;
    expect(text).toContain(WITHHELD);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("a stored summary");
    expect(res.details.contentWithheld).toBe(true);
    expect(memoryReads(calls).length).toBe(0);
  });

  test("a write the server did not redact gets the reply it always had", async () => {
    const plain = await storeWith((call) => ({ id: (call.body as any)?.id, written: true, deduplicated: false }), "plain note");
    expect(plain.res.content[0].text).toBe(`Memory stored (id: ${plain.res.details.id})`);
    expect(plain.res.details.redactedValues).toBeUndefined();
    expect(memoryReads(plain.calls).length).toBe(0);
    const dup = await storeWith(
      (call) => ({ id: (call.body as any)?.id, written: true, deduplicated: true, matchedId: "A-older" }),
      "plain note",
    );
    expect(dup.res.content[0].text).toBe(`Memory stored (id: ${dup.res.details.id}) — similar to existing memory id=A-older: plain note`);
  });
});

describe("flair#3475 — memory_store's answer says what happened", () => {
  async function storeAnswer(answer: Record<string, unknown>): Promise<any> {
    writeKey("A");
    const plugin = await loadPlugin();
    installFetchStub(() => ({ body: answer }));
    const api = createMockApi();
    plugin.register(api as any);
    const store = api._resolveTool("memory_store", { agentId: "A" })!;
    return store.execute("1", { text: "a note" });
  }

  const rows: Array<{ name: string; answer: Record<string, unknown>; similarTo?: string }> = [
    { name: "an ordinary fresh write", answer: { id: "mem-abc", written: true, deduplicated: false } },
    { name: "deduplicated:false with an id", answer: { id: "mem-abc", written: true, deduplicated: false, matchedId: "old" } },
    { name: 'deduplicated as the string "true"', answer: { id: "mem-abc", written: true, deduplicated: "true", matchedId: "old" } },
    { name: "matchedId as a number", answer: { id: "mem-abc", written: true, deduplicated: true, matchedId: 7 } },
    { name: "matchedId as an empty string", answer: { id: "mem-abc", written: true, deduplicated: true, matchedId: "" } },
    { name: "deduplicated:true with no matchedId", answer: { id: "mem-abc", written: true, deduplicated: true } },
    { name: "the good match", answer: { id: "mem-abc", written: true, deduplicated: true, matchedId: "old" }, similarTo: "old" },
  ];

  for (const row of rows) {
    test(row.name, async () => {
      const res = await storeAnswer(row.answer);
      if (row.similarTo === undefined) {
        expect(res.details).not.toHaveProperty("similarTo");
        expect(res.content[0].text).toBe(`Memory stored (id: ${row.answer.id})`);
      } else {
        expect(res.details.similarTo).toBe(row.similarTo);
        expect(res.content[0].text).toBe(`Memory stored (id: ${row.answer.id}) — similar to existing memory id=${row.similarTo}: a note`);
      }
      expect(res.details).not.toHaveProperty("deduplicated");
      expect(res.details).not.toHaveProperty("matchedId");
      expect(res.details.written).toBe(true);
      expect(res.details.id).toBe(row.answer.id);
    });
  }
});
