/**
 * ─── Public in-process API (flair#956) ───────────────────────────────────────
 *
 * The facade that hides four internal implementation details a Harper engineer
 * should never have to learn:
 *
 *   1. A deep import path into our dist/
 *   2. That server.resources is keyed by REST path with no leading slash
 *   3. That the registry entry wraps the class in .Resource
 *   4. That creates need collectionResource() while reads do not
 *
 * And collapses the agentId double-pass (context + body) into one.
 *
 * ```ts
 * import { Flair } from "@tpsdev-ai/flair";
 * const flair = new Flair(server);
 * const planner = flair.as("planner");
 * await planner.memory.write("deploy runs at 0200 UTC");
 * ```
 *
 * The facade does NOT hide the security boundary. In-process identity is
 * asserted, not verified — co-location IS the grant. flair.as(id) requires a
 * non-empty id (runtime throw). flair.admin and flair.internal are separate,
 * greppable properties. The docs say plainly: build the context from your own
 * server-side state, never from request data.
 *
 * ── Internal implementation ─────────────────────────────────────────────────
 * Every operation delegates to the existing primitives in ./in-process.js
 * (agentContext, adminContext, internalContext, collectionResource). The facade
 * is additive — existing code using the raw seam continues to work.
 */

import {
  agentContext,
  adminContext,
  internalContext,
  collectionResource,
  InProcessContextError,
  type CallContext,
} from "./in-process.js";
import { agentIsAdmin } from "./agent-admin.js";
import { isPrincipalDeactivated } from "../src/lib/principal-status.js";

/**
 * Minimal structural interface for a Harper server — only the members the
 * facade actually touches. Structural rather than imported from "harper"
 * because the package exports `server` as a value (not a type), and the
 * `Server` interface in its internal typings is not part of the public API.
 * A consumer passes the real `server` object and TypeScript structural
 * compatibility accepts it.
 */
export interface FlairServer {
  resources: {
    get(name: string): { Resource: any } | undefined;
    getMatch(name: string): { Resource: any } | undefined;
    keys(): IterableIterator<string>;
  };
}

// ─── Re-export for the "./server" entry point ────────────────────────────────
export { agentContext, adminContext, internalContext, collectionResource, InProcessContextError };
export type { CallContext };

// ─── Co-hosted identity rules (flair#3236) ───────────────────────────────────
//
// A component that runs inside the same Harper as Flair needs Flair's own
// admin and deactivation answers. These re-export the implementations Flair's
// auth path uses, so both apply the same rule. A configured id decides admin
// with no row; a role-based admin decision and `active` need the current row.
export { agentIsAdmin, isPrincipalDeactivated };

// ─── Types ───────────────────────────────────────────────────────────────────

export interface MemoryWriteOptions {
  durability?: "standard" | "persistent" | "permanent" | "ephemeral";
  visibility?: "private" | "shared";
  tags?: string[];
  type?: string;
  id?: string;
}

export interface MemorySearchOptions {
  tags?: string[];
  limit?: number;
  type?: string;
  durability?: string;
  visibility?: string;
  since?: string;
  asOf?: string;
}

export interface RecallOptions {
  limit?: number;
  includeTrust?: boolean;
  abstain?: boolean;
  scoring?: "raw" | "composite";
  minScore?: number;
  since?: string;
  asOf?: string;
  tag?: string;
  subject?: string;
  subjects?: string[];
}

export interface RegisterAgentOptions {
  publicKey?: string;
  displayName?: string;
  runtime?: string;
  admin?: boolean;
}

export interface MemoryRecord {
  id: string;
  agentId: string;
  content: string;
  durability: string;
  visibility: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface SearchResult {
  id: string;
  content: string;
  score: number;
  agentId: string;
  [key: string]: unknown;
}

/** Flair's verdict for one principal (flair#3236). */
export interface PrincipalVerdict {
  /** Whether the Agent read produced a row for the id. */
  exists: boolean;
  /** {@link agentIsAdmin} for the id and row; a configured id answers true with no row. */
  admin: boolean;
  /** True only for a row {@link isPrincipalDeactivated} does not report deactivated. */
  active: boolean;
}

// ─── Resource resolution ─────────────────────────────────────────────────────

/**
 * A by-id read through the resource's static `get(id, context)` form, which
 * binds the id before `get()` runs. Classifies the result into three outcomes:
 *
 *  - A ROW: a non-null object that is not an array, an `Error` or a `Response`,
 *    whose `id` is a string equal to the requested id and that carries no
 *    `error` field. Resolves to the row.
 *  - ABSENT: `null`, `undefined`, a 404 `Response`, or an `{ error, status: 404 }`
 *    object. Resolves to `null`.
 *  - Anything else throws, so no caller can mistake it for a missing record:
 *    an array, a primitive, an object with a missing or different `id`, an
 *    object carrying `error` with any other status, or a non-404 `Response`.
 *
 * Callers map these outcomes themselves: `admin.principal()` turns a row into
 * `exists: true` and `null` into `exists: false`; the memory `get()` methods
 * return the row or `null`.
 *
 * Harper record instances may carry their own prototype, so this does not
 * require `Object.prototype`.
 */
async function readRowById(Cls: any, label: string, id: string, context: CallContext): Promise<any> {
  const result = await Cls.get(id, context);
  if (result instanceof Response) {
    if (result.status === 404) return null;
    throw new Error(`${label}.get(${id}) failed with HTTP ${result.status}`);
  }
  if (result === null || result === undefined) return null;
  const isObject = typeof result === "object" && !Array.isArray(result) && !(result instanceof Error);
  if (isObject && "error" in result) {
    const status = (result as any).status;
    if (status === 404) return null;
    if (status === undefined) {
      throw new Error(`${label}.get(${id}) failed: ${(result as any).error}`);
    }
    throw new Error(`${label}.get(${id}) failed with HTTP ${status}: ${(result as any).error}`);
  }
  if (isObject && typeof (result as any).id === "string" && (result as any).id === id) {
    return result;
  }
  throw new Error(`${label}.get(${id}) returned a result that is not a ${label} row`);
}

async function readMemoryById(Cls: any, id: string, context: CallContext): Promise<any> {
  return readRowById(Cls, "Memory", id, context);
}

/**
 * Resolve a Flair resource class from the Harper server registry.
 * Throws with a helpful message listing available resources if not found.
 */
function resolveResource(server: FlairServer, name: string): any {
  const entry = (server.resources as any).get?.(name) ?? server.resources.getMatch?.(name);
  if (!entry?.Resource) {
    const keys = [...(server.resources as any).keys()].sort();
    const available = keys.length > 0 ? keys.join(", ") : "(none)";
    throw new Error(
      `Flair is not loaded in this Harper instance.\n` +
        `The '${name}' resource was not found in the registry.\n` +
        `Available: [${available}]\n` +
        `Make sure @tpsdev-ai/flair is installed as a component of this instance.`,
    );
  }
  return entry.Resource;
}

// ─── AgentHandle ─────────────────────────────────────────────────────────────

/**
 * A handle that carries agent identity and scopes every operation to that agent.
 *
 * Returned by {@link Flair.as}. The agentId is validated at construction time
 * (runtime, not types) — missing, empty, blank, or non-string throws
 * {@link InProcessContextError}.
 *
 * **Security:** in-process identity is asserted, not verified. Build the
 * agentId from your own server-side state, never from request data.
 */
export class AgentHandle {
  readonly agentId: string;
  #server: FlairServer;
  #ctx: CallContext;

  constructor(server: FlairServer, agentId: string) {
    this.#server = server;
    this.agentId = agentId;
    // Throws InProcessContextError on missing/empty/blank id — see
    // resources/in-process.ts's safety-design block for why this is
    // not merely defensive.
    this.#ctx = agentContext(agentId);
  }

  /** Memory operations scoped to this agent. */
  get memory(): AgentMemory {
    return new AgentMemory(this.#server, this.#ctx, this.agentId);
  }

  /**
   * Semantic search scoped to this agent.
   *
   * ```ts
   * const hits = await planner.recall("deploy schedule", { limit: 5 });
   * ```
   */
  async recall(query: string, opts?: RecallOptions): Promise<SearchResult[]> {
    const Cls = resolveResource(this.#server, "SemanticSearch");
    const h = new Cls(undefined, this.#ctx);
    const body: Record<string, unknown> = { q: query, limit: opts?.limit ?? 5 };
    if (opts?.includeTrust === true) body.includeTrust = true;
    if (opts?.abstain === true) body.abstain = true;
    if (opts?.scoring) body.scoring = opts.scoring;
    if (opts?.minScore !== undefined) body.minScore = opts.minScore;
    if (opts?.since) body.since = opts.since;
    if (opts?.asOf) body.asOf = opts.asOf;
    if (opts?.tag) body.tag = opts.tag;
    if (opts?.subject) body.subject = opts.subject;
    if (opts?.subjects) body.subjects = opts.subjects;
    const result = await unwrap(await h.post(body));
    if (isFailureEnvelope(result)) {
      throw new Error(`recall() failed: ${result.error} (HTTP ${result.status})`);
    }
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.results)) return result.results;
    throw new Error(`recall() failed: ${result?.error ?? "unexpected response"}${result?.status ? ` (HTTP ${result.status})` : ""}`);
  }
}

// ─── AgentMemory (per-agent memory operations) ───────────────────────────────

class AgentMemory {
  #server: FlairServer;
  #ctx: CallContext;
  #agentId: string;

  constructor(server: FlairServer, ctx: CallContext, agentId: string) {
    this.#server = server;
    this.#ctx = ctx;
    this.#agentId = agentId;
  }

  /**
   * Write a memory as this agent.
   *
   * The agentId is stamped from the handle's context — the caller never
   * passes it, and any agentId in opts is overwritten. This collapses the
   * double-pass (context + body) into one.
   */
  async write(content: string, opts?: MemoryWriteOptions): Promise<MemoryRecord> {
    const Cls = resolveResource(this.#server, "Memory");
    const h: any = await collectionResource(Cls, this.#ctx);
    const body: Record<string, unknown> = {
      agentId: this.#agentId,
      content,
    };
    if (opts?.durability) body.durability = opts.durability;
    if (opts?.visibility) body.visibility = opts.visibility;
    if (opts?.tags) body.tags = opts.tags;
    if (opts?.type) body.type = opts.type;
    if (opts?.id) body.id = opts.id;
    return unwrap(await h.post(body));
  }

  /** Get a memory by id, scoped to this agent. Resolves to `null` when the record is absent or not readable by this agent. */
  async get(id: string): Promise<MemoryRecord | null> {
    const Cls = resolveResource(this.#server, "Memory");
    return readMemoryById(Cls, id, this.#ctx);
  }

  /**
   * Search memories scoped to this agent.
   *
   * Delegates to Memory.search() which applies the agent's read scope
   * (own records at any visibility + every other agent's non-private records;
   * grants are not consulted on reads — see resolveReadScope()).
   */
  async search(opts?: MemorySearchOptions): Promise<MemoryRecord[]> {
    const Cls = resolveResource(this.#server, "Memory");
    const h = new Cls(undefined, this.#ctx);
    const conditions: any[] = [];
    if (opts?.tags) {
      for (const tag of opts.tags) {
        conditions.push({ search_attribute: "tags", search_type: "contains", search_value: tag });
      }
    }
    if (opts?.type) {
      conditions.push({ search_attribute: "type", search_type: "equals", search_value: opts.type });
    }
    if (opts?.durability) {
      conditions.push({ search_attribute: "durability", search_type: "equals", search_value: opts.durability });
    }
    if (opts?.visibility) {
      conditions.push({ search_attribute: "visibility", search_type: "equals", search_value: opts.visibility });
    }
    const limit = opts?.limit;
    if (limit !== undefined && limit <= 0) return [];
    const query: any = conditions.length > 0 ? { conditions, operator: "and" } : {};
    if (limit !== undefined) query.limit = limit;
    const source = await unwrap(await h.search(conditions.length > 0 || limit !== undefined ? query : undefined));
    if (Array.isArray(source)) {
      return limit !== undefined ? source.slice(0, limit) : source;
    }
    if (source && typeof source[Symbol.asyncIterator] === "function") {
      const rows: MemoryRecord[] = [];
      for await (const row of source) {
        rows.push(row as MemoryRecord);
        if (limit !== undefined && rows.length >= limit) break;
      }
      return rows;
    }
    throw new Error(`memory.search() failed: ${source?.error ?? "unexpected response"}${source?.status ? ` (HTTP ${source.status})` : ""}`);
  }
}

// ─── AdminHandle ─────────────────────────────────────────────────────────────

/**
 * Flair-admin operations — unfiltered reads, cross-agent writes.
 *
 * **This is a root shell.** Every call site is greppable via
 * `git grep "flair.admin"`. Use for provisioning and maintenance only,
 * never as a request handler's default.
 *
 * The admin agentId is validated at construction time (same guard as
 * {@link AgentHandle}).
 */
export class AdminHandle {
  readonly agentId: string;
  #server: FlairServer;
  #ctx: CallContext;

  constructor(server: FlairServer, agentId: string) {
    this.#server = server;
    this.agentId = agentId;
    this.#ctx = adminContext(agentId);
  }

  /**
   * Register an agent through the Agent resource (full Principal shape).
   *
   * ```ts
   * await flair.admin.registerAgent("planner", { publicKey: "pending" });
   * ```
   */
  async registerAgent(id: string, opts?: RegisterAgentOptions): Promise<Record<string, unknown>> {
    const Cls = resolveResource(this.#server, "Agent");
    const h: any = await collectionResource(Cls, this.#ctx);
    const body: Record<string, unknown> = {
      id,
      name: id,
      displayName: opts?.displayName ?? id,
      publicKey: opts?.publicKey ?? "pending",
      runtime: opts?.runtime ?? "headless",
    };
    if (opts?.admin === true) body.admin = true;
    return unwrap(await h.post(body));
  }

  /** Memory operations with admin authority (unfiltered reads, cross-agent writes). */
  get memory(): AdminMemory {
    return new AdminMemory(this.#server, this.#ctx, this.agentId);
  }

  /**
   * Flair's verdict for one principal, read through Flair's Agent resource.
   *
   * Applies {@link agentIsAdmin} and {@link isPrincipalDeactivated} to the
   * row and returns only the three answers; the row itself is not returned.
   * The Agent read is classified by {@link readRowById}: only a row object
   * whose `id` is the requested id and that carries no `error` field counts as
   * existing. It rejects with no verdict when the Agent read throws, answers
   * with a non-404 error response, or carries an error object other than a
   * 404. On a 404 or a null read it resolves
   * `{ exists: false, admin: agentIsAdmin(agentId, null), active: false }`, so
   * `admin` still follows the configured-id rule. This PR does not assert what
   * a real Harper read failure returns.
   *
   * ```ts
   * const { exists, admin, active } = await flair.admin.principal("planner");
   * ```
   */
  async principal(agentId: string): Promise<PrincipalVerdict> {
    const Cls = resolveResource(this.#server, "Agent");
    const row = await readRowById(Cls, "Agent", agentId, this.#ctx);
    const exists = row !== null;
    return {
      exists,
      admin: agentIsAdmin(agentId, row),
      active: exists && !isPrincipalDeactivated(row),
    };
  }
}

// ─── AdminMemory ─────────────────────────────────────────────────────────────

class AdminMemory {
  #server: FlairServer;
  #ctx: CallContext;
  #agentId: string;

  constructor(server: FlairServer, ctx: CallContext, agentId: string) {
    this.#server = server;
    this.#ctx = ctx;
    this.#agentId = agentId;
  }

  /** Read any memory by id, unfiltered. Resolves to `null` for an absent id. */
  async get(id: string): Promise<MemoryRecord | null> {
    const Cls = resolveResource(this.#server, "Memory");
    return readMemoryById(Cls, id, this.#ctx);
  }

  /**
   * Write a memory attributed to another agent.
   *
   * ```ts
   * await flair.admin.memory.write("researcher", "provisioned memory", { visibility: "shared" });
   * ```
   */
  async write(asAgentId: string, content: string, opts?: MemoryWriteOptions): Promise<MemoryRecord> {
    const Cls = resolveResource(this.#server, "Memory");
    // Use adminContext for the acting admin, but stamp the target agentId
    // on the body so the memory is owned by the target agent.
    const h: any = await collectionResource(Cls, this.#ctx);
    const body: Record<string, unknown> = {
      agentId: asAgentId,
      content,
    };
    if (opts?.durability) body.durability = opts.durability;
    if (opts?.visibility) body.visibility = opts.visibility;
    if (opts?.tags) body.tags = opts.tags;
    if (opts?.type) body.type = opts.type;
    if (opts?.id) body.id = opts.id;
    return unwrap(await h.post(body));
  }
}

// ─── InternalHandle ──────────────────────────────────────────────────────────

/**
 * Trusted, unattributed, unfiltered operations — Flair's `internal` verdict.
 *
 * Reads see every agent's private records; writes are owned by nobody.
 * This exists for work that is genuinely infrastructure: provisioning a
 * principal, a migration, a maintenance sweep.
 *
 * Every call site is greppable via `git grep "flair.internal"`.
 */
export class InternalHandle {
  #server: FlairServer;
  #ctx: CallContext;

  constructor(server: FlairServer) {
    this.#server = server;
    this.#ctx = internalContext();
  }

  /** Raw Agent table access for provisioning. */
  get agentTable(): InternalAgentTable {
    return new InternalAgentTable(this.#server, this.#ctx);
  }
}

// ─── InternalAgentTable ──────────────────────────────────────────────────────

class InternalAgentTable {
  #server: FlairServer;
  #ctx: CallContext;

  constructor(server: FlairServer, ctx: CallContext) {
    this.#server = server;
    this.#ctx = ctx;
  }

  /** Write directly to the Agent resource (bypasses admin gate via internal context). */
  async put(record: Record<string, unknown>): Promise<Record<string, unknown>> {
    const Cls = resolveResource(this.#server, "Agent");
    const h: any = await collectionResource(Cls, this.#ctx);
    return unwrap(await h.post(record));
  }
}

// ─── Flair (the facade) ──────────────────────────────────────────────────────

/**
 * The public in-process API for Flair embedded in a Harper app.
 *
 * One handle per Harper instance. Resolves resources lazily on first use.
 *
 * ```ts
 * import { Flair } from "@tpsdev-ai/flair";
 * const flair = new Flair(server);
 * const planner = flair.as("planner");
 * await planner.memory.write("deploy runs at 0200 UTC");
 * ```
 *
 * **Security:** In-process identity is asserted, not verified — co-location
 * IS the grant. Build the agentId from your own server-side state, never
 * from request data. `flair.as(id)` requires a non-empty id (runtime throw).
 * `flair.admin` and `flair.internal` are separate, greppable properties for
 * deliberate escalation.
 */
export class Flair {
  #server: FlairServer;
  #adminHandle?: AdminHandle;

  constructor(server: FlairServer) {
    this.#server = server;
  }

  /**
   * Return a handle that acts as the given agent.
   *
   * The agentId is runtime-validated: missing, empty, blank, or non-string
   * throws {@link InProcessContextError}. Build it from your own server-side
   * state, never from request data.
   */
  as(agentId: string): AgentHandle {
    return new AgentHandle(this.#server, agentId);
  }

  /**
   * Admin operations — unfiltered reads, cross-agent writes.
   *
   * **This is a root shell.** Every call site is greppable via
   * `git grep "flair.admin"`. Use for provisioning and maintenance only.
   */
  get admin(): AdminHandle {
    // AdminHandle requires an agentId for attribution. We use a sentinel
    // that makes the admin identity visible in audit logs. The caller
    // should use a real admin agent id when possible.
    // Cached: the getter returns the same handle on every access so
    // flair.admin === flair.admin is true (flair#981).
    this.#adminHandle ??= new AdminHandle(this.#server, "_admin");
    return this.#adminHandle;
  }

  /**
   * Internal operations — trusted, unattributed, unfiltered.
   *
   * Every call site is greppable via `git grep "flair.internal"`.
   * Use for infrastructure work only: provisioning, migrations, maintenance.
   */
  get internal(): InternalHandle {
    return new InternalHandle(this.#server);
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * A structured failure: an object carrying an `error` and a numeric
 * `status` >= 400. Only these are rejected before results are extracted.
 */
function isFailureEnvelope(value: any): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "error" in value &&
    typeof value.status === "number" &&
    value.status >= 400
  );
}

/**
 * Unwrap a handler return value into a plain object.
 * Handlers may return a `Response` (the 401/403/400 guards) — surface its
 * JSON body so the caller sees the structured error rather than an opaque object.
 * A 2xx `Response` resolves to its parsed body unchanged; a non-2xx one becomes
 * `{ ...body, error, status }` with the response's own status winning.
 */
async function unwrap(value: any): Promise<any> {
  if (value && typeof value === "object" && typeof value.json === "function" && "status" in value) {
    const status = (value as any).status;
    const ok = typeof status === "number" && status >= 200 && status < 300;
    try {
      const body = await value.json();
      if (ok) return body;
      return { ...body, error: body?.error ?? "request failed", status };
    } catch {
      return { error: "request failed", status };
    }
  }
  return value;
}
