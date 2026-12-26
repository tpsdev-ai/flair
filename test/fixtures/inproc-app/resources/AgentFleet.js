/**
 * ─── Reference implementation: N agents, in-process, no CLI and no shell ──────
 *
 * This is a component of a SEPARATE Harper application that loads Flair as a
 * sub-component (see ../config.yaml). Everything below runs inside the Harper
 * process; nothing shells out, nothing goes over HTTP to Flair, and nothing
 * touches the filesystem. It is the shape a Fabric deployment has, where there
 * is no shell on the node at all.
 *
 * Copy the three helpers at the top — `flair()`, `registerAgent()`,
 * `remember()`/`recall()` — into your own component and you have the whole
 * integration. `test/integration-heavy/in-process-agents.test.ts` drives this file
 * and asserts the properties that make it safe: registration lands a complete
 * Principal record, every call is attributed to ONE agent, an agent cannot
 * write as another, and an agent cannot read another's private memories.
 *
 * Kept as plain JS (no build step) so it loads through the `jsResource` glob
 * exactly as a hand-written application component would.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Resource, server, transaction } from "harper";
// The in-process call seam. Deep-imported from the installed package the same
// way an application would — Flair ships `dist/`, and this module has no
// dependencies of its own.
import { agentContext, adminContext, internalContext, collectionResource } from "@tpsdev-ai/flair/server";
// The public facade (package root). flair#3068: these ops drive it the way
// an embedding application would, so the test can assert what each method
// RETURNS against a real Harper resource rather than against a fake.
import { Flair, agentIsAdmin, isPrincipalDeactivated } from "@tpsdev-ai/flair";

/**
 * Resolve a Flair RESOURCE by its REST path.
 *
 * NOT `databases.flair.Memory` — that is the raw table, and enforces none of
 * Flair's auth, read-scoping, attribution or embedding. Flair exports a
 * SUBCLASS of each table as the resource, and Harper registers exported classes
 * in the routing map only, never back into `databases`.
 *
 * Resolved lazily, per call. Measured on Harper 5.1.22: Flair's entries are in
 * fact already present when THIS module's top level runs (the sub-component
 * loads first; the only entry missing at that moment is this component's own).
 * Lazy resolution is kept anyway — it costs one Map lookup and does not depend
 * on component load order staying that way.
 *
 * Registry keys carry NO leading slash: get("Memory"), never get("/Memory").
 * The same holds for getMatch — getMatch("Memory") hits, getMatch("/Memory")
 * misses.
 */
const flair = (path) => {
  const entry = server.resources.get(path);
  if (!entry) throw new Error(`Flair resource '${path}' is not registered (loaded: ${[...server.resources.keys()].sort().join(", ")})`);
  return entry.Resource;
};

/**
 * Register an agent. No CLI, no keystore, no shell.
 *
 * Goes through Flair's `Agent` resource (not the raw table) so the record gets
 * the full Principal shape — kind/status/displayName/admin/defaultTrustTier and
 * the federation originator stamp — from one source instead of a hand-copied
 * literal that drifts.
 *
 * `publicKey` is required by the schema. An agent that only ever acts
 * in-process never authenticates, so a placeholder is honest there; supply a
 * real Ed25519 public key (raw 32 bytes, base64 or hex) when the same agent
 * must ALSO authenticate over HTTP. Generating that key needs nothing but
 * `node:crypto` — see the test.
 */
async function registerAgent({ id, publicKey = "pending", displayName, runtime = "headless" }) {
  // No context ⇒ Flair's trusted `internal` verdict. Correct for provisioning,
  // which is infrastructure work your app has already authorised; never use a
  // context-less call to read or write on an agent's behalf (see below).
  const h = await collectionResource(flair("Agent"), internalContext());
  return h.post({ id, name: id, displayName: displayName ?? id, publicKey, runtime });
}

/**
 * Test-only: pick the identity constructor. An application writes
 * `agentContext(id)` and nothing else — `adminContext()` is a separate, more
 * alarming name precisely so a flag from elsewhere can never turn an agent call
 * into an admin one. This fixture branches only so the test can prove that
 * admin, like identity, is ASSERTED rather than checked.
 */
const actingAs = (agentId, asAdmin) => (asAdmin === true ? adminContext(agentId) : agentContext(agentId));

/**
 * Write a memory AS a specific agent.
 *
 * ─── WHERE `agentId` COMES FROM IS THE SECURITY BOUNDARY ─────────────────────
 * In-process identity is ASSERTED, not verified: Flair reads `tpsAgent` off the
 * context and acts as that agent. No signature, no lookup, no registration
 * required. So `agentId` must be resolved from YOUR OWN server-side state — the
 * session your app authenticated, the job record it dequeued — and NEVER from
 * request data. An agent id that reaches this function from a body field or a
 * header your app did not itself verify is privilege escalation with no error
 * and no trace.
 *
 * In THIS fixture it comes straight off the request body, because the test's
 * whole job is to drive specific identities and prove what each one can and
 * cannot do. That is the one context in which it is correct. Do not copy that
 * part.
 *
 * `agentContext()` refuses a missing or empty id rather than defaulting, so
 * "I forgot the id" fails loudly instead of resolving to Flair's unfiltered
 * `internal` verdict. An application never has to remember that rule — but it
 * should still resolve `agentId` before it gets here, not hope for the throw.
 */
async function remember(agentId, { content, durability = "standard", visibility, ownerAgentId, asAdmin, supersedes }) {
  const h = await collectionResource(flair("Memory"), actingAs(agentId, asAdmin));
  // `ownerAgentId` exists only so the test can attempt a forgery — acting as
  // one agent while claiming another owns the record. Flair 403s that; an
  // application would simply pass `agentId` and never expose the distinction.
  const body = { agentId: ownerAgentId ?? agentId, content, durability };
  if (visibility) body.visibility = visibility;
  // Optional: the id of the record this one replaces (a supersede).
  if (supersedes) body.supersedes = supersedes;
  return h.post(body);
}

/** Thrown by {@link supersedeInCallerTransaction} to abort its own transaction. */
class CallerAbort extends Error {}

/**
 * A supersede written inside a transaction THIS caller owns (Harper's
 * `transaction()`), the shape of an in-process caller that composes a Memory
 * write with writes of its own: the Memory write joins the caller's
 * transaction, and the caller's commit or abort decides it. With `abort`, the
 * caller throws after the write returns, so its transaction aborts.
 */
async function supersedeInCallerTransaction(agentId, { id, content, durability = "standard", supersedes, abort, tags, metadata, trigger }) {
  const ctx = agentContext(agentId);
  let written = null;
  try {
    await transaction(ctx, async () => {
      const h = await collectionResource(flair("Memory"), ctx);
      written = await h.post({ id, agentId, content, durability, supersedes, tags, metadata, trigger });
      if (abort && !(written instanceof Response)) throw new CallerAbort("the caller aborts its transaction after the write");
    });
  } catch (err) {
    if (!(err instanceof CallerAbort)) throw err;
    return { aborted: true, written: true };
  }
  if (written instanceof Response) return written;
  return { aborted: false, written: written != null };
}

async function supersedeWithCloseStorageRefusal(agentId, { id, content, supersedes, method, joined }) {
  const ctx = agentContext(agentId);
  const table = databases.flair.Memory;
  const originalPut = table.put;
  let refusedCloses = 0;
  table.put = function (row, shared) {
    if (row.id === supersedes && row.validTo != null) {
      refusedCloses++;
      return Promise.resolve(new Response("fixture storage refusal", { status: 503 }));
    }
    return originalPut.call(this, row, shared);
  };
  let written;
  const write = async () => {
    const body = { id, agentId, content, durability: "persistent", supersedes };
    if (method === "POST") {
      const h = await collectionResource(flair("Memory"), ctx);
      written = await h.post(body);
    } else {
      written = await flair("Memory").put(body, ctx);
    }
  };
  try {
    if (joined) await transaction(ctx, write);
    else await write();
    return { refusedCloses, reply: await run(() => written) };
  } finally {
    table.put = originalPut;
  }
}

/**
 * Everything `agentId` is allowed to see: its own records, plus every other
 * agent's non-private ones. Same boundary as `remember` — see its doc for where
 * `agentId` may and may not come from.
 */
async function recall(agentId, { asAdmin } = {}) {
  const rows = await flair("Memory").search({ conditions: [] }, actingAs(agentId, asAdmin));
  return collect(rows);
}

/**
 * Semantic recall, scoped to `agentId`. Same boundary as `remember`. This is the
 * path a real agent loop actually reads through, so it is the one that matters:
 * a vector index is global, and the scope has to be applied to the results.
 */
async function semanticRecall(agentId, q, limit = 20) {
  const h = await collectionResource(flair("SemanticSearch"), agentContext(agentId));
  const r = await h.post({ q, limit });
  if (r instanceof Response) return { status: r.status };
  const list = r?.results ?? r?.memories ?? r;
  return Array.isArray(list) ? list.map(summarise) : list;
}

/** A SemanticSearch read with `internalContext()`. */
async function semanticRecallUnscoped(q, limit = 20) {
  const h = await collectionResource(flair("SemanticSearch"), internalContext());
  const r = await h.post({ q, limit });
  if (r instanceof Response) return { status: r.status };
  const list = r?.results ?? r?.memories ?? r;
  return Array.isArray(list) ? list.map(summarise) : list;
}

/**
 * flair#3068 — the facade's own methods, driven through a real Harper resource.
 *
 * `facadeRecall` returns whatever `recall()` resolved to, unchanged: the test
 * asserts its shape, so the fixture must not normalise it away.
 */
async function facadeRecall(agentId, q, limit) {
  const agent = new Flair(server).as(agentId);
  return agent.recall(q, { limit });
}

/**
 * `memory.get()` classified, so a missing row, a `Response`, an `{error,status}`
 * object and a stored row are distinguishable to the test (JSON drops
 * `undefined`, so the raw value cannot be asserted on).
 */
async function facadeGet(agentId, id, asAdmin) {
  const flair = new Flair(server);
  const agent = asAdmin === true ? flair.admin : flair.as(agentId);
  const row = await agent.memory.get(id);
  if (row === null) return { kind: "null" };
  if (row === undefined) return { kind: "undefined" };
  if (row instanceof Response) return { kind: "response", status: row.status };
  if (row && typeof row === "object" && "error" in row) {
    return { kind: "error-object", error: String(row.error), status: row.status ?? null };
  }
  return { kind: "row", id: row?.id, agentId: row?.agentId, content: row?.content };
}

/**
 * `memory.search()` normalised to a plain array for counting. Works whether it
 * resolves to an array (the documented shape) or to the resource's async
 * iterable (the shape before flair#3068), so a RED run reports the ignored
 * limit rather than an iteration failure.
 */
async function facadeSearch(agentId, opts) {
  const agent = new Flair(server).as(agentId);
  const rows = await agent.memory.search(opts);
  const out = [];
  if (Array.isArray(rows)) {
    out.push(...rows);
  } else if (rows && typeof rows[Symbol.asyncIterator] === "function") {
    for await (const row of rows) out.push(row);
  } else {
    return { kind: typeof rows, count: 0, ids: [] };
  }
  return { kind: Array.isArray(rows) ? "array" : "iterable", count: out.length, ids: out.map((r) => r?.id) };
}

/** flair#3236 — `admin.principal()` returns Flair's verdict, not the stored row. */
async function facadePrincipal(agentId) {
  return new Flair(server).admin.principal(agentId);
}

/**
 * flair#3236 — compare the package-root copy (`agentIsAdmin` and
 * `isPrincipalDeactivated`, exported above) against the built modules loaded
 * through the package URL (`./agent-auth.js` and
 * `../src/lib/principal-status.js`), row by row rather than by function object.
 */
async function packagePredicateIdentity() {
  const pkgUrl = import.meta.resolve("@tpsdev-ai/flair");
  const authPath = await import(new URL("./agent-auth.js", pkgUrl).href);
  const statusPath = await import(new URL("../src/lib/principal-status.js", pkgUrl).href);

  const configuredId = "package-parity-configured-admin";
  const saved = process.env.FLAIR_ADMIN_AGENTS;
  process.env.FLAIR_ADMIN_AGENTS = configuredId;
  let admin;
  try {
    const rows = [
      { label: "role admin", id: "package-parity-1", row: { role: "admin" }, expected: true },
      { label: "admin mirror without role", id: "package-parity-2", row: { role: "researcher", admin: true }, expected: false },
      { label: "configured id, plain row", id: configuredId, row: { role: "researcher" }, expected: true },
      { label: "plain row not named", id: "package-parity-3", row: { role: "researcher" }, expected: false },
    ];
    admin = rows.map(({ label, id, row, expected }) => ({
      label,
      expected,
      bare: agentIsAdmin(id, row),
      loaded: authPath.agentIsAdmin(id, row),
    }));
  } finally {
    if (saved === undefined) delete process.env.FLAIR_ADMIN_AGENTS;
    else process.env.FLAIR_ADMIN_AGENTS = saved;
  }

  const deactivated = [
    { label: "active", row: { status: "active" }, expected: false },
    { label: "deactivated", row: { status: "deactivated" }, expected: true },
    { label: "suspended", row: { status: "suspended" }, expected: true },
    { label: "null status", row: { status: null }, expected: true },
    { label: "absent status", row: {}, expected: false },
  ].map(({ label, row, expected }) => ({
    label,
    expected,
    bare: isPrincipalDeactivated(row),
    loaded: statusPath.isPrincipalDeactivated(row),
  }));

  return { admin, deactivated };
}

/**
 * flair#3236 — `principal()` rejects, with no verdict, when the `Agent` class
 * it resolves through `server.resources` answers 503. The class is a
 * substituted one answering 503; this does not fault the real Agent resource.
 */
async function facadePrincipalWithFailedAgentRead(agentId) {
  const real = server.resources;
  const failingAgent = {
    Resource: class AgentReadFails {
      static async get() {
        return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
      }
    },
  };
  const failingServer = {
    resources: {
      get: (name) => (name === "Agent" ? failingAgent : real.get(name)),
      getMatch: (name) => (name === "Agent" ? failingAgent : real.getMatch?.(name)),
      keys: () => real.keys(),
    },
  };
  try {
    const value = await new Flair(failingServer).admin.principal(agentId);
    return { rejected: false, value };
  } catch (e) {
    return { rejected: true, message: String(e?.message ?? e) };
  }
}

/** A single record by id, scoped to `agentId` — another agent's private record reads as absent. */
async function recallById(agentId, id) {
  const record = await flair("Memory").get(id, agentContext(agentId));
  return record && typeof record === "object" && !(record instanceof Response) ? summarise(record) : null;
}

// ─── flair#1181 — the by-id read access-pattern bug, reproduced on real Harper ─
//
// `recallById` above is the CORRECT static form — `Cls.get(id, context)` — the
// one resources/mcp-tools.ts's fixed by-id reads use, the same transactional
// path the Ed25519 REST route takes. The three ops below drive the exact
// divergence #1181 was about, against a real Memory resource + makeByIdReadGate:

/**
 * The PRE-FIX mcp-tools pattern: an INSTANCE by-id read,
 * `new Cls(undefined, ctx).get(id)`. Harper routes `.get(<string>)` on an
 * unloaded instance (loadAsInstance at its default) to `getProperty()` — a
 * field accessor — so the row never loads and makeByIdReadGate 404s the
 * caller's OWN record. This op exists ONLY to reproduce the bug; do not copy it.
 */
async function recallByIdInstance(agentId, id) {
  const Cls = flair("Memory");
  const record = await new Cls(undefined, agentContext(agentId)).get(id);
  return record && typeof record === "object" && !(record instanceof Response) ? summarise(record) : null;
}

/**
 * The FIXED static by-id read WITH includeTrust folded into the RequestTarget
 * as a plain property (mcp-tools memory_get; static `Cls.get` has no opts slot).
 * Proves the trust block still attaches end-to-end through the real Memory.get()
 * → wantsTrust() path after the migration.
 */
async function recallByIdTrust(agentId, id) {
  const record = await flair("Memory").get({ id, includeTrust: true }, agentContext(agentId));
  if (!record || record instanceof Response) return null;
  return { ...summarise(record), hasTrust: record.trust !== undefined, trust: record.trust ?? null };
}

/**
 * The FIXED memory_delete path: static `Cls.delete(id, context)`. Memory.delete()
 * loads the row via `super.get(id)` to run the permanent-memory admin guard; the
 * static form makes that load see the real record (the instance form getProperty'd
 * to undefined and skipped the guard). Returns whether the row is gone afterward.
 */
async function deleteById(agentId, id) {
  await flair("Memory").delete(id, agentContext(agentId));
  const after = await flair("Memory").get(id, agentContext(agentId));
  return { deleted: !after || after instanceof Response };
}

/**
 * The FIXED memory_update DEFAULT path, mirrored exactly (mcp-tools memoryUpdate):
 * static existing-read, then a STATIC `Cls.put(merged, ctx)` write leg. The
 * instance write leg `new Cls(undefined, ctx).put(merged)` throws
 * "Invalid primary key type: undefined" on an unloaded instance — this op
 * proves the static write round-trips end-to-end.
 */
async function updateById(agentId, id, content) {
  const Cls = flair("Memory");
  const existing = await Cls.get(id, agentContext(agentId));      // static by-id read (the #1181 fix)
  if (!existing || existing instanceof Response) return { updated: false, reason: "not-found" };
  const merged = { ...existing, content, updatedAt: new Date().toISOString() };
  delete merged.embedding;
  delete merged.embeddingModel;
  await Cls.put(merged, agentContext(agentId));                  // static write leg (the #1181 fix)
  const after = await Cls.get(id, agentContext(agentId));
  return { updated: after && after.content === content, content: after?.content ?? null };
}

// ─── flair#1182 (part 2) — the /mcp `bootstrap` wrapper drops the payload ──────
//
// resources/mcp-tools.ts's `bootstrap` tool wrapper builds its response as
// `{ ...unwrap(await h.post(body)), flairVersion }`. `unwrap` is an ASYNC
// function, so the sibling write/read tools spell it `await unwrap(...)`;
// `bootstrap` omitted the await, so `result` was the unresolved PROMISE. Object-
// spreading a Promise copies no own-enumerable keys (`{...aPromise}` === `{}`),
// so the entire rich payload BootstrapMemories.post computed — agentId, scope,
// soul, memories, predicted, the #1182.1 containers, the abstention verdict —
// was discarded and only the injected `flairVersion` survived. This op drives
// the REAL `resources/mcp-tools.ts` bootstrap wrapper (not a mirror) against the
// real BootstrapMemories resource + real store, so the fix — and its mutation
// proof — land on the shipped line. Imported dynamically (a relative path that
// bypasses the package `exports` gate) so nothing else that loads this fixture
// pays for the import.
async function bootstrapViaMcp(agentId, args) {
  const { TOOLS } = await import("../node_modules/@tpsdev-ai/flair/dist/resources/mcp-tools.js");
  return TOOLS.bootstrap.impl({ agentId, isAdmin: false }, args ?? {});
}

// ─── /mcp wrapper-layer coverage (the class behind #1181/#1188/#1182) ─────────
//
// GENERIC driver over the shipped `TOOLS` registry — imports the SAME
// `resources/mcp-tools.ts` wrappers the /mcp handler dispatches through and
// invokes `TOOLS[tool].impl(resolvedAgent, args)` in-process, exactly as
// resources/mcp-handler.ts's handleToolCall does after resolving an OAuth
// token's `sub` → a flair Agent id. This is the THIN WRAPPER SEAM between the
// MCP transport and the delegated handlers — the layer where all three shipped
// connector bugs lived (an unloaded-instance by-id read 404ing the caller's own
// record, an inlined 768-float embedding, an un-awaited async `unwrap` spread to
// `{}`). The signed-REST/CLI path and the handler unit tests both exercised the
// handlers correctly and never touched this seam, so the defects only surfaced
// when a real connector drove `.impl`. Driving `.impl` here reproduces exactly
// that vantage, so a reintroduced wrapper defect fails a test rather than a
// connector in the field. `isAdmin` is threaded so the permanent-delete guard
// can be exercised from a non-admin identity (its default).
async function mcpToolViaImpl(agentId, tool, args, isAdmin) {
  const { TOOLS } = await import("../node_modules/@tpsdev-ai/flair/dist/resources/mcp-tools.js");
  const entry = TOOLS[tool];
  if (!entry) throw new Error(`no such mcp tool '${tool}' (have: ${Object.keys(TOOLS).sort().join(", ")})`);
  return entry.impl({ agentId, isAdmin: isAdmin === true, clientId: undefined }, args ?? {});
}

// ─── flair#1280 — the REAL /mcp handler, driven with a verified-token shape ───
//
// Every other op above hands the tools a HAND-BUILT `{ agentId, isAdmin }` —
// which bypasses `resolveAgentFromSub` entirely, the exact fixture gap the
// #1181 investigation documented. This op instead drives the SHIPPED
// `resources/mcp-handler.ts` `mcpHandler` with `request.mcp = { sub }` — the
// same post-`withMCPAuth` shape production hands it — so the REAL
// `Credential(kind:"idp", idpSubject=sub)` lookup runs against the REAL store
// and the resolved principal (not the caller's claim) scopes the tool call.
// The only production layer not in the loop is `withMCPAuth`'s RS256 JWT
// verification itself (an @harperfast/oauth concern with its own coverage);
// everything from `request.mcp.sub` down is the shipped code path.
async function mcpRpc(sub, rpc, clientId, scope) {
  const { mcpHandler } = await import("../node_modules/@tpsdev-ai/flair/dist/resources/mcp-handler.js");
  const mcp = {};
  if (sub != null) mcp.sub = sub;
  if (clientId != null) mcp.client_id = clientId;
  // flair#3076: the token's granted scope (space-separated), as withMCPAuth passes it.
  if (scope != null) mcp.scope = scope;
  const res = await mcpHandler({ method: "POST", mcp, body: JSON.stringify(rpc) });
  let parsed = null;
  try { parsed = res?.body ? JSON.parse(res.body) : null; } catch { parsed = { unparseable: String(res?.body).slice(0, 400) }; }
  return { status: res?.status, rpc: parsed };
}

/**
 * The DELIBERATELY unfiltered read — every agent's private records, by name.
 * `internalContext()` is what an infrastructure sweep asks for on purpose; an
 * agent-facing application operation must not reach this verdict.
 */
async function recallUnscoped() {
  return collect(await flair("Memory").search({ conditions: [] }, internalContext()));
}

// ── Guard probes ────────────────────────────────────────────────────────────
// Not things an application does — the test drives these to prove that the
// forgot-the-argument paths fail closed, and to pin the hazard they exist for.

/** `agentContext(<bad id>)` must throw rather than return a usable context. */
function buildContextWith(agentId) {
  const ctx = agentContext(agentId);           // expected to throw
  return { threw: false, ctx };                // reached only if the guard is gone
}

/** `collectionResource(Cls)` with the context argument left off must throw. */
async function createWithNoContext() {
  const h = await collectionResource(flair("Memory"));   // expected to throw
  return { threw: false, isCollection: h?.isCollection };
}

/**
 * THE HAZARD THE GUARD EXISTS FOR — bypasses `agentContext()` and hands the
 * resolver the raw shape a forgotten id used to produce. If this stops
 * returning other agents' private records, the guard has become unnecessary and
 * this fixture (and the warnings around it) should be revisited. Until then it
 * is the evidence that "I forgot the id" really did mean "I am an administrator".
 */
async function recallWithRawMissingId() {
  const forgotten = { request: { tpsAgent: undefined, tpsAgentIsAdmin: false } };
  return collect(await flair("Memory").search({ conditions: [] }, forgotten));
}

// ─── flair#2084 — memory maintenance called in-process with admin authority ──
//
// The direct resource call a Harper application makes with no HTTP hop. JSON
// cannot carry an `undefined` value, so each key named in `undefinedKeys` is
// added to the request body as an OWN property whose value is `undefined`. The
// reply carries the body's own keys and which of them hold `undefined`, so the
// test can check what was sent as well as what came back.
async function maintainAsAdmin(agentId, body, undefinedKeys) {
  const request = { ...(body ?? {}) };
  for (const key of undefinedKeys ?? []) request[key] = undefined;
  const sent = {
    ownKeys: Object.keys(request),
    undefinedKeys: Object.keys(request).filter((key) => request[key] === undefined),
  };
  const h = await collectionResource(flair("MemoryMaintenance"), adminContext(agentId));
  return { sent, reply: await run(() => h.post(request)) };
}

// flair#2084: one of these handlers' post, called in-process as
// `adminContext(id)` (asAdmin true) or `agentContext(id)`.
const IN_PROCESS_POST_HANDLERS = new Set(["ReflectMemories", "AutoPromoteCandidates", "ConsolidateMemories"]);
async function postInProcess(handler, agentId, asAdmin, body) {
  if (!IN_PROCESS_POST_HANDLERS.has(handler)) throw new Error(`no such in-process handler '${handler}'`);
  const h = await collectionResource(flair(handler), actingAs(agentId, asAdmin));
  return h.post(body ?? {});
}

// ─── flair#2837 — the admin-only gate through Harper's resource lifecycle ────
//
// A static get() whose target sets `checkPermission` makes Harper call the
// resource's allowRead() with the context the call carries; Flair's Admin
// resource answers allowRead with allowAdmin. Each call runs in the async
// context captured when this module loaded, outside any request, so a call
// with no context argument finds no request context in Harper's async storage
// either. The marker-with-headers context carries a plain-object `headers`,
// which the resolver still reads as `internal`, so its refusal is the
// deliberate-internal check's.
const outsideAnyRequest = AsyncLocalStorage.snapshot();

const ADMIN_GATE_CONTEXTS = {
  none: () => undefined,
  internalContext: () => internalContext(),
  markerWithHeaders: () => ({ ...internalContext(), request: { headers: { "x-probe": "2837" } } }),
};

async function adminGate(contextKind) {
  const make = ADMIN_GATE_CONTEXTS[contextKind];
  if (!make) throw new Error(`no such admin-gate context '${contextKind}'`);
  return outsideAnyRequest(async () => {
    const context = make();
    try {
      const reply = context === undefined
        ? await flair("Admin").get({ checkPermission: true })
        : await flair("Admin").get({ checkPermission: true }, context);
      return { admitted: true, status: reply instanceof Response ? reply.status : null };
    } catch (err) {
      return { admitted: false, statusCode: err?.statusCode ?? null, error: String(err?.message ?? err) };
    }
  });
}

const summarise = (r) => ({ id: r?.id, agentId: r?.agentId, visibility: r?.visibility, content: r?.content });

async function collect(rows) {
  const out = [];
  if (!rows) return out;
  if (rows instanceof Response) return out;
  if (typeof rows[Symbol.asyncIterator] === "function") { for await (const r of rows) out.push(summarise(r)); return out; }
  if (typeof rows[Symbol.iterator] === "function") { for (const r of rows) out.push(summarise(r)); return out; }
  return [summarise(rows)];
}

/**
 * Flair handlers return a `Response` for 401/403/400 rather than throwing.
 * Surface status + body so the caller sees the real refusal.
 */
async function run(fn) {
  try {
    const value = await fn();
    if (value instanceof Response) {
      return { ok: false, status: value.status, body: await value.text().catch(() => "") };
    }
    return { ok: true, value: value ?? null };
  } catch (err) {
    if (err instanceof Response) return { ok: false, thrown: true, status: err.status, body: await err.text().catch(() => "") };
    // Surfaced rather than thrown so a failing assertion in the test reads as
    // the real cause instead of an opaque 500.
    return { ok: false, error: String(err?.message ?? err), errorName: err?.name, code: err?.code ?? null, statusCode: err?.statusCode ?? null };
  }
}

/** POST /AgentFleet {"op": …} — the test's remote control over the code above. */
export class AgentFleet extends Resource {
  async post(body) {
    const op = body?.op;
    switch (op) {
      case "registered":
        return run(() => [...server.resources.keys()].sort());
      case "register":
        return run(() => registerAgent(body));
      case "remember":
        return run(() => remember(body.agentId, body));
      case "putAgent":
        // flair#2696 — an Agent PUT the way an embedding app's provisioning code
        // calls it: through the Agent resource bound to a trusted internal
        // context, as a collection resource with NO URL target, so the body
        // `id` names the row.
        return run(async () => {
          const h = await collectionResource(flair("Agent"), internalContext());
          return h.put(body.record);
        });
      case "facadeInternalAgentPut":
        // flair#2084 — the facade's raw Agent provisioning call, which posts
        // the whole record through the Agent resource.
        return run(() => new Flair(server).internal.agentTable.put(body.record));
      case "agentWriteInput":
        // flair#2084 — an Agent write whose record has a given shape: "changing"
        // gives `kind` an enumerable getter answering `first` on its first read
        // and `later` after; "hidden" makes `id` and `kind` non-enumerable own
        // properties; "inherited" puts them on the prototype; "plain" is an
        // ordinary object. The handler is invoked on a resolved resource (bound
        // for patch), then `after` is assigned to the record before the call is
        // awaited.
        return run(async () => {
          const { id, kind, ...rest } = body.record;
          const record = body.shape === "inherited" ? Object.assign(Object.create({ id, kind }), rest) : { ...rest };
          if (body.shape !== "inherited") {
            const enumerable = body.shape !== "hidden";
            Object.defineProperty(record, "id", { value: id, writable: true, enumerable, configurable: true });
            let reads = 0;
            if (body.shape === "changing") Object.defineProperty(record, "kind", { enumerable, configurable: true, get: () => (reads++ === 0 ? body.first : body.later) });
            else if (kind !== undefined) Object.defineProperty(record, "kind", { value: kind, writable: true, enumerable, configurable: true });
          }
          const Agent = flair("Agent");
          const h = body.verb === "patch" ? await Agent.getResource({ id }, internalContext(), {}) : await collectionResource(Agent, internalContext());
          const pending = h[body.verb](record);
          if (body.after) Object.assign(record, body.after);
          return await pending;
        });
      case "writeStoredRow":
        // The row that `Agent.get` returns, written by `verb`: as it is, or,
        // with `fields`, a copy of it that has them.
        return run(async () => {
          const Agent = flair("Agent");
          const row = await Agent.get(body.id, internalContext());
          const h = body.verb === "patch" ? await Agent.getResource({ id: body.id }, internalContext(), {}) : await collectionResource(Agent, internalContext());
          return h[body.verb](body.fields ? { ...row, ...body.fields } : row);
        });
      case "seedAgent":
        // flair#2696 — AgentSeed called in-process through a collection
        // resource. `marker: true` uses internalContext() (the deliberate
        // trusted internal call); `marker: false` passes an explicit context
        // that lacks the internal marker.
        return run(async () => {
          const ctx = body.marker === true ? internalContext() : { request: {} };
          const h = await collectionResource(flair("AgentSeed"), ctx);
          return h.post(body.seed);
        });
      case "patchMemoryNamingOwner":
        // A trusted internal PATCH of a memory whose `agentId` is an own, an
        // inherited or a non-enumerable property of the body.
        return run(async () => {
          const record = body.as === "inherited" ? Object.create({ agentId: body.agentId }) : {};
          if (body.as !== "inherited") Object.defineProperty(record, "agentId", { value: body.agentId, enumerable: body.as === "own", writable: true, configurable: true });
          const h = await flair("Memory").getResource({ id: body.id }, internalContext(), {});
          return h.patch(Object.assign(record, { content: body.content }));
        });
      case "postMemory":
        return run(async () => {
          const h = await collectionResource(flair("Memory"), agentContext(body.agentId));
          return h.post(body.record);
        });
      case "supersedeInCallerTransaction":
        return run(() => supersedeInCallerTransaction(body.agentId, body));
      case "supersedeWithCloseStorageRefusal":
        return run(() => supersedeWithCloseStorageRefusal(body.agentId, body));
      case "recall":
        return run(() => recall(body.agentId, body));
      case "recallById":
        return run(() => recallById(body.agentId, body.id));
      case "recallByIdInstance":
        return run(() => recallByIdInstance(body.agentId, body.id));
      case "recallByIdTrust":
        return run(() => recallByIdTrust(body.agentId, body.id));
      case "deleteById":
        return run(() => deleteById(body.agentId, body.id));
      case "deletePresenceById":
        return run(() => flair("Presence").delete(body.id, agentContext(body.agentId)));
      case "updateById":
        return run(() => updateById(body.agentId, body.id, body.content));
      case "semanticRecall":
        return run(() => semanticRecall(body.agentId, body.q, body.limit));
      case "semanticRecallUnscoped":
        return run(() => semanticRecallUnscoped(body.q, body.limit));
      case "recallUnscoped":
        return run(() => recallUnscoped());
      case "resetSearchHitStats":
        return run(async () => {
          const { liveHitTracker, resetLiveHitTracker } = await import("../node_modules/@tpsdev-ai/flair/dist/resources/hit-tracking.js");
          // Drain the old tracker's pending writes before dropping it, so a
          // late flush cannot recreate a row after the caller deletes them.
          await liveHitTracker().whenIdle();
          resetLiveHitTracker();
        });
      case "traceFlush":
        return run(async () => {
          const { _searchTraceFlushForTests } = await import("../node_modules/@tpsdev-ai/flair/dist/resources/search-trace.js");
          await _searchTraceFlushForTests();
        });
      case "embeddingModelId":
        return run(async () => {
          const { getModelId } = await import("../node_modules/@tpsdev-ai/flair/dist/resources/embeddings-provider.js");
          return getModelId();
        });
      case "bootstrapViaMcp":
        return run(() => bootstrapViaMcp(body.agentId, body.args));
      case "mcpTool":
        return run(() => mcpToolViaImpl(body.agentId, body.tool, body.args, body.isAdmin));
      case "mcpRpc":
        return run(() => mcpRpc(body.sub, body.rpc, body.clientId, body.scope));
      case "buildContextWith":
        return run(() => buildContextWith(body.agentId));
      case "createWithNoContext":
        return run(() => createWithNoContext());
      case "recallWithRawMissingId":
        return run(() => recallWithRawMissingId());
      case "maintainAsAdmin":
        return run(() => maintainAsAdmin(body.agentId, body.body, body.undefinedKeys));
      case "postInProcess":
        return run(() => postInProcess(body.handler, body.agentId, body.asAdmin, body.body));
      case "adminGate":
        return run(() => adminGate(body.context));
      case "facadeRecall":
        return run(() => facadeRecall(body.agentId, body.q, body.limit));
      case "facadeGet":
        return run(() => facadeGet(body.agentId, body.id, body.asAdmin));
      case "facadeSearch":
        return run(() => facadeSearch(body.agentId, body.opts));
      case "facadePrincipal":
        return run(() => facadePrincipal(body.agentId));
      case "packagePredicateIdentity":
        return run(() => packagePredicateIdentity());
      case "facadePrincipalFailedRead":
        return run(() => facadePrincipalWithFailedAgentRead(body.agentId));
      default:
        return new Response(JSON.stringify({ error: `unknown op '${op}'` }), { status: 400 });
    }
  }
}
