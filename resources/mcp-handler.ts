/**
 * mcp-handler.ts — the Model-2 custom MCP protocol handler.
 *
 * A minimal in-process MCP (JSON-RPC 2.0) handler serving the curated flair
 * tools (resources/mcp-tools.ts's TOOLS) over Streamable HTTP. It is wrapped by `@harperfast/oauth`'s
 * `withMCPAuth` (see mcp-oauth.ts), which fails closed on any missing/invalid
 * Bearer token BEFORE this handler runs and, on success, sets
 * `request.mcp = { sub, client_id, aud, scope }` (verified RS256 JWT claims).
 *
 * ── This handler's job ──────────────────────────────────────────────────────
 *   1. Parse the JSON-RPC request (initialize / tools/list / tools/call / ping).
 *   2. For tools/call: require the token's `scope` to grant the tool's scope
 *      (resources/mcp-tool-scopes.ts), then resolve `request.mcp.sub` → a flair `Agent` id via the
 *      `Credential(kind:"idp", idpSubject=sub)` lookup, JIT-provisioning a
 *      Principal+Credential the first time IF the trust anchor allows it.
 *   3. Establish the flair scoping context and invoke the tool, which delegates
 *      to the existing resource handler (per-agent scoping enforced there).
 *
 * /mcp is its OWN dispatch chain (urlPath subroute) — flair's default
 * auth-middleware does NOT run here, so this handler is solely responsible for
 * turning the verified token into a scoped flair identity.
 *
 * ── Return shape ────────────────────────────────────────────────────────────
 * Harper HTTP listeners return `{ status, body, headers? }`. MCP messages are
 * JSON-RPC 2.0, so we serialize the JSON-RPC response object as the body.
 */

import { databases } from "harper";
import { createHash, randomBytes } from "node:crypto";
import { TOOLS, listToolDefs, type ResolvedAgent } from "./mcp-tools.js";
import { checkToolArguments, withoutNullArguments } from "./mcp-tool-arguments.js";
import { challengeScope, grantedScopes, requiredToolScope, type McpToolScope } from "./mcp-tool-scopes.js";
import { agentRecordIsAdmin } from "./agent-admin.js";
import { isPrincipalDeactivated } from "./agent-auth.js";
import { stampOriginatorOnCreate } from "./originator-instance.js";
import { invalidAgentIdMessage, isValidAgentId } from "../src/lib/agent-id-rule.js";
import { credentialMapsPrincipal, credentialPrincipalId, credentialRefusal } from "../src/lib/credential-status-rule.js";
import { resolveVersion } from "./version.js";
import { PRM_PATH } from "./oauth-discovery.js";
import { mcpIssuer } from "./mcp-oauth-flag.js";
import { TEST_FAULT_INJECTION_ENV, txnPausePoint } from "./txn-pause-point.js";
import { withKeyLock } from "./key-lock.js";
import { createAgentWithRow } from "./agent-create.js";
import { PRINCIPAL_POLICY_RETRY_AFTER_SECONDS, principalPolicyLogLine, requirePrincipalPolicy, type PrincipalPolicyRefusal } from "./principal-policy.js";

// The MCP protocol revision we implement (initialize handshake).
const PROTOCOL_VERSION = "2025-06-18";

// ─── Body size cap ───────────────────────────────────────────────────────────
//
// flair#1033 — the /mcp handler reads the entire request body into memory with
// no size limit. Harper's HTTP layer imposes no cap on this path (the handler
// is registered via srv.http() which goes through Harper's own HTTP chain, not
// Fastify's 1 GB bodyLimit or the contentTypes handler's configurable 10 MB
// default). /mcp is the first surface reachable by an open population of OAuth
// clients rather than by Ed25519 agents we provisioned, so the reachability
// story is materially different from the identical pattern on any other route.
//
// 256 KB is ~100x headroom over any legitimate MCP JSON-RPC request (a
// memory_store with a large content field is a few KB; even a batch of 100
// would be well under this). It is small enough that an attacker cannot
// meaningfully consume memory through this path.
const MAX_MCP_BODY_SIZE = 256 * 1024; // 256 KB

const JSON_HEADERS = { "content-type": "application/json" };

// ─── Body size cap helpers ───────────────────────────────────────────────────

/**
 * Read the request body into a string, enforcing a hard byte cap.
 *
 * Two-phase enforcement:
 *   1. Content-Length check (reject before reading a single byte when the
 *      client declares an oversized body).
 *   2. Streaming read with a cap (catches chunked transfer encoding where
 *      Content-Length is absent, and a client that lies about its declared
 *      length).
 *
 * Handles three request shapes:
 *   - Production: Harper Request with async-iterable `request.body` (RequestBody
 *     wrapping Node IncomingMessage).
 *   - Test doubles: `request.text()` as a function (returns pre-built string),
 *     or `request.body` as a plain string.
 *
 * Throws an error with `code: "BODY_TOO_LARGE"` when the cap is exceeded, so
 * the caller can distinguish a size rejection from a parse failure.
 */
async function readBodyCapped(request: any, maxBytes: number): Promise<string> {
  // Phase 1: trust-but-verify the declared Content-Length.
  const contentLength = request?.headers?.get?.("content-length");
  if (contentLength != null) {
    const declared = Number(contentLength);
    if (!Number.isFinite(declared) || declared < 0) {
      throw Object.assign(
        new Error(`invalid Content-Length: ${contentLength}`),
        { code: "BODY_TOO_LARGE" },
      );
    }
    if (declared > maxBytes) {
      throw Object.assign(
        new Error(`request body too large: ${declared} bytes exceeds ${maxBytes}-byte limit`),
        { code: "BODY_TOO_LARGE" },
      );
    }
  }

  // Phase 2: read with a cap.
  const body = request.body;

  // Test double: body is already a plain string.
  if (typeof body === "string") {
    if (Buffer.byteLength(body) > maxBytes) {
      throw Object.assign(
        new Error(`request body too large: exceeds ${maxBytes}-byte limit`),
        { code: "BODY_TOO_LARGE" },
      );
    }
    return body;
  }

  // Test double: request.text() is provided as a function (returns a string).
  if (typeof request.text === "function") {
    const text: string = await request.text();
    if (typeof text === "string" && Buffer.byteLength(text) > maxBytes) {
      throw Object.assign(
        new Error(`request body too large: exceeds ${maxBytes}-byte limit`),
        { code: "BODY_TOO_LARGE" },
      );
    }
    return text;
  }

  // Production: Harper Request.body is a RequestBody (async-iterable, wraps
  // Node IncomingMessage). Read chunk by chunk with a running cap.
  if (body && typeof body[Symbol.asyncIterator] === "function") {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of body) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        throw Object.assign(
          new Error(`request body too large: exceeds ${maxBytes}-byte limit`),
          { code: "BODY_TOO_LARGE" },
        );
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString("utf-8");
  }

  // Fallback: body is absent or an unrecognised shape.
  return String(body ?? "");
}

// ─── JSON-RPC helpers ────────────────────────────────────────────────────────

function rpcResult(id: any, result: any) {
  return { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id, result }) };
}

function rpcError(id: any, code: number, message: string, httpStatus = 200, data?: unknown) {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) error.data = data;
  return {
    status: httpStatus,
    headers: JSON_HEADERS,
    body: JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error }),
  };
}

/** The `data` every -32000 answer of the resolution family carries. */
const RETRYABLE = { retryable: true };

/** A -32000 resolution answer the caller may retry. */
function resolutionUnavailable(id: any, message: string, httpStatus = 200) {
  return rpcError(id, -32000, message, httpStatus, RETRYABLE);
}

// ─── sub → Agent resolution ─────────────────────────────────────────────────

// Test-only read failures (flair#2794): the `Credential(kind:"idp",
// idpSubject=sub)` lookup and the mapped principal's `Agent` read, each failing
// for a token subject that contains its setting's value. A setting is read only
// when FLAIR_ENABLE_TEST_FAULT_INJECTION=1 (resources/txn-pause-point.ts), and
// each matching subject fails once, so the request after the failing one is
// answered normally. Nothing in a request can arm either hook.
//
// flair#2799 — the fired-subject state is process-lifetime: it lives here for as
// long as the server process does and never resets between requests. It holds
// at most TEST_READ_FAILURE_FIRED_LIMIT (setting, subject) pairs so that a
// long-lived process driven with many distinct subjects stops arming new faults
// instead of growing without limit. Once the set is full, the hook answers false
// (no fault) for every further pair and logs that once. An empty setting value
// is inert: it matches nothing and is never added to the set.
const TEST_CREDENTIAL_READ_FAIL_SUB_ENV = "FLAIR_TEST_MCP_CREDENTIAL_READ_FAIL_SUB";
const TEST_PRINCIPAL_READ_FAIL_SUB_ENV = "FLAIR_TEST_MCP_PRINCIPAL_READ_FAIL_SUB";
export const TEST_READ_FAILURE_FIRED_LIMIT = 1024;
const testReadFailuresFired = new Set<string>();
let testReadFailuresFullLogged = false;

/**
 * Should this subject's read fail once? Test-only; false unless
 * FLAIR_ENABLE_TEST_FAULT_INJECTION=1 and the setting names a non-empty value
 * the subject contains. Exported for the fired-state bound's unit test.
 */
export function testReadFailure(setting: string, sub: string): boolean {
  if (process.env[TEST_FAULT_INJECTION_ENV] !== "1") return false;
  const match = process.env[setting];
  if (!match || !sub.includes(match)) return false;
  const key = `${setting}\n${sub}`;
  if (testReadFailuresFired.has(key)) return false;
  if (testReadFailuresFired.size >= TEST_READ_FAILURE_FIRED_LIMIT) {
    if (!testReadFailuresFullLogged) {
      testReadFailuresFullLogged = true;
      console.warn(
        `[flair] test-only read-failure hook fired state reached its ${TEST_READ_FAILURE_FIRED_LIMIT}-pair limit; ` +
          "no further test read failures will be injected in this process.",
      );
    }
    return false;
  }
  testReadFailuresFired.add(key);
  return true;
}

/** The fired-subject set's current size. Exported for the bound's unit test. */
export function testReadFailureFiredCount(): number {
  return testReadFailuresFired.size;
}

/**
 * Should an unknown IdP subject be JIT-provisioned into a new Principal+
 * Credential? Gated by an explicit, auditable trust anchor — an OPEN JIT-provision
 * means anyone who can obtain a token (which requires passing the AS's own login
 * + DCR gate) auto-materializes a flair agent. That is the Sherlock req-4 boundary
 * on the resolution side: provisioning is a deliberate decision, not a default.
 *
 * `FLAIR_MCP_JIT_PROVISION` — truthy ("1"/"true"/"yes"/"on") enables it. Default
 * OFF: an unknown subject is denied (the operator must pre-provision the
 * Agent+Credential, or explicitly opt into JIT). This composes with the AS-side
 * DCR gate (initialAccessToken) — both must be deliberately opened.
 */
function jitProvisionEnabled(): boolean {
  const raw = (process.env.FLAIR_MCP_JIT_PROVISION ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * The reserved `unverified:` prefix the authorization server uses for a
 * quarantined subject. This mirrors the package's reserved namespace and
 * rejects the whole prefix rather than the random suffix's format; switch to
 * the package's own predicate if it becomes a public export.
 */
function isQuarantinedSubject(sub: unknown): boolean {
  return typeof sub === "string" && sub.startsWith("unverified:");
}

/**
 * The protected-resource metadata URL the Bearer challenge names: the PRM path
 * with the resource's own path appended, on the issuer's origin.
 */
function protectedResourceMetadataUrl(): string {
  const issuer = mcpIssuer();
  if (issuer) {
    try {
      return `${new URL(issuer).origin}${PRM_PATH}/mcp`;
    } catch {
      // Fall through to the path-relative form below.
    }
  }
  return `${PRM_PATH}/mcp`;
}

/**
 * The 401 for a quarantined subject. Same shape as the /mcp guard's own denial:
 * JSON `invalid_token`, a Bearer challenge naming the protected-resource
 * metadata document, and the denial CORS headers.
 */
function quarantineRefusal(): any {
  return {
    status: 401,
    headers: {
      ...JSON_HEADERS,
      "WWW-Authenticate": `Bearer resource_metadata="${protectedResourceMetadataUrl()}"`,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "WWW-Authenticate",
    },
    body: JSON.stringify({
      error: "invalid_token",
      error_description: "the token subject is not accepted for this resource",
    }),
  };
}

/**
 * Resolve the OAuth token `sub` to a flair `Agent` (Principal) id.
 *
 * Lookup: `Credential` where `kind === "idp"` AND `idpSubject === sub`. The
 * Credential's `principalId` is the Agent id. This is the SAME credential surface
 * XAA's ID-JAG path uses (resources/XAA.ts resolveOrCreatePrincipal) — one
 * identity model, keyed on the IdP subject.
 *
 * `clientId` (flair#718 authorship-provenance) is NOT part of sub resolution —
 * it rides along from the verified token's `client_id` claim (see
 * handleToolCall's stamp-site comment for why `client_id` and never
 * `client_name`) and is copied onto the resolved agent unchanged so downstream
 * write tools (memory_store/memory_update) can thread it into `claimedClient`.
 * Omitted from the returned object entirely when absent — never stamped as
 * `undefined` — so existing callers/tests that don't pass one see the exact
 * same `{ agentId, isAdmin }` shape as before this field existed.
 *
 * `allowJitProvision` (default true) is false for a read-only caller such as
 * `tools/list`: a subject with no matching credential resolves to null instead
 * of creating a principal. A first call that does provision and cannot confirm
 * the new pair is refused with a -32000 `unavailable` answer the caller may
 * retry, as is one whose subject lock another request held or one whose store
 * has no lock. Failures now throw these refusals instead of resolving to null.
 *
 * When a Credential maps the sub, the mapped principal must exist and be
 * active — the rule the Ed25519 path applies (resources/agent-auth.ts,
 * `isPrincipalDeactivated`) — and its record is read on every resolution, so a
 * token minted while the principal was active stops resolving once the
 * principal is deactivated. If that read fails, or the credential lookup itself
 * fails, resolution is refused. An unreadable answer is never taken as
 * "allowed", and never as "no mapping": JIT provisioning runs only for a
 * subject with no matching `Credential(kind:"idp", idpSubject:sub)` row. Any
 * matching IdP row prevents JIT fallback. The resolver scans the matching rows
 * for one that maps the subject — its `status` is exactly "active" and it
 * names a principal (src/lib/credential-status-rule.ts, shared with the linker
 * and XAA) — and refuses the call by name only if none maps. Resolution writes
 * nothing to an existing credential; the handler
 * updates its `lastUsedAt`, best effort, after a tool has run (handleToolCall).
 *
 * Returns:
 *   - `{ agentId, isAdmin, clientId? }` when a Credential maps the sub to an
 *     existing, active Agent — or to the one just provisioned.
 *   - null when NO matching `Credential(kind:"idp", idpSubject:sub)` row
 *     exists AND JIT-provisioning is disabled or this caller may not provision
 *     → the handler denies the tool call (sub is unresolvable).
 *
 * Throws `PrincipalRefusedError` (the handler returns its JSON-RPC error) when
 * Credential rows match the sub but none is active and names a principal, when
 * the mapped principal is deactivated or missing, when the credential or
 * principal could not be read, when a first-use create could not be confirmed
 * or its subject lock stayed held, and when a stored row under the new
 * credential's derived id is not this subject's IdP credential.
 */
export async function resolveAgentFromSub(sub: string, clientId?: string, allowJitProvision = true): Promise<ResolvedAgent | null> {
  return (await resolveMapping(sub, clientId, allowJitProvision))?.agent ?? null;
}

/**
 * resolveAgentFromSub's result together with the credential that mapped the
 * subject: the existing credential, or the one JIT provisioning has just
 * created without `lastUsedAt`.
 */
interface SubMapping {
  agent: ResolvedAgent;
  credential: any | null;
}

/**
 * The IdP credential rows for a token subject: the first that maps it (active,
 * naming a principal), where the scan stops, and the first row before it that
 * does not. A failed read throws PrincipalRefusedError (never "no mapping").
 */
async function scanSubjectCredentials(sub: string): Promise<{ mapped: any; refused: any }> {
  let mapped: any = null;
  let refused: any = null;
  try {
    if (testReadFailure(TEST_CREDENTIAL_READ_FAIL_SUB_ENV, sub)) {
      throw new Error("test-only fault: the IdP credential read failed");
    }
    for await (const cred of (databases as any).flair.Credential.search({
      conditions: [
        { attribute: "kind", comparator: "equals", value: "idp" },
        { attribute: "idpSubject", comparator: "equals", value: sub },
      ],
    })) {
      if (credentialMapsPrincipal(cred)) {
        mapped = cred;
        break;
      }
      if (!refused) refused = cred;
    }
  } catch {
    throw new PrincipalRefusedError(
      -32000,
      "unavailable: the credential for this token's subject could not be read, so the call was refused. " +
        "Retry; if this persists, an operator should check the flair server log.",
    );
  }
  return { mapped, refused };
}

/** The -32001 refusal for a subject Credential row that does not map it. */
function subjectRefusal(refused: any): PrincipalRefusedError {
  return new PrincipalRefusedError(
    -32001,
    credentialRefusal(`the IdP credential for this token's subject (id '${refused.id}')`, refused),
  );
}

async function resolveMapping(sub: string, clientId?: string, allowJitProvision = true): Promise<SubMapping | null> {
  if (!sub) return null;

  // 1. Existing IdP credential → its principalId is the Agent id.
  //
  // flair#2503 — any matching IdP row prevents JIT fallback. A row maps the
  // subject only when its `status` is exactly "active" and it names a principal
  // (src/lib/credential-status-rule.ts, shared with the linker and XAA's
  // jwt-bearer grant). The loop scans the matching rows and uses the first one
  // that maps the subject; only if none maps is the call REFUSED by name below,
  // naming the first row read, and JIT provisioning does not run. JIT runs only
  // when no `Credential(kind:"idp", idpSubject:sub)` row matches.
  const { mapped, refused } = await scanSubjectCredentials(sub);

  if (!mapped && refused) throw subjectRefusal(refused);

  // 2. No matching Credential(kind:"idp", idpSubject:sub) row. JIT-provision
  //    only behind the explicit trust anchor, and only for a caller that may
  //    create a principal — `tools/list` passes allowJitProvision:false, since
  //    a listing must not write.
  if (!mapped && (!allowJitProvision || !jitProvisionEnabled())) return null;

  // 3. ONE path to the tool: the mapped credential and one just provisioned
  //    are treated alike, so a new principal's stored row is read and must be
  //    active before its first tool runs.
  const credential = mapped ?? (await jitProvisionPrincipal(sub)).credential;
  const principalId = credentialPrincipalId(credential)!;
  const principal = await requireActivePrincipal(principalId, sub);
  const resolved: ResolvedAgent = { agentId: principalId, isAdmin: agentRecordIsAdmin(principal) };
  if (clientId) resolved.clientId = clientId;
  return { agent: resolved, credential };
}

/**
 * JIT-provision a Principal (Agent record) + an IdP Credential from a verified
 * token subject. Mirrors XAA.resolveOrCreatePrincipal's provisioning shape (the
 * `Credential.kind:"idp"` + `idpSubject` surface) but keyed on the MCP token sub.
 * The created agent is non-admin, `kind:"agent"`, unverified trust tier.
 * Returns the principal id and the credential to use, which is created without
 * `lastUsedAt`. Two rows land together or not at all (resources/agent-create.ts);
 * a create that cannot be confirmed is refused with a retryable -32000.
 */

/** The subject lock's namespace; the key is the subject alone. */
const MCP_PRINCIPAL_LOCK_NAMESPACE = "flair-mcp-principal";

const BUSY_MESSAGE =
  "unavailable: a principal for this token's subject is being created by another request, so the call was refused. Retry.";
const UNCONFIRMED_MESSAGE =
  "unavailable: the principal for this token's subject could not be confirmed, so the call was refused. " +
  "Retry; if this persists, an operator should check the flair server log.";

/** The credential id Flair derives for a subject: `cred_mcp_` + its sha256, hex. */
function principalCredentialId(sub: string): string {
  return `cred_mcp_${createHash("sha256").update(sub, "utf8").digest("hex")}`;
}

/** One log line, first line only, at most 200 characters. */
function firstLine(text: string): string {
  return (text.split("\n")[0] ?? "").slice(0, 200);
}

function logFirstUseNotCreated(reason: string): void {
  console.error(`[flair] mcp first use: no principal was created (${firstLine(reason)})`);
}

function logFirstUseUnconfirmed(principalId: string): void {
  console.error(
    `[flair] mcp first use: could not confirm the new principal ${principalId}. Its trust tier and key cannot be ` +
      "changed until `flair principal recheck -- " + `${principalId}` + "` is run against this instance, or the server restarts.",
  );
}

/** The -32001 refusal for a credential id that holds a row for some other mapping. */
function credentialMismatch(id: any): PrincipalRefusedError {
  return new PrincipalRefusedError(
    -32001,
    `forbidden: the Credential '${String(id)}' is stored under the id Flair uses for this token's subject, but it is ` +
      "not an IdP credential for that subject, so no principal was created and nothing was written. An operator must " +
      "map the subject with `flair principal link`, or remove that row.",
  );
}

async function jitProvisionPrincipal(sub: string): Promise<{ principalId: string; credential: any }> {
  const store = (databases as any).flair?.Credential?.primaryStore;
  const held = await withKeyLock(
    store,
    [MCP_PRINCIPAL_LOCK_NAMESPACE, sub],
    async () => {
      // Scan again under the lock: a parallel first call may have written the
      // mapping while this one waited.
      const { mapped, refused } = await scanSubjectCredentials(sub);
      if (mapped) return { principalId: credentialPrincipalId(mapped)!, credential: mapped };
      if (refused) throw subjectRefusal(refused);
      const scanned = txnPausePoint("mcp-principal-scanned");
      if (scanned) await scanned;

      const now = new Date().toISOString();
      const principalId = `agt_mcp_${sub.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}_${randomBytes(4).toString("hex")}`;
      // flair#2359 — the shared agent-ID rule. The id above is built to conform,
      // but the rule is enforced on the value that is actually written, so a future
      // change to this construction cannot store an id AgentSeed would refuse.
      if (!isValidAgentId(principalId)) throw new Error(invalidAgentIdMessage(principalId));

      // flair#1965 r2: this is a raw Agent create (it bypasses the Agent resource's
      // post()), so stamp the local instance id here — every create path carries it.
      const principalRow: any = {
        id: principalId,
        name: principalId,
        displayName: principalId,
        kind: "agent",
        type: "agent",
        status: "active",
        // Placeholder public key — an MCP-OAuth agent authenticates via bearer token,
        // not an Ed25519 signing key. Marks provenance without forging a real key.
        publicKey: `mcp-oauth:${sub}`,
        defaultTrustTier: "unverified",
        admin: false,
        createdAt: now,
        updatedAt: now,
      };
      await stampOriginatorOnCreate(principalRow);
      const credential = {
        id: principalCredentialId(sub),
        principalId,
        kind: "idp",
        label: "MCP OAuth (native /mcp)",
        status: "active",
        idpProvider: "mcp-oauth",
        idpSubject: sub,
        createdAt: now,
      };

      const outcome = await createAgentWithRow(
        { table: (databases as any).flair.Agent, record: principalRow },
        { table: (databases as any).flair.Credential, record: credential },
      );
      if (outcome.kind === "created") return { principalId, credential };
      if (outcome.kind === "occupied") {
        const row = outcome.stored;
        if (row?.kind !== "idp" || row?.idpSubject !== sub) throw credentialMismatch(row?.id ?? credential.id);
        if (!credentialMapsPrincipal(row)) throw subjectRefusal(row);
        return { principalId: credentialPrincipalId(row)!, credential: row };
      }
      if (outcome.kind === "not_created") {
        logFirstUseNotCreated(outcome.reason);
        throw new PrincipalRefusedError(-32000, UNCONFIRMED_MESSAGE);
      }
      logFirstUseUnconfirmed(principalId);
      throw new PrincipalRefusedError(-32000, UNCONFIRMED_MESSAGE);
    },
    200,
    10,
  );
  if (held.kind === "busy") throw new PrincipalRefusedError(-32000, BUSY_MESSAGE);
  if (held.kind === "unavailable") {
    logFirstUseNotCreated("the Credential store has no lock");
    throw new PrincipalRefusedError(-32000, UNCONFIRMED_MESSAGE);
  }
  return held.value;
}

/**
 * A token subject whose principal may not call tools. `rpcCode` and the message
 * are the JSON-RPC error the handler returns. The message names the principal
 * when there is one, and says what an operator has to do, or that the caller
 * should retry after a failed read.
 */
export class PrincipalRefusedError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "PrincipalRefusedError";
    this.rpcCode = rpcCode;
  }
}

/**
 * Read the mapped principal for this call and require it to exist and be
 * active (`isPrincipalDeactivated`, the predicate the Ed25519 path uses: a
 * record with no `status` field counts as active).
 * Returns the principal record; throws `PrincipalRefusedError` otherwise,
 * including when the record cannot be read.
 *
 * Admin status is read from the same record, through the one shared predicate
 * (resources/agent-admin.ts, flair#941): a MCP-OAuth agent is NON-admin unless
 * an operator has set its Agent record's `role` to "admin" — the MCP surface
 * never elevates on its own. This surface is gated behind FLAIR_MCP_OAUTH and is
 * default-OFF.
 */
/** Read the mapped principal's record; a failed read throws PrincipalRefusedError. */
async function readMappedPrincipal(principalId: string, sub: string): Promise<any> {
  try {
    if (testReadFailure(TEST_PRINCIPAL_READ_FAIL_SUB_ENV, sub)) {
      throw new Error("test-only fault: the principal read failed");
    }
    return await (databases as any).flair.Agent.get(principalId, {});
  } catch {
    throw new PrincipalRefusedError(
      -32000,
      `unavailable: the status of principal '${principalId}' could not be read, so the call was refused. ` +
        "Retry; if this persists, an operator should check the flair server log.",
    );
  }
}

/** The JSON-RPC refusal for a principal the policy refused. */
function principalPolicyRpcError(refusal: PrincipalPolicyRefusal): PrincipalRefusedError {
  return refusal.statusCode === 403
    ? new PrincipalRefusedError(-32001, `forbidden: ${refusal.message}`)
    : new PrincipalRefusedError(-32000, `unavailable: ${refusal.message}`);
}

/**
 * The pre-dispatch answer when a read the policy needs fails (the subject's
 * Credential rows or the mapped principal's record): HTTP 503 with
 * Retry-After and the JSON-RPC -32000 refusal, logged on one line. Distinct
 * from a refused principal, which is HTTP 200 with -32001.
 */
function preDispatchUnavailable(id: any, sub: string, err: unknown) {
  const message = err instanceof PrincipalRefusedError
    ? err.message
    : "unavailable: the token subject could not be resolved to a principal, so the call was refused. " +
      "Retry; if this persists, an operator should check the flair server log.";
  console.error(principalPolicyLogLine(sub, "native-pre-dispatch", "lookup-failed", err));
  const answer = resolutionUnavailable(id, message, 503);
  return { ...answer, headers: { ...answer.headers, "retry-after": String(PRINCIPAL_POLICY_RETRY_AFTER_SECONDS) } };
}

async function requireActivePrincipal(principalId: string, sub = ""): Promise<any> {
  const principal = await readMappedPrincipal(principalId, sub);
  if (principal == null) {
    throw new PrincipalRefusedError(
      -32001,
      `forbidden: this token's subject maps to principal '${principalId}', which does not exist. ` +
        "An operator must map the subject to an existing principal: a full `flair mcp enable` run against " +
        "this instance, with --principal <agent-id> and --idp-subject <subject>, writes that mapping in its " +
        "identity-mapping step.",
    );
  }
  // The principal policy, on the record just read, before its status.
  const policy = await requirePrincipalPolicy(principalId, (pid) => (databases as any).flair.Agent.get(pid, {}), { missing: "deny", record: principal, layer: "native-mapped" });
  if (!policy.ok) throw principalPolicyRpcError(policy.refusal);
  if (isPrincipalDeactivated(principal)) {
    throw new PrincipalRefusedError(
      -32001,
      `forbidden: principal '${principalId}' is deactivated, so this token can no longer call tools. ` +
        "An operator must reactivate the principal (set its status to \"active\") to restore access.",
    );
  }
  return principal;
}

// ─── MCP protocol dispatch ───────────────────────────────────────────────────

/**
 * The custom /mcp handler. `withMCPAuth` guarantees `request.mcp` is present here
 * (it fails closed before us on a missing/invalid token), so we read the verified
 * `sub` directly. Handles a single JSON-RPC request per POST (the minimal
 * Streamable-HTTP shape the curated surface needs; batching is not used by the
 * MCP clients we target).
 */
export async function mcpHandler(request: any): Promise<any> {
  // MCP is a POST-only JSON-RPC surface. A GET (e.g. an SSE stream open) is not
  // part of the curated request/response tool flow — reject cleanly.
  const method = String(request?.method ?? "POST").toUpperCase();
  if (method !== "POST") {
    return rpcError(null, -32600, "method not allowed: /mcp accepts JSON-RPC POST only", 405);
  }

  // A quarantined OAuth subject is refused here, before the body is parsed and
  // before any JSON-RPC dispatch: no method runs for it, no Credential is read,
  // and no principal is created — even when an exact Credential mapping exists
  // for the subject.
  if (isQuarantinedSubject(request?.mcp?.sub)) {
    return quarantineRefusal();
  }

  // Parse the JSON-RPC body with a size cap. Harper's Request wraps a Node
  // stream — read text, but never unbounded.
  let msg: any;
  try {
    const text = await readBodyCapped(request, MAX_MCP_BODY_SIZE);
    msg = typeof text === "string" ? JSON.parse(text) : text;
  } catch (err: any) {
    if (err?.code === "BODY_TOO_LARGE") {
      return rpcError(null, -32000, err.message, 413);
    }
    return rpcError(null, -32700, "parse error: invalid JSON");
  }
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id ?? null, -32600, "invalid request: expected JSON-RPC 2.0");
  }

  const { id, method: rpcMethod, params } = msg;

  // The principal policy, read before the method is dispatched. tools/call takes
  // it after its scope check (handleToolCall), so a scope refusal still reads
  // no credential (flair#3076). This guard takes a request with no id only
  // when it names initialize or ping; a refusal of one gets the empty
  // acknowledgement, not an error, and nothing is dispatched.
  if (rpcMethod !== "tools/call" && (id !== undefined || rpcMethod === "initialize" || rpcMethod === "ping")) {
    const refusal = await preDispatchRefusal(request, id);
    if (refusal) return id === undefined ? { status: 200, headers: JSON_HEADERS, body: "" } : refusal;
  }

  switch (rpcMethod) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "flair", version: resolveVersion() },
      });

    // Notifications (no id) — acknowledge with 202-ish empty 200; MCP clients send
    // `notifications/initialized` after initialize.
    case "notifications/initialized":
      return { status: 200, headers: JSON_HEADERS, body: "" };

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      return handleToolsList(request, id);

    case "tools/call":
      return handleToolCall(request, id, params);

    default:
      return rpcError(id, -32601, `method not found: ${rpcMethod}`);
  }
}

/**
 * The principal policy before dispatch (tools/call takes it after its scope
 * check): when an active IdP
 * credential maps the token subject to a stored principal the policy refuses,
 * the JSON-RPC refusal, and nothing is dispatched. Read-only: it never
 * provisions. A subject no credential maps, and a mapped principal that is
 * absent, are left to the method. A read that fails is refused.
 */
async function preDispatchRefusal(request: any, id: any): Promise<any | null> {
  const sub = String(request?.mcp?.sub ?? "");
  if (!sub) return null;
  let principalId: string;
  let principal: any;
  try {
    const { mapped } = await scanSubjectCredentials(sub);
    if (!mapped) return null;
    principalId = credentialPrincipalId(mapped)!;
    principal = await readMappedPrincipal(principalId, sub);
  } catch (err) {
    return preDispatchUnavailable(id, sub, err);
  }
  if (principal == null) return null;
  const policy = await requirePrincipalPolicy(principalId, (pid) => (databases as any).flair.Agent.get(pid, {}), { missing: "deny", record: principal, layer: "native-pre-dispatch" });
  if (!policy.ok) return resolutionFailure(id, principalPolicyRpcError(policy.refusal));
  return null;
}

/**
 * tools/list: the tools advertised to this request's caller. The caller is
 * resolved the way handleToolCall resolves it (same sub lookup, same
 * active-principal rule), except that listing never JIT-provisions: for a
 * mapped subject each tool's `tools/list` gate is decided for the agent the
 * call would run as, while an unmapped subject lists with no principal even
 * when JIT provisioning is on (a call by it may provision one), and gets no
 * gated tool. A resolution that fails or is refused is answered with the
 * JSON-RPC error a tools/call of a known tool by the same caller gets, and no
 * list (flair#2760).
 *
 * JIT provisioning is off here: a listing is a read and must not create a
 * principal.
 */
async function handleToolsList(request: any, id: any): Promise<any> {
  const clientId = typeof request?.mcp?.client_id === "string" ? request.mcp.client_id : undefined;
  let agent: ResolvedAgent | null;
  try {
    agent = await resolveAgentFromSub(String(request?.mcp?.sub ?? ""), clientId, false);
  } catch (err) {
    return resolutionFailure(id, err);
  }
  return rpcResult(id, { tools: await listToolDefs(agent) });
}

/**
 * The JSON-RPC error for a caller whose token subject could not be resolved to
 * a principal: a refusal's own code and message, otherwise a generic
 * `unavailable` error. tools/list and tools/call both answer with it.
 */
function resolutionFailure(id: any, err: unknown) {
  if (err instanceof PrincipalRefusedError) {
    return err.rpcCode === -32000 ? resolutionUnavailable(id, err.message) : rpcError(id, err.rpcCode, err.message);
  }
  return resolutionUnavailable(
    id,
    "unavailable: the token subject could not be resolved to a principal, so the call was refused. " +
      "Retry; if this persists, an operator should check the flair server log.",
  );
}

/**
 * tools/call: resolve the token sub → flair Agent, then dispatch to the curated
 * tool. An unresolvable sub is DENIED (not silently run as anonymous or admin).
 */
async function handleToolCall(request: any, id: any, params: any): Promise<any> {
  const toolName = params?.name;
  const args = params?.arguments ?? {};

  const entry = toolName ? TOOLS[toolName] : undefined;
  if (!entry) {
    return rpcError(id, -32602, `unknown tool: ${toolName ?? "(none)"}`);
  }

  // withMCPAuth guarantees request.mcp on success. Defense-in-depth: if it's
  // somehow absent, deny (never run a tool without a verified sub).
  const sub = request?.mcp?.sub;
  if (!sub) {
    return rpcError(id, -32001, "unauthorized: no verified token subject");
  }

  // flair#3076: the token's granted scope must include the scope this tool
  // requires. Checked before the subject is resolved, so a refused call reads
  // no credential and provisions no principal.
  const required = requiredToolScope(toolName);
  if (required === undefined) {
    return rpcError(id, -32602, `unknown tool: ${toolName}`);
  }
  const granted = grantedScopes(request?.mcp?.scope);
  if (!granted.includes(required)) {
    return insufficientScope(id, toolName, required, granted);
  }

  // The principal policy, after the scope check and before the subject is
  // resolved for the call (resolveMapping may provision; this never does).
  const policyRefusal = await preDispatchRefusal(request, id);
  if (policyRefusal) return policyRefusal;

  // flair#718 authorship-provenance, Sherlock's binding refinement: source
  // the authorship stamp from `client_id` (the server-generated
  // `flair_cl_...` machine id — resources/OAuth.ts, an RS256-verified JWT
  // claim, not a secret) — NEVER `client_name` (a free-text label the client
  // supplied at Dynamic Client Registration time and fully controls). Do NOT
  // "helpfully" switch this to `client_name` for a prettier label; that would
  // turn a server-verified, stable id into caller-forgeable data landing in
  // stored provenance. Absent/non-string client_id → omitted, not invented.
  const clientId = typeof request?.mcp?.client_id === "string" ? request.mcp.client_id : undefined;

  // For a call that resolves through an existing credential mapping, the
  // principal's status is read here, on every such call (resolveMapping): a
  // deactivated or missing principal, or one whose status cannot be read, is
  // refused with the actionable error it carries.
  let mapping: SubMapping | null;
  try {
    mapping = await resolveMapping(String(sub), clientId);
  } catch (err) {
    return resolutionFailure(id, err);
  }
  if (!mapping) {
    // Sub verified by the AS but not mapped to a flair Agent, and JIT
    // provisioning is off or not allowed for this caller. Deny — do NOT fall
    // back to anonymous or admin. A failed first-use create is refused with its
    // own -32000 answer above, never resolved here.
    return rpcError(id, -32001, "forbidden: token subject is not a provisioned flair agent");
  }
  const agent = mapping.agent;

  // The tool implementations are written for their declared argument types;
  // a value of another type is refused before the tool runs, and a null
  // optional argument is treated as absent rather than forwarded.
  const argError = checkToolArguments(entry.def.inputSchema, params?.arguments);
  if (argError) return rpcError(id, -32602, `invalid arguments for ${toolName}: ${argError}`);
  const toolArgs = withoutNullArguments(args);

  let result: any;
  try {
    result = await entry.impl(agent, toolArgs);
  } catch (err: any) {
    return rpcError(id, -32000, `tool execution failed: ${err?.message ?? String(err)}`);
  }
  // The tool has run and returned (a tool-level error result included): only
  // now is the mapping credential, a JIT-provisioned one included, marked used.
  // A refused call, rejected arguments, or a tool that throws leave `lastUsedAt`
  // as it was. Best effort: a failed write is ignored and does not change the
  // answer.
  await touchLastUsed(mapping.credential);

  // MCP tools/call result: content blocks. Surface the handler's JSON payload
  // as a text block (structuredContent carries the raw object for programmatic
  // clients). A handler-level error object (from unwrap of a Response) is
  // reported as an MCP tool error (isError) rather than a JSON-RPC error, so
  // the client sees the structured message.
  const text = typeof result === "string" ? result : JSON.stringify(result);
  const isError = !!(result && typeof result === "object" && "error" in result && "status" in result);
  return rpcResult(id, {
    content: [{ type: "text", text }],
    structuredContent: typeof result === "object" ? result : { value: result },
    isError,
  });
}

/**
 * flair#3076: the answer to a tools/call whose token does not grant the tool's
 * scope. HTTP 403 with a Bearer `insufficient_scope` challenge whose `scope` is
 * challengeScope(), and a JSON-RPC error naming the tool and the scope it
 * requires.
 */
function insufficientScope(id: any, tool: string, required: McpToolScope, granted: readonly string[]) {
  return {
    status: 403,
    headers: {
      ...JSON_HEADERS,
      "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${challengeScope(granted, required)}"`,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "WWW-Authenticate",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      error: {
        code: -32001,
        message:
          `insufficient_scope: ${tool} requires the '${required}' scope, which this access token does not grant. ` +
          "Obtain a token that grants it; the WWW-Authenticate header names the scopes to request.",
      },
    }),
  };
}

/**
 * Mark the mapping credential used, once a tool has run (best-effort). The
 * update writes `lastUsedAt` alone, as a field-level patch from an internal
 * context (no request, no user), and is skipped when a read just before it
 * finds no stored credential row.
 */
async function touchLastUsed(credential: any | null): Promise<void> {
  const credentialId = credential?.id;
  if (credentialId == null) return;
  try {
    const Credential = (databases as any).flair.Credential;
    if ((await Credential.get(credentialId, {})) == null) return;
    await Credential.patch(credentialId, { lastUsedAt: new Date().toISOString() }, {});
  } catch { /* non-fatal: a failure here does not change the call's answer */ }
}
