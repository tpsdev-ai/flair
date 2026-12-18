/**
 * mcp-tools.ts — the 18 curated flair tools for the Model-2 custom /mcp handler.
 * Curated BY CONSTRUCTION: this module implements a fixed set of tools, each a
 * thin wrapper over the existing flair Resource handler. No business logic is
 * re-implemented — the wrapped handlers (Memory / SemanticSearch /
 * BootstrapMemories / Soul / WorkspaceState / OrgEvent / AttentionQuery /
 * RecordUsage) enforce per-agent scoping/ownership via
 * `resolveAgentAuth(getContext())` (or, for `attention`, AttentionQuery's own
 * per-source scoping — see resources/AttentionQuery.ts's module doc), so the
 * MCP surface inherits the SAME security model as the signed-REST path. There
 * is no raw CRUD surface — the only way to reach the datastore through /mcp is
 * via one of these 17 semantic tools.
 *
 *   memory_search · memory_store · memory_update · memory_get · memory_delete ·
 *   memory_basement · memory_restore · skill_store · skill_search · skill_get ·
 *   bootstrap · soul_set · soul_get · flair_workspace_set · flair_orgevent ·
 *   attention · record_usage · team_directory
 *
 * ── The scoping seam ────────────────────────────────────────────────────────
 * The /mcp handler resolves the OAuth token's `sub` → a flair `Agent` id, then
 * calls a tool with a `ResolvedAgent { agentId, isAdmin }`. Each tool builds a
 * flair-shaped Resource context (`delegationContext`) carrying `request.tpsAgent`
 * + `request.tpsAgentIsAdmin`, so the wrapped handler scopes to the verified
 * agent exactly as an Ed25519-signed REST call would. Identity ALWAYS comes from
 * the resolved agent, never from the tool arguments — an agent can only act as
 * itself (no forging of agentId / authorId in the body).
 *
 * NOTE (flair#1580, vendored by flair#1683): MCP-facing metadata (name,
 * description, inputSchema, output shape) lives in the descriptor module
 * vendored at build time into `./tool-descriptors/` (source of truth:
 * packages/flair-tool-descriptors/src/index.ts — see
 * scripts/vendor-tool-descriptors.mjs). It is imported by RELATIVE PATH so it
 * resolves inside the packed tarball with no registry dependency on the
 * private descriptor package. This registry
 * binds each *native* descriptor to its Harper impl. The stdio adapter binds
 * the same list (stdio surface) to FlairClient HTTP — tool-set drift is
 * impossible by construction. One-sided tools (`attention`, archive verbs,
 * `relationship_store`) are flagged on the descriptor, not hand-exempted.
 */

/**
 * The delegated handler classes, held in a mutable registry, LAZILY loaded on
 * first use. Two reasons for the indirection:
 *
 *   1. Tests inject capture doubles via `__setHandlers` WITHOUT `mock.module`-ing
 *      the shared `resources/*.ts` files (a process-global bun mock that leaks
 *      into every other test file).
 *   2. The handler classes statically `import { Resource, databases } from
 *      "harper"`. Importing them lazily (dynamic import on first tool
 *      call, not at module top) keeps `mcp-tools`/`mcp-handler` free of a
 *      top-level Harper link, so importing the /mcp handler in a unit test never
 *      requires the full Harper module surface up front.
 *
 * Prod: first tool call loads the real classes against a fully-real Harper.
 */
import { AUTHORITY_FIELDS } from "./authority-field-guard.js";
import { MEMORY_ATTRIBUTE_SUFFIX_ERROR, addressesDeclaredMemoryAttribute } from "../src/lib/memory-attribute-address.js";
import type { RecordTypeName } from "./record-types.js";
import { resolveVersion } from "./version.js";
import { agentContext, adminContext, collectionResource } from "./in-process.js";
import { unionUsageMemoryIds } from "./usage-ids.js";
import { SKILL_TAG, isSkillWrite } from "./skill-write.js";
import { MCP_TOOL_SCOPES } from "./mcp-tool-scopes.js";
import {
  NATIVE_TOOL_DESCRIPTORS,
  toMcpToolDef,
  type McpToolDef,
} from "./tool-descriptors/index.js";
export type { McpToolDef };

type HandlerKey = "SemanticSearch" | "Memory" | "BootstrapMemories" | "Soul" | "WorkspaceState" | "OrgEvent" | "AttentionQuery" | "RecordUsage";
const H: Partial<Record<HandlerKey, any>> = {};

const LOADERS: Record<HandlerKey, () => Promise<any>> = {
  SemanticSearch: async () => (await import("./SemanticSearch.js")).SemanticSearch,
  Memory: async () => (await import("./Memory.js")).Memory,
  BootstrapMemories: async () => (await import("./MemoryBootstrap.js")).BootstrapMemories,
  Soul: async () => (await import("./Soul.js")).Soul,
  WorkspaceState: async () => (await import("./WorkspaceState.js")).WorkspaceState,
  OrgEvent: async () => (await import("./OrgEvent.js")).OrgEvent,
  AttentionQuery: async () => (await import("./AttentionQuery.js")).AttentionQuery,
  RecordUsage: async () => (await import("./RecordUsage.js")).RecordUsage,
};

/** Resolve a handler class — from the test override if set, else lazy-load + cache. */
async function handler(key: HandlerKey): Promise<any> {
  if (H[key]) return H[key];
  const cls = await LOADERS[key]();
  H[key] = cls;
  return cls;
}

/** TEST-ONLY: override the delegated handler classes. Returns a restore fn. */
export function __setHandlers(overrides: Partial<Record<HandlerKey, any>>): () => void {
  const prev = { ...H };
  Object.assign(H, overrides);
  return () => {
    for (const k of Object.keys(H) as HandlerKey[]) delete H[k];
    Object.assign(H, prev);
  };
}

/** The verified agent identity for an MCP tool call (resolved from the token sub). */
export interface ResolvedAgent {
  agentId: string;
  isAdmin: boolean;
  /**
   * flair#718 authorship-provenance: the OAuth token's verified `client_id`
   * claim (resources/mcp-handler.ts's handleToolCall — sourced from
   * `client_id`, NEVER `client_name`; see that stamp site for why). Optional
   * and absent when the token carries none. Threaded into the write tools
   * below as `claimedClient` on the POST/PUT body, which
   * resources/provenance.ts's buildProvenance folds into
   * `provenance.claimed.client` — records WHICH CLIENT authored the write,
   * grants ZERO authority, never read for access control/attribution/dedup.
   */
  clientId?: string;
}

/**
 * Build a flair-shaped Resource context for a delegated handler call. The
 * handlers read identity via `resolveAgentAuth(getContext())`, which checks
 * `context.request.tpsAgent` / `tpsAgentIsAdmin`. We construct exactly that shape
 * so the wrapped handler scopes to the verified agent — identical to the
 * signed-REST path. `headers.get("x-tps-agent")` is provided for handler paths
 * that read the header directly (e.g. MemoryBootstrap fallback).
 *
 * Critically: `tpsAnonymous` is NOT set and no Authorization header is present,
 * so `resolveAgentAuth` takes the `tpsAgent` annotation branch — a verified
 * agent, never anonymous, never a header re-verify.
 */
function delegationContext(agent: ResolvedAgent, tracePath?: "mcp" | "skill"): any {
  // Shape single-sourced from resources/in-process.ts — the same context an
  // embedding Harper app builds to act as one of its agents — plus the
  // `x-tps-agent` header shim the delegated handlers' own header-reading paths
  // expect.
  //
  // The admin branch is spelled out rather than passed as a flag: adminContext()
  // is the greppable name for "this call carries flair-admin authority". Both
  // constructors THROW on an empty agent id, which is the outcome we want here —
  // a token that resolved to no principal must fail the tool call, never fall
  // through to flair's unfiltered `internal` verdict.
  const ctx = agent.isAdmin ? adminContext(agent.agentId) : agentContext(agent.agentId);
  if (tracePath) ctx.request.tpsTracePath = tracePath;
  ctx.request.headers = {
    get: (k: string) => (k.toLowerCase() === "x-tps-agent" ? agent.agentId : undefined),
  };
  ctx.user = undefined;
  return ctx;
}

/**
 * Unwrap a handler return value into a plain object/string for the MCP result.
 * Handlers may return a `Response` (the 401/403/400 guards) — surface its JSON
 * body (and status) so the client sees the structured error rather than an
 * opaque object. A thrown handler error propagates to the caller (the handler
 * maps it to a JSON-RPC error).
 */
async function unwrap(value: any): Promise<any> {
  if (value && typeof value === "object" && typeof value.json === "function" && "status" in value) {
    try {
      const body = await value.json();
      return { error: body?.error ?? "request failed", status: value.status, ...body };
    } catch {
      return { error: "request failed", status: (value as any).status };
    }
  }
  return value;
}

/** flair#3435: the refusal a caller id that addresses a declared Memory
 *  attribute gets, shaped as unwrap() reports a resource refusal. */
function attributeAddressRefusal(): { error: string; message: string; status: number } {
  return {
    error: MEMORY_ATTRIBUTE_SUFFIX_ERROR,
    message: "Memory id must not address a declared Memory attribute.",
    status: 400,
  };
}

/**
 * flair#1188 — the internal, embedding-engine-owned fields a memory record
 * carries that must NEVER cross the MCP surface. Both are server-managed and
 * useless (or misleading) to a connector:
 *
 *   - `embedding`     — the raw 768-float HNSW vector; thousands of noise
 *                       tokens per record on a fixed-budget chat connector, and
 *                       the caller can do nothing with it (flair#1188).
 *   - `embeddingModel` — the model id stamped on every write
 *                       (resources/Memory.ts stamps `content.embeddingModel =
 *                       getModelId()`; schemas/memory.graphql declares it
 *                       @indexed). The WRITE wrappers already treat it as
 *                       internal — memory_update `delete`s it from both the
 *                       overwrite and the supersede record — so the READ path
 *                       must strip it too, or memory_get leaks an internal
 *                       field the write echoes hide (flair#1213, Sherlock #1).
 *
 * Exported so the flair#1213 conformance "no leaked internal fields" invariant
 * enumerates the SAME list this function strips: the strip and the assertion
 * cannot drift, and adding a field here automatically extends both.
 */
export const INTERNAL_MEMORY_FIELDS = ["embedding", "embeddingModel"] as const;

/**
 * flair#1188 / flair#1213 — remove the internal embedding-engine fields (see
 * `INTERNAL_MEMORY_FIELDS`) from a record before it is returned over the MCP
 * surface. Returns a shallow copy WITHOUT those fields (never mutates the
 * source record), and passes through anything that is not a plain record —
 * null, primitives, arrays, and the `{ error, status }` shapes `unwrap`
 * produces — untouched.
 *
 * `memory_search` already projects with an explicit select that omits
 * `embedding` (resources/semantic-retrieval-core.ts's DEFAULT_SELECT), and
 * `bootstrap` uses the same select-without-embedding pushdown, so this is only
 * needed on the FULL-record read/write paths (memory_get, and the write
 * responses that echo the stored row).
 */
function stripInternalFields(value: any): any {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  let out = value;
  let copied = false;
  for (const field of INTERNAL_MEMORY_FIELDS) {
    if (field in out) {
      if (!copied) { out = { ...out }; copied = true; }
      delete out[field];
    }
  }
  return out;
}

/** The Memory text fields a redacted write's `stored` reports: the list
 *  REDACTED_MEMORY_FIELDS in resources/memory-redaction.ts, repeated here
 *  because importing that module loads harper, which this module reaches only
 *  through its lazy handler loaders. */
const STORED_TEXT_FIELDS = ["content", "summary", "trigger"] as const;

/** The skill fields a redacted skill write's `stored` also reports (flair#2575):
 *  REDACTED_SKILL_FIELDS plus the accepted `tags` entries. */
const STORED_SKILL_FIELDS = ["name", "description", "tags"] as const;

/**
 * flair#2537, flair#2541 — the /mcp write echo after a server-side redaction. A Memory
 * write whose text the server redacted answers with `redactedValues` and, since
 * flair#2467, `stored`: the post-redaction values of the `content`, `summary`
 * and `trigger` the write carried, as it committed them. The echo takes those
 * fields from `stored`, drops `stored` itself, and makes no read after the
 * write, so a later write to the row cannot change what this one reports. With
 * the count and no string `stored.content`, the echo has no `content`,
 * `summary` or `trigger` and sets `contentWithheld: true`; the caller's input
 * is never put in their place. flair#2575: a skill-tagged write's `stored` also
 * carries the redacted `name`, `description` and `tags` when the write supplied
 * them, and the echo reports them from `stored` the same way. A response with
 * no count, an error result
 * included, is returned as it came.
 */
function redactedWriteEcho(response: any): any {
  if (!response || typeof response !== "object" || Array.isArray(response)) return response;
  if (typeof response.redactedValues !== "number" || response.redactedValues <= 0) return response;
  const echo: Record<string, unknown> = { ...response };
  delete echo.stored;
  for (const field of STORED_TEXT_FIELDS) delete echo[field];
  const stored = response.stored;
  if (!stored || typeof stored !== "object" || Array.isArray(stored) || typeof stored.content !== "string") {
    echo.contentWithheld = true;
    return echo;
  }
  for (const field of STORED_TEXT_FIELDS) {
    if (typeof stored[field] === "string") echo[field] = stored[field];
  }
  // flair#2575 — a skill write's `stored` also carries the redacted skill fields
  // (its `metadata` `name`/`description` and the whole `tags` array); the echo
  // reports them from `stored` just as it does the Memory text fields.
  for (const field of STORED_SKILL_FIELDS) {
    if (field === "tags") {
      if (Array.isArray(stored.tags)) echo.tags = stored.tags;
    } else if (typeof stored[field] === "string") {
      echo[field] = stored[field];
    }
  }
  return echo;
}

// ── Tool implementations (thin wrappers over existing handlers) ──────────────
//
// Each takes the resolved agent + the parsed tool arguments and returns a plain
// JSON-serializable value. Identity is taken from `agent`, never from `args`.

async function memorySearch(agent: ResolvedAgent, args: any) {
  const Cls = await handler("SemanticSearch");
  const h = new Cls(undefined, delegationContext(agent, "mcp"));
  const body: Record<string, unknown> = { q: args?.query, limit: args?.limit ?? 5 };
  // flair#744 slice 1 — opt-in inline trust block per result. Forwarded ONLY
  // when requested so a plain search delegates a byte-identical body.
  if (args?.includeTrust === true) body.includeTrust = true;
  // flair#744 slice 2 — opt-in abstention verdict. Forwarded ONLY when
  // requested so a plain search delegates a byte-identical body.
  if (args?.abstain === true) body.abstain = true;
  // flair#1472 — opt-in basement inclusion. Forwarded ONLY when requested so a
  // plain search delegates a byte-identical body (archived excluded by default).
  if (args?.includeArchived === true) body.includeArchived = true;
  return unwrap(await h.post(body));
}

async function memoryStore(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Memory");
  const h: any = await collectionResource(Cls, delegationContext(agent));
  // agentId is the RESOLVED agent — Memory.post also re-checks ownership via
  // resolveAgentAuth, so a mismatched body agentId would 403 anyway; we set it
  // to the verified id so the write is correctly owned.
  const body: Record<string, unknown> = {
    agentId: agent.agentId,
    content: args?.content,
    type: args?.type ?? "session",
    durability: args?.durability ?? "standard",
    tags: args?.tags,
  };
  // flair#718 authorship-provenance: forward the resolved OAuth client_id
  // (never a tool argument — no forging) as claimedClient; Memory.post()
  // folds it into provenance.claimed.client and strips it from the row.
  // Omitted entirely when the token carried no client_id.
  if (agent.clientId) body.claimedClient = agent.clientId;
  // flair#744 slice A: citation-on-write — forward the optional
  // usedMemoryIds array only when the caller actually supplied it, so an
  // omitted citation list delegates a byte-identical body (Memory.post()
  // consumes-and-strips this before the row is written, then credits each
  // id post-commit through the shared usage ledger).
  if (Array.isArray(args?.usedMemoryIds)) body.usedMemoryIds = args.usedMemoryIds;
  // flair#991 writer-controlled sharing intent. Forwarded ONLY when the caller
  // actually supplied it, so an omitted visibility delegates a byte-identical
  // body and Memory.post() applies its durability-keyed default.
  //
  // ── Why an unrecognized value is REJECTED, not dropped and not passed on ──
  // `visibility` is a free-form String in schemas/memory.graphql, and the read
  // scope asks `isPrivateVisibility()` — an exact match on the literal
  // "private" — so EVERY other string, typos included, reads as non-private
  // and is returned to every agent on the instance. Both of the softer
  // options therefore fail in the unsafe direction:
  //   - forwarding it: `visibility: "prvate"` persists a row the caller
  //     believes is owner-only and that every agent can in fact read;
  //   - silently dropping it: falls back to the durability-keyed default,
  //     which for a permanent/persistent write is `shared` — same outcome,
  //     with no argument left in the record to explain it.
  // A misspelled argument must never widen who can read a memory, so the tool
  // call fails and says so. The allowlist is deliberately not derived from
  // isPrivateVisibility(): that predicate must stay "is it exactly private"
  // for the no-visibility-field migration invariant (see
  // resources/memory-visibility.ts), which is a READ-side rule and cannot
  // double as a WRITE-side allowlist.
  if (args?.visibility !== undefined && args?.visibility !== null) {
    if (args.visibility !== "private" && args.visibility !== "shared") {
      return {
        error: "invalid_visibility",
        status: 400,
        message: `visibility must be "private" or "shared" (got: ${JSON.stringify(args.visibility)}). Omit it to use the durability-keyed default: permanent/persistent -> shared, standard/ephemeral -> private.`,
      };
    }
    body.visibility = args.visibility;
  }
  // flair#1940 slice 2b — the host-source envelope. Forwarded ONLY when the
  // caller actually supplied it, so a store without a pointer delegates a
  // byte-identical body. This wrapper adds NO second schema: `Memory.post()`
  // validates the pointer with the SAME server-side validator the REST write
  // uses (`resources/host-source.ts`'s validateHostSource, A2) and returns its
  // 400 on an invalid pointer — reject, never coerce. `sessionId` is a declared,
  // client-writable Memory attribute (schemas/memory.graphql); both are omitted
  // from the body unless supplied.
  if (args?.hostSource !== undefined && args?.hostSource !== null) body.hostSource = args.hostSource;
  if (args?.hostSourceScope !== undefined && args?.hostSourceScope !== null) body.hostSourceScope = args.hostSourceScope;
  if (args?.sessionId !== undefined && args?.sessionId !== null) body.sessionId = args.sessionId;
  // flair#1188 — memory_store's response goes through the same buildWriteResponse
  // echo as memory_update; strip the server-regenerated embedding so no write
  // tool ever inlines the vector. No-op when the response carries none.
  // flair#2537 — a redacted write reports the stored text from its own
  // response (redactedWriteEcho).
  return redactedWriteEcho(stripInternalFields(await unwrap(await h.post(body))));
}

/**
 * skill_store — write a skill-tagged Memory (flair#1542 component 2).
 *
 * A skill is a Memory tagged "skill" (reuse the substrate — no new table).
 * This tool is a thin wrapper over the SAME Memory.post() write path as
 * memory_store — it re-implements NO business logic. The three skill-specific
 * rules (embed from `trigger`, SkillScan gate before the embed, forced
 * durability=persistent) are enforced SERVER-SIDE in resources/Memory.ts /
 * resources/skill-write.ts, so this wrapper only shapes the body:
 *
 *   - `trigger` → Memory.trigger (the "when to use" text — the recall signal)
 *   - `content` → Memory.content (the full procedure)
 *   - `tags`    → Memory.tags (with "skill" prepended)
 *   - `name`/`description` → folded into Memory.metadata (opaque JSON blob,
 *     store-and-return, never parsed server-side) so the later skill recall
 *     tools can surface them.
 *
 * durability is NOT set here — the server forces it to "persistent" for any
 * skill-tagged write (and rejects an explicit ephemeral/session), so a caller
 * cannot accidentally write a reaped skill.
 */
async function skillStore(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Memory");
  const h: any = await collectionResource(Cls, delegationContext(agent));
  const body: Record<string, unknown> = {
    agentId: agent.agentId,
    content: args?.content,
    trigger: args?.trigger,
    tags: ["skill", ...(Array.isArray(args?.tags) ? args.tags : [])],
  };
  // flair#718 authorship-provenance — same claimedClient passthrough as
  // memory_store (never a tool argument; sourced from the resolved token).
  if (agent.clientId) body.claimedClient = agent.clientId;
  // name/description are SKILL.md frontmatter fields with no dedicated Memory
  // column; fold them into the opaque metadata blob.
  const meta: Record<string, unknown> = {};
  if (typeof args?.name === "string" && args.name.length > 0) meta.name = args.name;
  if (typeof args?.description === "string" && args.description.length > 0) meta.description = args.description;
  if (Object.keys(meta).length > 0) body.metadata = JSON.stringify(meta);
  // flair#2541 — a redacted write reports the stored text from its own
  // response (redactedWriteEcho); the skill's write path is Memory.post().
  return redactedWriteEcho(stripInternalFields(await unwrap(await h.post(body))));
}

/**
 * flair#1546 — the lightweight skill CATALOG card. skill_search is progressive
 * disclosure: it returns "which skill applies", never the full procedure. A card
 * carries ONLY id/name/trigger/description/tags/agentId — enough to choose a
 * skill — and the caller then skill_get's the chosen id for the procedure.
 *
 * `name`/`description` are SKILL.md frontmatter with no dedicated Memory column;
 * skill_store folds them into the opaque `metadata` JSON blob, so this parses
 * them back out defensively (a corrupt/absent blob simply yields no name/desc).
 * `content` (the procedure) and the raw embedding are DELIBERATELY absent — the
 * skill_search contract forbids them on each card.
 */
function projectSkillCard(r: any): Record<string, unknown> {
  let name: string | undefined;
  let description: string | undefined;
  if (typeof r?.metadata === "string" && r.metadata.length > 0) {
    try {
      const m = JSON.parse(r.metadata);
      if (m && typeof m === "object") {
        if (typeof m.name === "string") name = m.name;
        if (typeof m.description === "string") description = m.description;
      }
    } catch { /* opaque/corrupt metadata → no name/description on the card */ }
  }
  return {
    id: r?.id,
    name,
    trigger: r?.trigger,
    description,
    tags: r?.tags,
    agentId: r?.agentId,
  };
}

/**
 * skill_search — recall skill-tagged Memories for a task (flair#1546 component 1).
 *
 * The core recall tool, and a THIN wrapper over the SAME SemanticSearch handler
 * as memory_search — it re-implements NO retrieval or scoping logic. It rides:
 *   - a tags-equals seek for the "skill" tag (only skill rows are candidates);
 *   - the HNSW leg over the stored embedding — which for a skill row IS the
 *     `trigger` embedding (#1543), so the task is ranked against "when to use";
 *   - the 'query' inputType SemanticSearch already applies to the task string;
 *   - Non-admin searches use resolveReadScope: own records at any visibility
 *     plus other agents' non-private records. Administrator searches can
 *     include private skills.
 * Identity is the RESOLVED agent; no body agentId is forwarded, so a caller can
 * never widen scope past its own read-scope (the SemanticSearch cross-agent
 * guard would 403 a mismatch anyway).
 *
 * The drawer / working-set scope named in the spec is Deliverable B and does
 * NOT exist yet (see resources/MemoryArchive.ts / memory_restore's doc) — there
 * is no working-set layer to compose with, so scope today is exactly
 * resolveReadScope's open-within-org read. When drawers land, this rides
 * whatever scope SemanticSearch resolves, for free.
 */
async function skillSearch(agent: ResolvedAgent, args: any) {
  const Cls = await handler("SemanticSearch");
  const h = new Cls(undefined, delegationContext(agent, "skill"));
  const res = await unwrap(await h.post({
    q: args?.task,
    tag: SKILL_TAG,
    limit: args?.limit ?? 5,
    // name/description live in the metadata blob; trigger is not in
    // DEFAULT_SELECT — opt both into the projection so the card can carry them.
    includeMetadata: true,
    includeTrigger: true,
  }));
  // A guard/error Response unwraps to `{ error, status }` (no `results`) — pass
  // it through untouched so the caller sees the structured refusal.
  if (!res || typeof res !== "object" || !Array.isArray((res as any).results)) return res;
  // Progressive disclosure: return the CATALOG (lightweight cards), never the
  // full procedure. `_warning` / any other top-level keys pass through.
  return { ...res, results: (res as any).results.map(projectSkillCard) };
}

/**
 * skill_get — the full skill by id (flair#1546 component 2).
 *
 * A thin wrapper over Memory.get() — the SAME by-id read as memory_get, under
 * the SAME read-scope gate (makeByIdReadGate → resolveReadScope): a non-admin
 * caller cannot read another agent's private skill; administrators retain
 * access, exactly as a private memory does. Non-admin reads of retained closed
 * skill payloads also apply `closedSkillPayloadReadable`; a failed check
 * returns 404 by id or omits the collection row. skill_get is the disclosure
 * step after skill_search's catalog: it returns the full procedure
 * (`content`) + trigger + metadata.
 *
 * It is a SKILL tool, not a general reader: a readable id that is NOT a skill
 * returns the same 404 as an unreadable id. Returning it would (a) make
 * skill_get an alias for memory_get, and (b) reveal a readable non-skill
 * memory's existence through a skill-shaped call; a uniform 404 does neither.
 * The embedding fields are always stripped (flair#1593) — there is no
 * includeEmbedding opt-in. memory_get keeps that flag (flair#1188).
 */
async function skillGet(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Memory");
  // flair#1181 — by-id reads use the STATIC `Cls.get(id, context)` form (see
  // memoryGet for the full rationale). Read-scope is enforced inside Memory.get.
  const result = await unwrap(await Cls.get(args?.id, delegationContext(agent)));
  // A NOT_FOUND / unreadable id unwraps to `{ error, status }` — pass it through.
  if (!result || typeof result !== "object" || (result as any).error != null) return result;
  // Skill-only: a readable non-skill row is reported as not found rather than
  // returned (see the doc above).
  if (!isSkillWrite(result)) return { error: "skill not found", status: 404 };
  // flair#1593 — always strip. includeEmbedding used to bypass this and
  // ride the raw vector; nothing in the skill_get contract needs it.
  return stripInternalFields(result);
}

/**
 * memory_update — id-targeted, dedup-BYPASSED overwrite/version path (memory-
 * integrity fix). Mirrors flair-client's MemoryApi.update() (packages/
 * flair-client/src/client.ts), reimplemented against the resource instance
 * API instead of HTTP since this handler calls the Memory resource directly
 * (same pattern as memoryStore vs the flair-mcp stdio tool). Auth is enforced
 * by Memory.get()/Memory.put()/Memory.post()'s EXISTING ownership checks — no
 * parallel auth logic here.
 *
 * Default (preserveHistory unset/false): read the existing record, merge the
 * new content on top (Harper PUT is full-record replacement — never send a
 * bare partial), clear the stale embedding so the server regenerates it, and
 * PUT the merged record back to the SAME id.
 *
 * preserveHistory: true: write a NEW id with `supersedes: id`. Memory.post()
 * validates/authorizes the supersede (denying a cross-agent supersede without
 * a "write" MemoryGrant) and closes the old record's validTo AFTER the new
 * record is written (never the reverse — see resources/Memory.ts).
 */
async function memoryUpdate(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Memory");
  const id = args?.id;
  const content = args?.content;
  const preserveHistory = args?.preserveHistory === true;

  // flair#3435: the default path reads with the CALLER's id and then PUTs the
  // row the read returned. Over REST, `x.meta` addresses an attribute of row
  // `x`; this tool refuses such an id before the read, as the REST paths do.
  if (!preserveHistory && addressesDeclaredMemoryAttribute(id)) return attributeAddressRefusal();

  // flair#1181 — the existing-record fetch is a by-id READ and must use the
  // STATIC `Cls.get(id, context)` form (see memoryGet). The instance
  // `new Cls(undefined, ctx).get(id)` returned `undefined` for the caller's own
  // record (getProperty on an unloaded instance), so memory_update 404'd
  // ("memory not found") on the connector path before it ever reached a write.
  //
  // flair#1213 — the get MUST be `unwrap`ped (as memoryGet does), not consumed
  // raw. Memory.get()'s makeByIdReadGate returns a NOT_FOUND() *Response* (404)
  // for an absent or non-readable id — a TRUTHY object with no `id` — so the
  // bare `if (!existing)` guard never fired: the code fell through and PUT a
  // record whose id spread off the Response as `undefined`, throwing the
  // MISDIRECTING "Invalid primary key of null" instead of a clean 404. This is
  // the same by-id-read-on-the-connector-seam class as #1181, caught by the
  // conformance error contract (Kern #5). Unwrap, then treat a 404/error/absent
  // result as "not found".
  const existing = await unwrap(await Cls.get(id, delegationContext(agent)));
  if (!existing || (existing as any).error != null || (existing as any).status === 404) {
    return { error: "memory not found", status: 404 };
  }

  if (preserveHistory) {
    const newId = `${agent.agentId}-${crypto.randomUUID()}`;
    const record: Record<string, unknown> = {
      ...existing,
      id: newId,
      content,
      supersedes: id,
      createdAt: new Date().toISOString(),
    };
    delete record.updatedAt;
    delete record.embedding;
    delete record.embeddingModel;
    delete record.validFrom;
    delete record.validTo;
    delete record.archivedAt;
    // A successor contains new, unreviewed content; keep the verdict on its
    // predecessor instead of claiming that the new version was approved.
    for (const field of AUTHORITY_FIELDS.Memory) delete record[field];
    // flair#1189 — retrievalCount and lastRetrieved are RECORD-scoped, not
    // lineage-scoped: a brand-new successor record has no retrieval history of
    // its OWN, so it must start with none. Inheriting them from the superseded
    // record via the `...existing` spread produced a successor whose
    // lastRetrieved PREDATED its own createdAt ("retrieved 8h before it
    // existed"), silently corrupting any recency/usage-based ranking that reads
    // these fields. Reset both here, at succession construction — NOT server-
    // side, because `supersedes` is a PERMANENT property of every successor and
    // legitimate later retrievalCount bumps route through MemoryHitStat
    // (resources/hit-tracking.ts) on the successor's own id. Usage/citation-
    // ledger counters (usageCount, the #1147
    // citation ledger) are a SEPARATE, arguably lineage-scoped question and are
    // deliberately left untouched here (#1147's usage loop is currently inert).
    record.retrievalCount = 0;
    delete record.lastRetrieved;
    // flair#718 authorship-provenance — see memoryStore's comment: forward
    // the resolved OAuth client_id (never forgeable via args) so the NEW
    // version's provenance records which client authored this update.
    if (agent.clientId) record.claimedClient = agent.clientId;
    // A create needs a COLLECTION-bound instance (see resources/in-process.ts).
    const coll: any = await collectionResource(Cls, delegationContext(agent));
    // flair#1188 — the write response echoes the stored row (Memory.post
    // regenerates the embedding server-side), so strip the vector before it
    // returns over the MCP surface. No-op when the response carries none.
    // flair#2537 — a redacted write reports the stored text from its own
    // response (redactedWriteEcho); for a skill, the successor row's text.
    return redactedWriteEcho(stripInternalFields(await unwrap(await coll.post(record))));
  }

  const merged: Record<string, unknown> = { ...existing, content, updatedAt: new Date().toISOString() };
  delete merged.embedding;
  delete merged.embeddingModel;
  // flair#718 authorship-provenance — see memoryStore's comment above.
  if (agent.clientId) merged.claimedClient = agent.clientId;
  // flair#1181 — the default merge write must ALSO use the STATIC transactional
  // path, `Cls.put(merged, context)`, NOT an instance `new Cls(undefined, ctx).put(merged)`.
  // An unloaded instance has no primary key, so its put()/save() throws
  // "Invalid primary key type: undefined" (proven by the memory_update
  // round-trip integration test). The pre-#1181 code never hit this because the
  // broken by-id read above 404'd first — migrating the read to static exposed
  // the same unloaded-instance defect on the write. The static form loads the
  // row by `merged.id` and threads the context, then dispatches through
  // Memory.put()'s own ownership gate — no scope change, same as the read.
  // flair#1188 — strip the embedding from the echoed write response (Memory.put
  // regenerates the vector server-side); no-op when the response carries none.
  // flair#2537 — a redacted write reports the stored text from its own
  // response (redactedWriteEcho).
  return redactedWriteEcho(stripInternalFields(await unwrap(await Cls.put(merged, delegationContext(agent)))));
}

// ── flair#1472 memory_basement / memory_restore ──────────────────────────────
// The user-facing archive action. `archived` is a VISIBILITY flag, not a
// deletion. Basementing retains the row and excludes it from bootstrap and
// default semantic search; the write still applies Memory.put()'s validation,
// redaction and provenance stamping. By-id retrieval remains subject to
// Memory's read checks; `includeArchived: true` removes the semantic-search
// archive filter while retaining the other retrieval filters. Restore is the
// deliberate inverse: it clears the archive state globally, not in a
// session-local view (that is drawers, Deliverable B, which does not exist
// yet); other read and retrieval conditions still apply. Non-admin agent reads
// use Memory.get()'s owner-and-visibility scope; administrator and trusted
// internal reads are unfiltered. Non-admin reads of retained closed skill
// payloads also apply `closedSkillPayloadReadable`; a failed check returns 404
// by id or omits the collection row.
// Mutating another agent's record requires administrator or trusted internal
// authority (Memory.put()'s stampAttribution gate).
async function memoryBasement(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Memory");
  const id = args?.id;
  // flair#3435: same read-then-PUT hazard as memory_update's default path.
  if (addressesDeclaredMemoryAttribute(id)) return attributeAddressRefusal();
  const existing = await unwrap(await Cls.get(id, delegationContext(agent)));
  if (!existing || (existing as any).error != null || (existing as any).status === 404) {
    return { error: "memory not found", status: 404 };
  }
  const merged: Record<string, unknown> = {
    ...existing,
    archived: true,
    archivedBy: agent.agentId,
    updatedAt: new Date().toISOString(),
  };
  // Memory.put() stamps archivedAt when archived===true (see Memory.ts). The
  // archive request retains the existing embedding and delegates text
  // redaction and embedding handling to Memory.put() — do NOT clear it
  // (clearing would force a needless re-embed and, if the embedding engine is
  // unavailable, would silently drop the vector).
  if (agent.clientId) merged.claimedClient = agent.clientId;
  // flair#2541 — the write path redacts the row it re-puts; report the stored
  // text from that write's own response (redactedWriteEcho).
  return redactedWriteEcho(stripInternalFields(await unwrap(await Cls.put(merged, delegationContext(agent)))));
}

async function memoryRestore(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Memory");
  const id = args?.id;
  // flair#3435: same read-then-PUT hazard as memory_update's default path.
  if (addressesDeclaredMemoryAttribute(id)) return attributeAddressRefusal();
  const existing = await unwrap(await Cls.get(id, delegationContext(agent)));
  if (!existing || (existing as any).error != null || (existing as any).status === 404) {
    return { error: "memory not found", status: 404 };
  }
  const merged: Record<string, unknown> = {
    ...existing,
    archived: false,
    updatedAt: new Date().toISOString(),
  };
  delete merged.archivedAt;
  delete merged.archivedBy;
  if (agent.clientId) merged.claimedClient = agent.clientId;
  // flair#2541 — the write path redacts the row it re-puts; report the stored
  // text from that write's own response (redactedWriteEcho).
  return redactedWriteEcho(stripInternalFields(await unwrap(await Cls.put(merged, delegationContext(agent)))));
}

async function memoryGet(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Memory");
  // flair#1181 — by-id reads MUST use the STATIC `Cls.get(id, context)` form,
  // never an instance `new Cls(undefined, ctx).get(id)`. Harper routes an
  // instance `.get(<string>)` on an UNLOADED record (tables leave
  // `loadAsInstance` at its `undefined` default) to `getProperty()` — a field
  // accessor that returns `undefined` — so the read never loads the row and
  // `makeByIdReadGate`'s `!record` branch 404s the caller's OWN record (one
  // call after a successful store). The static form is the same transactional
  // path the Ed25519 REST route takes: it loads the row, hands the override a
  // `RequestTarget` (never a bare string), and still dispatches through
  // Memory.get() → makeByIdReadGate → resolveReadScope, so the scope model is
  // unchanged: non-admin agents can read their own and other agents'
  // non-private records; administrator reads are unfiltered. Non-admin reads of
  // retained closed skill payloads also apply `closedSkillPayloadReadable`; a
  // failed check returns 404 by id or omits the collection row. See
  // resources/in-process.ts:223.
  //
  // flair#744 slice 1 — opt-in inline trust block. The instance call passed
  // `includeTrust` as a 2nd positional opts arg to get(); the static form has
  // no opts slot (arg 2 is the context), so fold it into the RequestTarget as
  // a plain `{ id, includeTrust }` property — Memory.get()'s wantsTrust() reads
  // it there (the in-process shape alongside the HTTP query-param shape).
  const target = args?.includeTrust === true ? { id: args?.id, includeTrust: true } : args?.id;
  const result = await unwrap(await Cls.get(target, delegationContext(agent)));
  // flair#1188 — a by-id get loads the FULL record, including the 768-float
  // `embedding` vector (search/bootstrap project it out; a raw get does not).
  // Strip it by default so a chat connector isn't flooded with thousands of
  // useless tokens per record; return it only when the caller explicitly opts
  // in via includeEmbedding.
  return args?.includeEmbedding === true ? result : stripInternalFields(result);
}

async function memoryDelete(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Memory");
  // flair#1181 — STATIC `Cls.delete(id, context)`, not an instance
  // `new Cls(undefined, ctx).delete(id)`. Memory.delete()'s override loads the
  // row via `super.get(id)` to enforce the permanent-memory admin guard; on an
  // unloaded instance that `super.get(<string>)` hit the same `getProperty()`
  // dead end (`undefined`), so the guard's `record.durability === "permanent"`
  // check was SILENTLY SKIPPED and the delete fell through to an unguarded
  // `super.delete(id)`. The static form loads the row first (RequestTarget,
  // not a bare string), so the override sees the real record and the
  // ownership/durability guard runs as intended.
  return unwrap(await Cls.delete(args?.id, delegationContext(agent)));
}

async function bootstrap(agent: ResolvedAgent, args: any) {
  const Cls = await handler("BootstrapMemories");
  const h = new Cls(undefined, delegationContext(agent));
  const body: Record<string, unknown> = {
    agentId: agent.agentId,
    maxTokens: args?.maxTokens ?? 4000,
    currentTask: args?.currentTask,
    channel: args?.channel,
    surface: args?.surface,
    subjects: args?.subjects,
    entities: args?.entities,
    // flair#1199 — a /mcp connector consumes the STRUCTURED containers
    // (soul/memories/predicted/teammateFindings), so the prose `context` mirror
    // is OFF by default here: shipping both doubled the payload past maxTokens
    // (the reported ~2× overrun). The resource itself defaults includeContext
    // true (the REST/CLI prose path); this wrapper flips it for the connector,
    // and forwards an explicit true when a caller wants the prose anyway.
    includeContext: args?.includeContext === true,
  };
  // flair#744 slice 1 — opt-in per-memory trust block array. Forwarded ONLY
  // when requested so a plain bootstrap delegates a byte-identical body.
  if (args?.includeTrust === true) body.includeTrust = true;
  // flair#744 slice 2 — opt-in task-relevance abstention verdict. Forwarded
  // ONLY when requested so a plain bootstrap delegates a byte-identical body.
  if (args?.abstain === true) body.abstain = true;
  // flair#1199 — `includeEventDetail` opts ordinary event detail in;
  // `maxEvents` overrides the default cap.
  if (args?.includeEventDetail === true) body.includeEventDetail = true;
  if (args?.maxEvents !== undefined) body.maxEvents = args.maxEvents;
  // flair#831 — attach the running Flair version to the RESPONSE (not the
  // delegated request body) so the calling agent learns the server version
  // on its very first call.
  //
  // flair#1182 — `unwrap` is async: it must be AWAITED before the result is
  // spread, exactly as every sibling tool does (`await unwrap(...)` in
  // memory_store / memory_update / memory_get). Without the await, `result` is
  // the still-pending PROMISE, and `{ ...aPromise }` copies no own-enumerable
  // keys — so the entire computed payload (resolved agentId, scope, soul,
  // memories, predicted, the #1182.1 containers, the abstention verdict) was
  // silently discarded and the caller saw ONLY the injected `flairVersion`.
  const result = await unwrap(await h.post(body));
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return { ...result, flairVersion: resolveVersion() };
  }
  return result;
}

async function soulSet(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Soul");
  // flair#1181 — this write MUST go through a COLLECTION-bound instance
  // (`collectionResource(Cls, ctx).post(...)`), the same create path the sibling
  // write tools use (memoryStore / workspaceSet / orgEvent). The previous
  // `new Cls(undefined, ctx).put({ id, ... })` was a PUT on an UNLOADED instance:
  // an unloaded instance has no primary key, so Harper's instance put()/save()
  // threw `Invalid primary key type: undefined` (the same defect class the
  // memoryGet/update/delete/soulGet by-id READS were migrated off of — see those
  // wrappers, and resources/in-process.ts's header: "flair itself got [collection
  // binding] wrong in four MCP tool paths"). soul_set's only prior test drove a
  // MOCKED handler, so the real instance-put never ran and it shipped broken on
  // the connector path.
  //
  // A COLLECTION post (not a static `Cls.put(record, ctx)`) is the right form:
  // it routes through Soul.post(), which stamps createdAt (a schema-required,
  // non-null field). Static `Cls.put` reaches Soul.put(), which does NOT stamp
  // createdAt on a create, so it fails a "Property createdAt is required"
  // validation. Soul.post honors the explicit body `id`, so the record is still
  // keyed `id = agentId:key` and soul_get's `${agentId}:${key}` lookup finds it —
  // a random-id create would orphan the entry from get(). Soul.post enforces
  // write ownership via resolveAgentAuth (non-admin can only write agentId === self).
  const id = `${agent.agentId}:${args?.key}`;
  const h: any = await collectionResource(Cls, delegationContext(agent));
  return unwrap(await h.post({
    id,
    agentId: agent.agentId,
    key: args?.key,
    value: args?.value,
  }));
}

async function soulGet(agent: ResolvedAgent, args: any) {
  const Cls = await handler("Soul");
  // flair#1181 — STATIC by-id read (see memoryGet). Soul has no get() override
  // and no read-scope gate; its ids are `${agentId}:${key}`, built here from
  // the RESOLVED agent, so a caller can only ever address its OWN soul — the
  // static migration does not change that. The instance `h.get(<string>)`
  // returned `undefined` (getProperty on an unloaded record), which is why
  // soul_get came back empty on the connector path even though the entries
  // exist and load fine via the Ed25519 static route.
  return unwrap(await Cls.get(`${agent.agentId}:${args?.key}`, delegationContext(agent)));
}

async function workspaceSet(agent: ResolvedAgent, args: any) {
  const Cls = await handler("WorkspaceState");
  const h: any = await collectionResource(Cls, delegationContext(agent));
  // No agentId in the body — WorkspaceState.post attributes the record to the
  // authenticated identity (from the context), never the body. Same no-forge
  // contract as the flair-mcp stdio tool.
  const body: Record<string, unknown> = {
    id: `${agent.agentId}:${args?.ref}`,
    ref: args?.ref,
    provider: args?.provider ?? "mcp",
    timestamp: new Date().toISOString(),
  };
  if (args?.label) body.label = args.label;
  if (args?.task) body.taskId = args.task;
  if (args?.phase) body.phase = args.phase;
  if (args?.summary) body.summary = args.summary;
  return unwrap(await h.post(body));
}

async function orgEvent(agent: ResolvedAgent, args: any) {
  const Cls = await handler("OrgEvent");
  const h: any = await collectionResource(Cls, delegationContext(agent));
  // No authorId in the body — OrgEvent.post attributes to the authenticated
  // identity, never the body (no forging as another agent).
  const body: Record<string, unknown> = { kind: args?.kind, summary: args?.summary };
  if (args?.detail) body.detail = args.detail;
  if (args?.scope) body.scope = args.scope;
  if (Array.isArray(args?.targets) && args.targets.length > 0) body.targetIds = args.targets;
  return unwrap(await h.post(body));
}

async function attention(agent: ResolvedAgent, args: any) {
  const Cls = await handler("AttentionQuery");
  const h = new Cls(undefined, delegationContext(agent));
  return unwrap(await h.post({ entity: args?.entity, days: args?.days }));
}

/**
 * record_usage (flair#683) — report that memory(ies) were actually used
 * (cited/grounded an answer or decision), driving the usage-feedback signal
 * (Memory.usageCount → usageBoost → compositeScore). Distinct from search:
 * calling memory_search does NOT count as usage — this tool is the explicit,
 * verified-use report resources/RecordUsage.ts's module doc describes.
 * Identity is the RESOLVED agent (delegationContext), never forgeable via
 * args — same no-forge contract as every other write tool here.
 */
async function recordUsage(agent: ResolvedAgent, args: any) {
  const Cls = await handler("RecordUsage");
  const h = new Cls(undefined, delegationContext(agent));
  // flair#1410: MERGE, do not prefer. The previous ternary dropped
  // `memoryId` whenever `memoryIds` was an array (including `[]`).
  const merged = unionUsageMemoryIds(args?.memoryId, args?.memoryIds);
  const memoryIds = merged.length > 0 ? merged : undefined;
  return unwrap(await h.post({ memoryIds, attribution: args?.attribution }));
}

type ToolImpl = (agent: ResolvedAgent, args: any) => Promise<any>;

async function teamDirectory(agent: ResolvedAgent, args: any) {
  // Lazy import so this module keeps no top-level Harper link (the same reason
  // the handler classes above load on first use).
  const { resolveTeamDirectory } = await import("./team-directory.js");
  const result = await resolveTeamDirectory(delegationContext(agent), {
    id: args?.id,
    name: args?.name,
    cursor: args?.cursor,
    limit: args?.limit,
  });
  return unwrap(result);
}

// ── flair#1213 — the connector CONSUMER CONTRACT, co-located with each tool ──
//
// Each ToolEntry below carries a declarative `contract`: the SHAPE and
// SEMANTICS a /mcp connector is entitled to rely on from that tool. It lives
// RIGHT NEXT TO the tool's def+impl (Kern #2) so a response-shape change to the
// wrapper prompts a contract update in the same diff — the completeness check
// catches a MISSING contract, co-location is what keeps a present one from going
// STALE. The conformance suite
// (test/integration/mcp-connector-conformance-suite.test.ts) reads these,
// drives each tool's REAL `.impl` against a seeded store, and asserts every
// declared field/type/invariant. The historical connector bugs
// (#1181/#1188/#1182/#1199/#1200/#1206) each map to an invariant below, proven
// by the mutation-validation log in the PR: revert the fix ⇒ a conformance test
// goes red.

type FieldType = "string" | "number" | "boolean" | "object" | "array";

/** Semantic invariants — the class each historical connector bug lived in. */
export interface ToolInvariants {
  /**
   * A self-describing COUNT field must equal the TOTAL length of the
   * container(s) it describes: counted == delivered (flair#1199
   * memoriesIncluded/teammateFindingsIncluded; flair#1206 sections.events;
   * flair#1371 sections.soul). `count` may be a dotted path (e.g.
   * "sections.events"); `containers` are top-level arrays (`.length`) or
   * object maps (`Object.keys().length`) whose sizes SUM to the count.
   *
   * `containers` is a list, not a single name, because `memoriesIncluded`
   * legitimately spans TWO delivered own-memory containers: `memories`
   * (permanent/recent/relevant) AND `predicted` (subject-matched) — both are
   * own memories, both are counted (resources/MemoryBootstrap.ts increments
   * memoriesIncluded at the predicted push too). Asserting it against
   * `memories` alone would false-fail whenever predicted is non-empty; the
   * correct invariant is memoriesIncluded === memories.length + predicted.length.
   */
  countEqualsDelivered?: Array<{ count: string; containers: string[] }>;
  /**
   * Containers that must be PRESENT and correctly typed even when the caller
   * has none — an empty `[]`/`{}` with a hint, never a bare `{}`, a missing
   * key, or `undefined` (self-describing empty, flair#1182).
   */
  selfDescribingEmpty?: Array<{ path: string; type: "array" | "object" }>;
  /**
   * No two entries in `container` share the same tuple of `signatureFields`
   * (flair#1200 dedup). The signature is the SEMANTIC content key the tool
   * actually dedups on — for org-events `kind+summary+detail+targetIds`
   * (resources/MemoryBootstrap.ts's eventBySignature), the exact fields that
   * stay EQUAL across physical duplicate rows. It deliberately excludes `id`
   * and `createdAt`, which VARY between those rows (OrgEvent.post keys the id
   * off a millisecond timestamp), so keying on either would miss the dupe the
   * fixture seeds. See the conformance suite's fixture note.
   */
  dedupSignature?: { container: string; signatureFields: string[] };
  /**
   * `tokenEstimate` must equal the wrapper's OWN estimator applied to the
   * delivered payload: estimateTokens(JSON.stringify(result minus excludeKeys))
   * (flair#1199 double-serialization; Kern #1 / Sherlock #2). Same estimator,
   * not a byte length or a different tokenizer — so it catches the class
   * without being brittle to a future estimator change. `excludeKeys` are the
   * fields added AFTER the estimate was taken (tokenEstimate itself, and the
   * wrapper-injected flairVersion).
   */
  tokenEstimate?: { field: string; excludeKeys: string[] };
  /**
   * The reported serialized-payload estimate must not blow the requested budget:
   * `result[estimate] <= result[budget] * (1 + tolerance)` (flair#1199 — the
   * events blowout: a maxTokens=4000 request serialized at 6286 because the
   * org-events array was assembled but NEVER charged against the budget). Both
   * fields are read off the RESULT (bootstrap echoes `maxTokens`), so the
   * invariant is self-contained. `tolerance` absorbs the FIXED structural JSON
   * scaffolding (container keys/braces, counters, the sections map) and the
   * per-item gap between the prose-line cost the memory sections charge and the
   * larger structured object they deliver — the deliberate #1207 measurement/
   * budgeting decoupling (memories are charged at prose-line cost to preserve
   * recall; tokenEstimate honestly measures the structured payload). It is sized
   * so a healthy connector payload passes but uncounted CONTENT (the events
   * regression) does not — against the suite's controlled seed store, not as a
   * universal runtime bound for an arbitrarily memory-heavy store.
   */
  budgetCap?: { estimate: string; budget: string; tolerance: number };
  /**
   * flair#1290 (step 4) — the flair#1270 payload token LEDGER, enforced:
   *
   *   result[total] ≈ Σ result[terms]
   *
   * (for bootstrap: tokenEstimate ≈ scaffoldTokens + soulTokens + memoryTokens
   * + trustTokens + eventsTokens + skillsTokens + skillDiagnosticsTokens — the
   * identity documented at the counters' definition in
   * resources/MemoryBootstrap.ts's response tail). Every term
   * must be a NUMBER (the counter convention reports 0, never omits), and the
   * gap `total - Σ terms` is bounded on BOTH sides:
   *
   *   -roundingSlack <= gap <= perItemGap * shippedItems + fixedSlack
   *
   * UPPER bound — the ≈ gap on the connector path is the documented #1207
   * measurement/budgeting decoupling: soulTokens/memoryTokens count rendered
   * PROSE lines while the containers ship heavier STRUCTURED objects (id, two
   * ISO timestamps, field keys, JSON escaping). That overhead is per-shipped-
   * item and bounded, so the tolerance scales with the shipped item count
   * (`shippedItems` = Σ lengths of `perItemContainers`) instead of pretending
   * to be a constant. An uncounted content class (the #1270 field gap: trust
   * blocks charged at admission but absent from the counters) overshoots it.
   * LOWER bound — Σ-of-ceil per counted line can exceed ceil-of-Σ by at most
   * one token per line; anything past `roundingSlack` means a counter is
   * over-reporting (counting content that never shipped) — the same defect
   * mirrored.
   *
   * `proseMirrorArg` names the request arg (bootstrap: includeContext) that
   * legitimately adds the full prose mirror to the payload BESIDE the
   * structured containers; when the driven args set it truthy only the lower
   * bound is asserted (the upper gap widens by the mirror, by design — see
   * the prose-path test in test/integration/bootstrap-token-ledger-1270
   * .test.ts). When it is declared, conform() requires the request args —
   * an unevaluated bound must not look like a pass.
   *
   * ONE tolerance definition: these constants were sized empirically in
   * test/integration/bootstrap-token-ledger-1270.test.ts (measured 2026-08-20,
   * gap 1144–1199 over 24 shipped items ≈ 48–50 tokens/item → perItemGap 60
   * leaves ~10/item headroom), and that suite now reads them FROM THIS
   * declaration rather than re-declaring them. POWER constraint: the
   * tolerance must stay well below a trust-carrying fixture's trust spend
   * (≈3400 tokens there) so zeroing one term out of the response tail
   * overshoots it and goes red — if a payload change moves the gap, re-derive
   * both numbers from that suite's printed ledger line; don't widen the slack
   * until the mutation can't bite.
   */
  tokenDecomposition?: {
    /** The reconciling total (bootstrap: "tokenEstimate"). */
    total: string;
    /** The ledger counters that must sum to it (each a number on the result). */
    terms: string[];
    /** Containers whose SHIPPED item count scales the structured-overhead tolerance. */
    perItemContainers: string[];
    /** Bounded per-shipped-item structured-overhead allowance (tokens). */
    perItemGap: number;
    /** Fixed allowance for the scaffold-adjacent remainder (tokens). */
    fixedSlack: number;
    /** Per-line ceil-rounding allowance below zero (tokens). */
    roundingSlack: number;
    /** Request arg that legitimately widens the gap (prose mirror): when truthy, only the lower bound runs. */
    proseMirrorArg?: string;
  };
  /**
   * Count coherence (flair#1207): for each triple, `included + truncated <=
   * available`. 0.44.9 reported available:3 included:2 truncated:2 (2+2 > 3)
   * because a memory budget-skipped in one section was re-counted in the
   * task-relevant loop, and a predicted memory could be admitted twice. Included
   * and truncated must be DISJOINT subsets of the available pool. Applied to the
   * own-memory triple (memoriesIncluded/Truncated/Available) and the teammate
   * triple (teammateFindingsIncluded/Truncated/Matched).
   */
  countCoherence?: Array<{ included: string; truncated: string; available: string }>;
  /**
   * flair#1290 — the 0.44.11 "populated-or-hint" property (flair#1182's
   * empty-container generalization), previously asserted nowhere. Each entry
   * names a hint field and the EXACT condition under which the handler emits
   * it; the hint must be PRESENT (a non-empty string) exactly when that
   * condition holds and ABSENT otherwise — a hint beside a populated container
   * is as wrong as a missing hint beside an empty one.
   *
   * The emission conditions are NOT uniformly "container is empty" (see the
   * hint block in resources/MemoryBootstrap.ts, just before the response
   * tail), so the entry shape encodes the real contract:
   *   - eventsHint / teammateFindingsHint — present exactly when their
   *     container array ships empty (`container` alone).
   *   - predictedHint — present exactly when `predicted` ships empty AND the
   *     caller actually requested subjects (`requiresNonEmptyArrayArg:
   *     "subjects"`): an empty `predicted` with no subjects asked for needs
   *     no explanation, so no hint ships.
   *   - currentTaskHint — keyed to the REQUEST, not a container
   *     (`presentWhenStringArgBlank: "currentTask"`): present exactly when no
   *     usable currentTask was provided (absent, non-string, or blank after
   *     trim) — the hint teaches the caller the knob exists.
   * Entries that reference request args require the conformance suite to hand
   * conform() the args the tool was driven with; conform() fails LOUDLY when
   * they are missing rather than skipping the entry — an unrun check must not
   * look like a pass.
   */
  hintWhenEmpty?: Array<{
    /** Hint field name on the result object (e.g. "eventsHint"). */
    hint: string;
    /** Result-array path whose emptiness gates the hint. */
    container?: string;
    /** The hint additionally requires this request arg to be a non-empty array. */
    requiresNonEmptyArrayArg?: string;
    /** Request-keyed hint: present exactly when this string arg is absent/blank. */
    presentWhenStringArgBlank?: string;
  }>;
  /**
   * flair#1290 — the #1200 render filter as a SEMANTIC invariant: no event the
   * wrapper's OWN zero-row no-op classifier (isZeroRowNoOpEvent,
   * resources/memory-bootstrap-lib.ts) flags may appear in `container`.
   * Previously the suite pinned this to hardcoded fixture strings
   * ("graph-heal", "0 rows processed"), which tracked the fixture rather than
   * the classification. The suite asserts it two ways, because delivered
   * events are LEAN at the /mcp default (no `detail`, which the classifier
   * needs): (a) the classifier over each DELIVERED element — bites on the
   * includeEventDetail path; (b) the classifier over the suite's RAW seeded
   * rows — none of the ids IT classifies as no-ops may have shipped — which
   * bites on the lean path too. The call site keeps a positive control (the
   * fixture must contain rows the classifier actually flags), so the check
   * can never go vacuously green.
   */
  noOpEventsSuppressed?: { container: string };
  /**
   * At the /mcp default the prose `field` (context) must be a compact POINTER,
   * never a second copy of the structured bodies — the structured containers
   * are canonical; prose is opt-in via includeContext (flair#1199). The suite
   * asserts it carries none of the delivered event summaries / memory contents.
   */
  proseContextIsPointerAtDefault?: { field: string };
  /**
   * Per-element rules for a named array container: every element carries
   * `requiredFields` and leaks none of `forbiddenFields`. Lets the leaked-
   * internal-fields invariant (#1188) bite on bootstrap's `memories` and the
   * shape invariant on its `events`, not just the flat record tools.
   */
  containerRules?: Array<{ container: string; requiredFields?: string[]; forbiddenFields?: readonly string[] }>;
  /**
   * Documents that the suite's UNIVERSAL structural check applies here (it runs
   * on every tool regardless): no field value is a JSON-stringified object/
   * array, and nothing serialized to a pending Promise or `[object Object]`
   * (flair#1199/#1182 — the payload is fully resolved and structured).
   */
  fullyResolved?: boolean;
}

/**
 * The declarative consumer contract for one /mcp tool. `requiredFields`,
 * `fieldTypes` and `forbiddenFields` describe the RESULT OBJECT the tool
 * returns; `invariants` carry the cross-field semantics; `errorShape` pins the
 * one error case a connector must be able to parse (Kern #5).
 */
export interface ToolContract {
  /** One line: what a connector gets back from this tool. */
  summary: string;
  /** Fields that MUST be present (and not undefined) on the result object. */
  requiredFields?: string[];
  /** Expected JS type per field on the result object. */
  fieldTypes?: Record<string, FieldType>;
  /**
   * Fields that must NEVER appear on the result object. For the memory record
   * tools this is `INTERNAL_MEMORY_FIELDS` — BOTH `embedding` and
   * `embeddingModel` (flair#1188 + flair#1213 Sherlock #1), so the invariant
   * bites on either leak.
   */
  forbiddenFields?: readonly string[];
  invariants?: ToolInvariants;
  /**
   * One error case: the shape a connector must be able to parse when the tool
   * refuses. `trigger` is a human note on how the suite provokes it; the
   * response must carry every field in `fields` and leak none in `mustNotLeak`
   * (no stack traces / internal paths).
   */
  errorShape?: { trigger: string; fields: string[]; mustNotLeak?: readonly string[] };
}

/**
 * The tool registry: definition (for tools/list) + implementation (for
 * tools/call) + the connector CONTRACT (for the flair#1213 conformance suite),
 * keyed by tool name. The single source of truth for the advertised surface,
 * the dispatch table, AND the consumer contract — so none of the three can
 * drift (a tool listed but not callable, or shipped without a contract, is
 * impossible: `contract` is required by the type and by
 * `checkContractCompleteness` at runtime).
 */
interface ToolEntry {
  def: McpToolDef;
  impl: ToolImpl;
  contract: ToolContract;
}

/** The result of the flair#1213 completeness gate. */
export interface CompletenessResult {
  ok: boolean;
  /** How many tools the gate actually enumerated. `> 0` on any non-vacuous run. */
  examined: number;
  /** Tool names shipped with no contract. */
  missing: string[];
  reason?: string;
}

/**
 * flair#1213 completeness gate — FAIL-CLOSED (the flair#953 lesson, Sherlock
 * #3). Every tool shipped in `tools` must carry a `.contract`; a new /mcp tool
 * without one fails the build.
 *
 * The fail-closed part is the point: if the registry cannot be enumerated — it
 * is not a plain object (a broken import left it `undefined`), or it is empty —
 * this returns `ok:false` with `examined:0`, NEVER a vacuous "0 tools examined,
 * 0 missing, pass". A check that could not run must not render as passed. The
 * conformance suite asserts both `ok` AND `examined > 0` so the vacuous path
 * cannot masquerade as coverage; the fail-closed unit test exercises every
 * branch.
 */
export function checkContractCompleteness(
  tools: Record<string, ToolEntry> | Record<string, { contract?: unknown }> | undefined | null,
): CompletenessResult {
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) {
    return {
      ok: false,
      examined: 0,
      missing: [],
      reason: "TOOLS registry is not an enumerable object (unloadable import?) — refusing to pass vacuously",
    };
  }
  const names = Object.keys(tools);
  if (names.length === 0) {
    return {
      ok: false,
      examined: 0,
      missing: [],
      reason: "TOOLS registry is empty — refusing to pass vacuously (a new tool must carry a conformance contract)",
    };
  }
  const missing = names.filter((n) => {
    const entry = (tools as Record<string, { contract?: unknown }>)[n];
    return !entry || !entry.contract || typeof entry.contract !== "object";
  });
  return {
    ok: missing.length === 0,
    examined: names.length,
    missing,
    reason: missing.length
      ? `${missing.length} tool(s) shipped with no conformance contract: ${missing.join(", ")}. `
        + "Add a `contract` to each in resources/mcp-tools.ts (co-located with its def+impl)."
      : undefined,
  };
}

/**
 * Verb→tool-name overrides — the three naming quirks where the shipped tool
 * name isn't record-types.ts's default `${toolPrefix}_${verb}` shape (see
 * that module's `mcp` header doc, and RECORD_TYPES.<Table>.mcp itself,
 * record-types slice 3, flair#520). Keyed by table name + verb; consumed by
 * `mcpToolName()` below and by test/unit/mcp-surface-tripwire.test.ts to
 * compute the expected tool name for every declared registry verb.
 *
 * Placement here (not in record-types.ts) is deliberate — per Kern/
 * Sherlock's unanimous slice-3 verdict, the registry declares WHAT is
 * exposed (capability: toolPrefix + verbs); this map declares HOW that
 * capability's tool is actually named (presentation). Coupling names into
 * the registry would mix the policy layer with the presentation layer,
 * exactly what the registry's separation is meant to avoid.
 */
export const TOOL_NAME_OVERRIDES: Partial<
  Record<RecordTypeName, Partial<Record<"get" | "search" | "store" | "delete" | "update", string>>>
> = {
  Soul: { store: "soul_set" },
  WorkspaceState: { store: "flair_workspace_set" },
  OrgEvent: { store: "flair_orgevent" },
};

/**
 * Resolve the actual `TOOLS` key for a declared (table, verb) pair: the
 * `TOOL_NAME_OVERRIDES` entry if one exists, else the default
 * `${toolPrefix}_${verb}` shape. `toolPrefix` is passed in (rather than
 * looked up from RECORD_TYPES here) so this stays a pure naming function —
 * both this module and the tripwire test call it with the registry's own
 * `toolPrefix` value, keeping the naming rule in exactly one place.
 */
export function mcpToolName(table: RecordTypeName, toolPrefix: string, verb: string): string {
  const override = TOOL_NAME_OVERRIDES[table]?.[verb as "get" | "search" | "store" | "delete" | "update"];
  return override ?? `${toolPrefix}_${verb}`;
}


/**
 * Bind native descriptors to Harper impls + conformance contracts.
 * A descriptor without a binding (or a binding without a native descriptor)
 * throws at module load — the tool set is derived, not hand-copied.
 */
function bindNativeTools(
  bindings: Record<string, { impl: ToolImpl; contract: ToolContract }>,
): Record<string, ToolEntry> {
  const tools: Record<string, ToolEntry> = {};
  const missing: string[] = [];
  for (const d of NATIVE_TOOL_DESCRIPTORS) {
    const b = bindings[d.name];
    if (!b) {
      missing.push(d.name);
      continue;
    }
    tools[d.name] = { def: toMcpToolDef(d), impl: b.impl, contract: b.contract };
  }
  if (missing.length > 0) {
    throw new Error(`TOOLS missing Harper bindings for native descriptors: ${missing.join(", ")}`);
  }
  const extra = Object.keys(bindings).filter((n) => !Object.prototype.hasOwnProperty.call(tools, n)).sort();
  if (extra.length > 0) {
    throw new Error(`TOOLS bindings have no native descriptor: ${extra.join(", ")}`);
  }
  return tools;
}

export const TOOLS: Record<string, ToolEntry> = bindNativeTools({
  memory_search: {
        impl: memorySearch,
    contract: {
      summary: "{ results: MemoryRecord[] } — semantic hits subject to the caller's read scope; each hit carries content, never the raw embedding. A hit whose record has a bound host-source pointer carries `hostSource`: the pointer object for a reader allowed to see it, or the literal \"withheld\" for one who may read the record but not the pointer. hostSource is the writer's unverified claim about an external source, stored with the writer's authenticated agent id; Flair does not verify it.",
      requiredFields: ["results"],
      fieldTypes: { results: "array" },
      invariants: {
        selfDescribingEmpty: [{ path: "results", type: "array" }],
        containerRules: [{ container: "results", requiredFields: ["id", "content"], forbiddenFields: INTERNAL_MEMORY_FIELDS }],
        fullyResolved: true,
      },
    },
  },
  memory_store: {
        impl: memoryStore,
    contract: {
      summary: "Write echo { id, written:true, deduplicated } — the new id + confirmation. No internal embedding fields; round-trips via memory_get. After a server-side redaction the echo also carries `redactedValues` and the stored `content` (with `summary`/`trigger` when written) from the write's own response; if that response returned no stored `content`, the echo omits those fields and sets `contentWithheld:true`.",
      requiredFields: ["id", "written"],
      fieldTypes: { id: "string", written: "boolean", deduplicated: "boolean" },
      forbiddenFields: INTERNAL_MEMORY_FIELDS,
      invariants: { fullyResolved: true },
      errorShape: { trigger: "an unrecognized visibility value (e.g. \"prvate\")", fields: ["error", "status"], mustNotLeak: INTERNAL_MEMORY_FIELDS },
    },
  },
  skill_store: {
        impl: skillStore,
    contract: {
      summary: "Write result { id, written:true, visibility } for the skill-tagged memory. No internal embedding fields; round-trips via memory_get. After a server-side redaction the echo also carries `redactedValues` and the stored text from the write's own response: `content` (with `summary`/`trigger` when written, and `name`/`description`/`tags` for the skill when supplied); if that response returned no stored `content`, the echo omits those fields and sets `contentWithheld:true`.",
      requiredFields: ["id", "written"],
      fieldTypes: { id: "string", written: "boolean", deduplicated: "boolean" },
      forbiddenFields: INTERNAL_MEMORY_FIELDS,
      invariants: { fullyResolved: true },
      errorShape: { trigger: "a skill whose trigger/content fails SkillScan (high/critical risk)", fields: ["error", "status"], mustNotLeak: INTERNAL_MEMORY_FIELDS },
    },
  },
  skill_search: {
        impl: skillSearch,
    contract: {
      summary:
        "{ results: SkillCard[] } — the skill catalog (lightweight id/name/trigger/description/tags/agentId, " +
        "ranked by trigger match); the full procedure and the raw embedding are never on a card. Non-admin callers " +
        "can retrieve their own and other agents' non-private skills; administrators can also retrieve private skills.",
      requiredFields: ["results"],
      fieldTypes: { results: "array" },
      invariants: {
        selfDescribingEmpty: [{ path: "results", type: "array" }],
        // Each card carries id, and NEVER the full procedure (`content`) or the
        // raw embedding — the progressive-disclosure guarantee.
        containerRules: [{ container: "results", requiredFields: ["id"], forbiddenFields: [...INTERNAL_MEMORY_FIELDS, "content"] }],
        fullyResolved: true,
      },
    },
  },
  skill_get: {
        impl: skillGet,
    contract: {
      summary:
        "The full skill record { id, agentId, content, trigger, tags, durability, metadata, createdAt, ... } for a " +
        "skill readable under the caller's read-scope — embedding + embeddingModel always stripped. A non-admin " +
        "caller cannot read another agent's private skill; administrators retain access. A readable non-skill id " +
        "is reported as not found.",
      requiredFields: ["id", "agentId", "content", "createdAt"],
      fieldTypes: { id: "string", agentId: "string", content: "string" },
      forbiddenFields: INTERNAL_MEMORY_FIELDS,
      invariants: { fullyResolved: true },
      errorShape: { trigger: "get a non-skill or unreadable id (404)", fields: ["error", "status"] },
    },
  },
  memory_update: {
        impl: memoryUpdate,
    contract: {
      summary: "Write echo { id, written:true } for the in-place overwrite (or supersede). No internal embedding fields; the change round-trips via memory_get. After a server-side redaction the echo also carries `redactedValues` and the stored `content` (with `summary`/`trigger` when written) from the write's own response; if that response returned no stored `content`, the echo omits those fields and sets `contentWithheld:true`.",
      requiredFields: ["id", "written"],
      fieldTypes: { id: "string", written: "boolean" },
      forbiddenFields: INTERNAL_MEMORY_FIELDS,
      invariants: { fullyResolved: true },
      errorShape: { trigger: "updating a non-existent id", fields: ["error", "status"] },
    },
  },
  memory_basement: {
        impl: memoryBasement,
    contract: {
      summary: "Write result for the archive operation; read the persisted archive state through memory_get. No internal embedding fields; the flip round-trips via memory_get. After a server-side redaction the echo also carries `redactedValues` and the stored `content` (with `summary`/`trigger` when the row carries them) from the write's own response; if that response returned no stored `content`, the echo omits those fields and sets `contentWithheld:true`.",
      requiredFields: ["id", "written"],
      fieldTypes: { id: "string", written: "boolean" },
      forbiddenFields: INTERNAL_MEMORY_FIELDS,
      invariants: { fullyResolved: true },
      errorShape: { trigger: "basementing a non-existent, unreadable, or unauthorized id", fields: ["error", "status"] },
    },
  },
  memory_restore: {
        impl: memoryRestore,
    contract: {
      summary: "Write result for the restore operation; read the persisted archive state through memory_get. No internal embedding fields; the flip round-trips via memory_get. After a server-side redaction the echo also carries `redactedValues` and the stored `content` (with `summary`/`trigger` when the row carries them) from the write's own response; if that response returned no stored `content`, the echo omits those fields and sets `contentWithheld:true`.",
      requiredFields: ["id", "written"],
      fieldTypes: { id: "string", written: "boolean" },
      forbiddenFields: INTERNAL_MEMORY_FIELDS,
      invariants: { fullyResolved: true },
      errorShape: { trigger: "restoring a non-existent, unreadable, or unauthorized id", fields: ["error", "status"] },
    },
  },
  memory_get: {
        impl: memoryGet,
    contract: {
      summary: "The full memory record { id, agentId, content, durability, createdAt, ... } for the requested ID, subject to the caller's read scope; embedding and embeddingModel are stripped by default.",
      requiredFields: ["id", "agentId", "content", "createdAt"],
      fieldTypes: { id: "string", agentId: "string", content: "string" },
      forbiddenFields: INTERNAL_MEMORY_FIELDS,
      invariants: { fullyResolved: true },
      errorShape: { trigger: "get a non-existent or unreadable id (makeByIdReadGate 404)", fields: ["error", "status"] },
    },
  },
  memory_delete: {
        impl: memoryDelete,
    contract: {
      summary: "Deletes a memory by ID when authorized, at any durability tier (success echo is thin). Cross-owner deletion returns { error, status:403 } for a non-admin; a deleted row round-trips as gone via memory_get.",
      invariants: { fullyResolved: true },
      errorShape: { trigger: "a non-admin deletes another agent's memory", fields: ["error", "status"] },
    },
  },
  bootstrap: {
        impl: bootstrap,
    contract: {
      summary:
        "Session context: { agentId, soul, memories, predicted, teammateFindings, events, sections, tokenEstimate, memoriesIncluded, ..., context, flairVersion }. "
        + "Structured containers are canonical and always present; prose `context` is a pointer at the /mcp default (includeContext opt-in).",
      requiredFields: [
        "agentId", "soul", "memories", "predicted", "teammateFindings", "events",
        "sections", "tokenEstimate", "maxTokens", "memoriesIncluded", "memoriesAvailable",
        "memoriesTruncated", "teammateFindingsIncluded", "teammateFindingsTruncated",
        "teammateFindingsMatched", "context", "flairVersion",
        "eventWatermark", "eventsHasMore", "eventsRemaining",
        // flair#2141 S1b — the skills manifest, always present.
        "skills", "skillDiagnostics", "skillsTruncated", "skillDiagnosticsTruncated",
        // flair#1270 — the payload token LEDGER: every token-charged content
        // class has a counter, so tokenEstimate ≈ scaffoldTokens + soulTokens +
        // memoryTokens + trustTokens + eventsTokens + skillsTokens +
        // skillDiagnosticsTokens decomposes from the payload alone (see the
        // identity block in MemoryBootstrap's response tail).
        "soulTokens", "memoryTokens", "trustTokens", "eventsTokens", "scaffoldTokens",
        "skillsTokens", "skillDiagnosticsTokens",
        "directoryHint",
      ],
      fieldTypes: {
        agentId: "string", soul: "object", memories: "array", predicted: "array",
        teammateFindings: "array", events: "array", sections: "object",
        tokenEstimate: "number", maxTokens: "number", memoriesIncluded: "number",
        memoriesAvailable: "number", memoriesTruncated: "number",
        teammateFindingsIncluded: "number", teammateFindingsTruncated: "number",
        teammateFindingsMatched: "number", context: "string", flairVersion: "string",
        soulTokens: "number", memoryTokens: "number", trustTokens: "number",
        eventsTokens: "number", scaffoldTokens: "number",
        eventWatermark: "string", eventsHasMore: "boolean", eventsRemaining: "number",
        skills: "array", skillDiagnostics: "array", skillsTruncated: "number",
        skillDiagnosticsTruncated: "number", skillsTokens: "number", skillDiagnosticsTokens: "number",
        directoryHint: "string",
      },
      invariants: {
        // count == delivered — the historical count/charge/deliver drift.
        countEqualsDelivered: [
          // memoriesIncluded spans BOTH own-memory containers (see the type doc).
          { count: "memoriesIncluded", containers: ["memories", "predicted"] },     // #1199
          { count: "teammateFindingsIncluded", containers: ["teammateFindings"] },  // #1199
          { count: "sections.events", containers: ["events"] },                     // #1206
          { count: "sections.soul", containers: ["soul"] },                         // #1371
          { count: "sections.skills", containers: ["skills"] },                     // #2141
        ],
        // present + typed even when empty — never a bare {} / missing key (#1182).
        selfDescribingEmpty: [
          { path: "soul", type: "object" }, { path: "memories", type: "array" },
          { path: "predicted", type: "array" }, { path: "teammateFindings", type: "array" },
          { path: "events", type: "array" }, { path: "sections", type: "object" },
          { path: "skills", type: "array" }, { path: "skillDiagnostics", type: "array" }, // #2141
        ],
        // #1200 — content dedup; instruction events use refId in the checker.
        dedupSignature: { container: "events", signatureFields: ["kind", "summary", "detail", "targetIds"] },
        // #1199 — tokenEstimate via the wrapper's own estimator over the delivered
        // payload (minus the two fields added after it was measured).
        tokenEstimate: { field: "tokenEstimate", excludeKeys: ["tokenEstimate", "flairVersion"] },
        // #1199 — the reported estimate must respect the requested budget: the
        // events blowout (uncounted org events) drove maxTokens=4000 → 6286. The
        // tolerance covers the fixed JSON scaffolding + the #1207 prose-vs-
        // structured charge gap; uncounted content does not fit under it.
        budgetCap: { estimate: "tokenEstimate", budget: "maxTokens", tolerance: 0.25 },
        // flair#1290 step 4 — the #1270 token-ledger identity, enforced:
        // tokenEstimate ≈ scaffold + soul + memory + trust + events + skills
        // + skillDiagnostics, two-sided
        // (constants sized in bootstrap-token-ledger-1270.test.ts, which reads
        // them from HERE — one identity, one tolerance definition). The upper
        // bound is waived when the request opted into the prose mirror
        // (includeContext), which legitimately widens the gap by design.
        tokenDecomposition: {
          total: "tokenEstimate",
          terms: [
            "scaffoldTokens", "soulTokens", "memoryTokens", "trustTokens", "eventsTokens",
            "skillsTokens", "skillDiagnosticsTokens", // #2141
          ],
          perItemContainers: ["memories", "predicted", "teammateFindings"],
          perItemGap: 60,
          fixedSlack: 150,
          roundingSlack: 48,
          proseMirrorArg: "includeContext",
        },
        // #1207 — count arithmetic: included + truncated <= available. The
        // own-memory triple CAN fail: memoriesAvailable comes from an
        // independent count query, so a double-counted memory breaks it.
        countCoherence: [
          { included: "memoriesIncluded", truncated: "memoriesTruncated", available: "memoriesAvailable" },
          // flair#1290 — the teammate triple ({ teammateFindingsIncluded,
          // teammateFindingsTruncated, teammateFindingsMatched }) is
          // deliberately NOT here. teammateFindingsMatched is DEFINED as
          // included + truncated (informational-derived — see the note at its
          // definition in resources/MemoryBootstrap.ts), so the entry asserted
          // X <= X: permanently green by construction. An invariant that
          // cannot fail is decorative, and a decorative entry in this array
          // misrepresents the coverage the suite provides. K&S ruling on
          // #1290: drop it rather than adding an independently-measured pool
          // tally (a new counter that would itself need an invariant); the
          // trust path's real protections are budgetCap plus the own-memory
          // triple above, now exercised under includeTrust:true.
        ],
        // flair#1290 — populated-or-hint (#1182's 0.44.11 rule, previously
        // asserted nowhere): every structured container that ships empty
        // carries its "why" hint, and no hint ships beside a populated
        // container. Conditions per the hintWhenEmpty type doc — predictedHint
        // additionally requires subjects to have been requested;
        // currentTaskHint keys off the request, not a container.
        hintWhenEmpty: [
          { hint: "eventsHint", container: "events" },
          { hint: "teammateFindingsHint", container: "teammateFindings" },
          { hint: "predictedHint", container: "predicted", requiresNonEmptyArrayArg: "subjects" },
          { hint: "currentTaskHint", presentWhenStringArgBlank: "currentTask" },
        ],
        // flair#1290 — nothing the wrapper's own classifier calls a zero-row
        // no-op ships as an event (#1200 render filter as a semantic class,
        // not hardcoded fixture strings).
        noOpEventsSuppressed: { container: "events" },
        // #1199 — prose is a pointer at the default, not a second copy.
        proseContextIsPointerAtDefault: { field: "context" },
        // shape of the structured containers a connector reads; #1188 leak bites on memories.
        containerRules: [
          { container: "events", requiredFields: ["id", "kind", "summary", "createdAt"] },
          { container: "memories", requiredFields: ["id", "content"], forbiddenFields: INTERNAL_MEMORY_FIELDS },
          // #2141 — a manifest entry names a skill; the procedure is fetched with skill_get.
          {
            container: "skills",
            requiredFields: ["name", "skillId", "scope", "priority", "source"],
            forbiddenFields: ["content", "trigger", "metadata"],
          },
        ],
        fullyResolved: true, // #1182 — never a spread pending Promise collapsing to {flairVersion}.
      },
    },
  },
  soul_set: {
        impl: soulSet,
    contract: {
      summary: "Refuses runtime Soul writes, including admin-agent delegation, with { error, status:403 }. Operators use the authenticated REST or CLI path.",
      invariants: { fullyResolved: true },
      errorShape: { trigger: "a runtime attempts to write Soul", fields: ["error", "status"] },
    },
  },
  soul_get: {
        impl: soulGet,
    contract: {
      summary: "The soul entry { id, agentId, key, value, createdAt } for the caller's own `${agentId}:${key}`.",
      requiredFields: ["id", "agentId", "key", "value", "createdAt"],
      fieldTypes: { id: "string", agentId: "string", key: "string", value: "string" },
      invariants: { fullyResolved: true },
    },
  },
  flair_workspace_set: {
        impl: workspaceSet,
    contract: {
      summary: "Writes the caller's workspace state keyed `${agentId}:${ref}`, attributed to the caller (never the body). The echo is thin; persistence is verified in storage.",
      invariants: { fullyResolved: true },
    },
  },
  flair_orgevent: {
        impl: orgEvent,
    contract: {
      summary: "Publishes an org event attributed to the caller (authorId from identity, never the body). The echo is thin; persistence is verified in storage.",
      invariants: { fullyResolved: true },
    },
  },
  attention: {
        impl: attention,
    contract: {
      summary: "Grouped-by-source view { entity, windowDays, since, groups:{memory,relationship,workspaceState,presence,orgEvent}, counts } for entity E over N days.",
      requiredFields: ["entity", "windowDays", "groups", "counts"],
      fieldTypes: { entity: "string", windowDays: "number", groups: "object", counts: "object" },
      invariants: {
        selfDescribingEmpty: [{ path: "groups", type: "object" }, { path: "counts", type: "object" }],
        fullyResolved: true,
      },
    },
  },
  team_directory: {
        impl: teamDirectory,
    contract: {
      summary: "{ entries: TeamDirectoryEntry[], nextCursor, hasMore, limit, generatedAt } — active agent-kind principals with a published tps-mail contact.",
      requiredFields: ["entries", "nextCursor", "hasMore", "limit", "generatedAt"],
      fieldTypes: { entries: "array", hasMore: "boolean", limit: "number", generatedAt: "string" },
      invariants: {
        selfDescribingEmpty: [{ path: "entries", type: "array" }],
        containerRules: [{ container: "entries", requiredFields: ["agentId", "name", "platform", "email", "publishedAt", "homeInstanceId"] }],
        fullyResolved: true,
      },
      errorShape: { trigger: "a caller that is not a verified active agent", fields: ["error", "status"] },
    },
  },
  record_usage: {
        impl: recordUsage,
    contract: {
      summary: "Invariant acknowledgement { recorded:true } — byte-identical regardless of how many ids counted (no id enumeration, Sherlock).",
      requiredFields: ["recorded"],
      fieldTypes: { recorded: "boolean" },
      invariants: { fullyResolved: true },
    },
  },
});

/**
 * `tools/list` gates: a tool named here is advertised only to a caller this
 * predicate admits. `soul_set`'s predicate is the soul write policy's
 * source-authorization step (resources/soul-write-policy.ts), evaluated on the
 * same delegation context `soulSet` builds; `Soul.post` applies its content
 * guards after that step. The policy module links harper's `databases` at module
 * top, so it is imported lazily — same reason as the handlers above.
 */
const LIST_GATES: Record<string, (agent: ResolvedAgent) => Promise<boolean>> = {
  soul_set: async (agent) => {
    const { soulWriteAllowed } = await import("./soul-write-policy.js");
    return soulWriteAllowed(delegationContext(agent));
  },
};

for (const name of Object.keys(LIST_GATES)) {
  if (!Object.prototype.hasOwnProperty.call(TOOLS, name)) {
    throw new Error(`tools/list gate names a tool that is not in TOOLS: ${name}`);
  }
}

// flair#3076: each tool requires the scope MCP_TOOL_SCOPES lists for it, so the
// table and TOOLS must name the same tools.
{
  const unscoped = Object.keys(TOOLS).filter((name) => !Object.prototype.hasOwnProperty.call(MCP_TOOL_SCOPES, name));
  const unserved = Object.keys(MCP_TOOL_SCOPES).filter((name) => !Object.prototype.hasOwnProperty.call(TOOLS, name));
  if (unscoped.length > 0 || unserved.length > 0) {
    throw new Error(
      `MCP_TOOL_SCOPES does not match TOOLS: no scope for [${unscoped.join(", ")}]; not in TOOLS [${unserved.join(", ")}]`,
    );
  }
}

/**
 * The tool defs `tools/list` returns for `agent`: every `TOOLS` entry whose gate
 * (if any) admits this caller. `agent` is null for a caller whose token subject
 * resolved to no principal; that caller gets no gated tool.
 */
export async function listToolDefs(agent: ResolvedAgent | null): Promise<McpToolDef[]> {
  const defs: McpToolDef[] = [];
  for (const [name, entry] of Object.entries(TOOLS)) {
    const gate = LIST_GATES[name];
    if (gate && !(agent && (await gate(agent)))) continue;
    defs.push(entry.def);
  }
  return defs;
}
