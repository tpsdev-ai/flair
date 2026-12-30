/**
 * federation.ts — `flair federation` command group (flair#1620 / epic #1618).
 *
 * Extracted from src/cli.ts with ZERO behavior change. This file owns the
 * group's commander registration, action handlers, and group-specific
 * inline helpers (crypto/sign, status-fetch sentences, pair token parse,
 * sync/watch, prune duration). Shared CLI helpers (api, resolveTarget,
 * credential flags, …) stay in cli.ts and are bound before register().
 *
 * Compiled with the rest of src/ under tsconfig.check.src.json (strict).
 * Do not import src/cli.ts from here — that would cycle and pull the
 * non-strict entry into the strict check.
 */
import { encodeRecordId } from "../lib/record-id-path.js";
import { forgetCommandInstanceGuards, InstanceGuardRefusal } from "../lib/guarded-instance-fetch.js";
import { instanceOpsFetcher } from "../lib/instance-credential-send.js";
import { normalizeHubUrl } from "../lib/hub-url.js";
import { typedPort } from "../lib/typed-port.js";
import { FETCH_WAIT_LIMIT_MS, sendFetch } from "../lib/long-request.js";
import { PEER_STATUS, isPeerMemberStatus } from "../lib/peer-status.js";
import { protoSafeRecord } from "../lib/proto-safe-record.js";
import { Command } from "commander";
import nacl from "tweetnacl";
import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { keystore, keyPath as keystoreKeyPath } from "../keystore.js";
import * as render from "../render.js";
import { runFederationVerify } from "../federation-verify.js";
import { resolveHubPeerIdentity } from "../lib/federation-pair-identity.js";
import { redactTokenMessage } from "../lib/redact-token-id.js";
import { formatPeerReadError } from "../lib/peer-read-error.js";
import {
  FEDERATION_INSTANCE_PATH,
  PAIR_INITIATOR_FIX_COMMAND,
  PAIR_INITIATOR_ROLE,
  rewriteFederationPairHubAccessError,
  rewriteFederationPairLocalAccessError,
} from "../lib/federation-pair-access.js";
import {
  adminPassSource,
  ApiHttpError,
  apiErrorRawBody,
  defaultAdminPassPath,
  envAdminPass,
  isLocalBase,
  resolveAdminUser,
  addAdminPassOptions,
  applyAdminPassFile,
  ApiRequestOutcomeUnknown,
} from "../lib/auth-resolve.js";
import { DEFAULT_INTERVAL_SECONDS as FEDERATION_SYNC_DEFAULT_INTERVAL } from "../federation/scheduler.js";
import { FEDERATION_MEMORY_SELECT } from "../lib/federation-memory-attributes.js";
import { retryEntryKey } from "../lib/federation-retry-row.js";
import {
  MEMORY_RETRY_REASONS,
  dueRetryRows,
  retryOfferProblem,
  retryRowConfirmation,
  retryRowForAttempt,
  retryRowForRefusal,
  retryRowMalformedness,
  terminalRetryRow,
  type RetryQueueRow,
  type RetryRowMalformedness,
} from "../lib/federation-retry-queue.js";
import {
  presenceCursorMs,
  presenceSendEnabled,
  presenceWatermarkMs,
  presenceWireRecord,
  PRESENCE_SEND_FUTURE_ALLOWANCE_MS,
  PRESENCE_SEND_OVERLAP_MS,
  PRESENCE_SEND_RECEIVE_DISABLED_SKIP_REASON,
  PRESENCE_SEND_RETRYABLE_SKIP_REASONS,
  selectPresenceRowsToSend,
} from "../federation/presence-send.js";
import {
  decideInstancePrune,
  formatInstanceRow,
  INSTANCE_ROW_PRUNE_REMEDY,
  opsPost,
  prunePeerWarningLines,
  readInstanceRows,
  pruneInstanceRows,
  writeConfirmed,
  type InstanceIdentityRow,
  type InstancePruneDecision,
  type OpsEndpoint,
} from "../lib/instance-identity-row.js";

export type FederationCli = {
  api: (...args: any[]) => Promise<any>;
  resolveTarget: (opts: { target?: string; port?: string | number }) => string | undefined;
  resolveBaseUrl: (opts: { target?: string; url?: string; port?: string | number }) => string;
  resolveEffectiveOpsUrl: (opts: { target?: string; port?: string | number; opsTarget?: string; opsPort?: string | number }) => string | undefined;
  resolveOpsPort: (opts: { opsPort?: string | number; port?: string | number }) => number;
  addSharedCredentialOptions: (cmd: Command) => Command;
  addSharedIdentityOption: (cmd: Command) => Command;
  shouldShowInlineSecretWarning: (
    optValue: string | undefined,
    fromEnv: boolean,
    secretFlagNames: Set<string>,
    flagName: string,
  ) => boolean;
  requireFlairPairInitiatorRole: (send: (body: Record<string, unknown>) => Promise<any>) => Promise<void>;
  reconcileFederationInstanceViaOpsApi: (...args: any[]) => Promise<unknown>;
};

let cli: FederationCli;

/** Bind shared CLI helpers. cli.ts calls this immediately before register(program). */
export function bindCli(fns: FederationCli): void {
  cli = fns;
}

function api(...args: any[]): Promise<any> {
  return cli.api(...args);
}
function resolveTarget(opts: { target?: string; port?: string | number }): string | undefined {
  return cli.resolveTarget(opts);
}
function resolveBaseUrl(opts: { target?: string; url?: string; port?: string | number }): string {
  return cli.resolveBaseUrl(opts);
}
function resolveEffectiveOpsUrl(opts: { target?: string; port?: string | number; opsTarget?: string; opsPort?: string | number }): string | undefined {
  return cli.resolveEffectiveOpsUrl(opts);
}
function resolveOpsPort(opts: { opsPort?: string | number; port?: string | number }): number {
  return cli.resolveOpsPort(opts);
}

/** `federation token` / `federation pair` credential flags (flair#1873).
 *  The flag/help strings live in auth-resolve.ts next to the resolver, shared
 *  with every sibling command's credential options (flair#1910). */

/**
 * `federation token`/`pair`'s admin password: an explicit `--admin-pass-file`
 * or `--admin-pass` was already applied to `opts.adminPass` by
 * addAdminPassOptions' preAction hook (which also refuses both at once); the
 * environment is the fallback. Never prints the value.
 */
function resolveFederationAdminPass(
  opts: { adminPass?: string },
  envPass: string | undefined,
): string {
  const pass = opts.adminPass ?? envPass ?? "";
  if (pass) opts.adminPass = pass;
  return pass;
}

/** A fetch to this instance's operations API that carries the admin credential itself. */
export type FederationOpsFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The fetch a federation command sends `adminPass` to its ops endpoint with
 * (flair#3232): through this command's credential guard for the HTTP endpoint
 * `opts` names (resolveBaseUrl) and `opsEndpoint`. The guard refuses an
 * ambient password (FLAIR_ADMIN_PASS, HDB_ADMIN_PASSWORD) for a non-loopback
 * endpoint, and a loopback one it cannot prove is this instance, before any
 * request; the refusal is thrown with nothing sent.
 */
function federationOpsFetcher(
  opts: { target?: string; url?: string; port?: string | number; adminUser?: string },
  opsEndpoint: string,
  adminPass: string,
): FederationOpsFetch {
  return instanceOpsFetcher(
    { httpUrl: resolveBaseUrl(opts).replace(/\/$/, ""), opsUrl: opsEndpoint },
    { scheme: "basic", user: resolveAdminUser(opts.adminUser), secret: adminPass, source: adminPassSource(adminPass) },
  );
}
function addSharedCredentialOptions(cmd: Command): Command {
  return cli.addSharedCredentialOptions(cmd);
}
function addSharedIdentityOption(cmd: Command): Command {
  return cli.addSharedIdentityOption(cmd);
}
function shouldShowInlineSecretWarning(
  optValue: string | undefined,
  fromEnv: boolean,
  secretFlagNames: Set<string>,
  flagName: string,
): boolean {
  return cli.shouldShowInlineSecretWarning(optValue, fromEnv, secretFlagNames, flagName);
}

/**
 * Apply the admin-password pair inherited by `federation sync status` and
 * `federation sync disable`. The parent (`flair federation sync`) declares the
 * pair, so commander stores the values there.
 * Resolve an explicitly supplied pair before the action body runs and store the
 * password on the leaf, where `status` reads it for its request. `enable`
 * stores the path only and does not call this.
 */
function applyInheritedAdminPass(actionCommand: Command): void {
  const inherited = actionCommand.parent?.opts() as
    | { adminPass?: string; adminPassFile?: string }
    | undefined;
  if (!inherited) return;
  if (inherited.adminPass === undefined && inherited.adminPassFile === undefined) return;
  const opts = { adminPass: inherited.adminPass, adminPassFile: inherited.adminPassFile };
  applyAdminPassFile(opts);
  actionCommand.setOptionValue("adminPass", opts.adminPass);
  actionCommand.setOptionValue("adminPassFile", opts.adminPassFile);
}

// Federation crypto helpers — inlined to avoid cross-boundary imports from
// src/ into resources/, which don't survive npm packaging (see also
// resources/federation-crypto.ts; the two must stay in sync).
function sortKeys(val: unknown): unknown {
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(sortKeys);
  const src = val as Record<string, unknown>;
  // Shared null-prototype copy: an own `__proto__` key is kept in the signing
  // input rather than silently dropped (flair#2235).
  return protoSafeRecord(src, { keys: Object.keys(src).sort(), map: sortKeys });
}
function canonicalize(obj: unknown): string {
  return JSON.stringify(sortKeys(obj));
}
function signBody(body: Record<string, any>, secretKey: Uint8Array): string {
  const message = new TextEncoder().encode(canonicalize(body));
  const sig = nacl.sign.detached(message, secretKey);
  return Buffer.from(sig).toString("base64url");
}

// Per-record principalId (federation-edge-hardening slice 3a / flair#1416).
// Sourced from the write-time provenance stamp (memory-provenance slice 1,
// Memory.ts's buildProvenance) when present. `provenance` is persisted as
// a JSON STRING (not an object), so it must be parsed — a raw
// `row.provenance?.verified?.agentId` would silently always be undefined.
// Soul/Agent/Relationship rows never carry a provenance stamp today, so
// this is a no-op for them (those tables are not principal-owning).
//
// As of v:2 this value is IN the signed payload. The receiver validates
// it against data.agentId for Memory (PRINCIPAL_OWNING_TABLES); it is
// no longer informational-only. Credential.principalId is an unrelated
// owner field — do not grep that path when changing this one.
//
// S2 COMMENT-PIN (Kern P2-5, flair#1521): Message is principal-owning by `from`
// (PRINCIPAL_OWNER_FIELD in federation-classify.ts) but its rows carry NO
// `provenance` stamp, so principalIdFromRow returns undefined for them → a v:2
// Message push would omit `principalId` → the receiver's v≥2
// checkPrincipalEntitlement skips EVERY Message as `principal_mismatch` (a
// 100%-skip sync, not a migration). S1 does not push Message (receive-only —
// the spoke push list below is a separate hardcoded set), so this is inert
// today; the S2 pusher MUST stamp `principalId = row.from` for Message here
// (a per-table owner-aware derivation, not `provenance.verified.agentId`).
function principalIdFromRow(row: any): string | undefined {
  if (typeof row?.provenance !== "string" || row.provenance.length === 0) return undefined;
  try {
    return JSON.parse(row.provenance)?.verified?.agentId ?? undefined;
  } catch {
    return undefined;
  }
}

// Federation push private-visibility filter — inlined for the SAME reason as
// the crypto helpers above (see comment there; also resources/memory-
// visibility.ts, the canonical definition; the two must stay in sync).
//
// federation-edge-hardening slice 2 (the office-visibility read leak: one rule, one place): the
// push side of federation sync (runFederationSyncOnce below) must exclude
// `private` Memory rows from what gets sent to peers, using the EXACT same
// "not private" semantics as resources/memory-read-scope.ts's resolveReadScope()
// — a record with NO visibility field (legacy, pre-dates the field) is NOT
// private and must keep syncing exactly as before. Only `visibility ===
// "private"` is excluded; null/undefined/"shared"/anything else is included.
const FEDERATION_PRIVATE_VISIBILITY = "private";
function isFederationPrivateVisibility(visibility: string | null | undefined): boolean {
  return visibility === FEDERATION_PRIVATE_VISIBILITY;
}

/** The exact refusal sentence when nothing has reached the hub yet. */
const NOTHING_SENT_TO_HUB = "Nothing was sent to the hub; the pairing token is still valid.";
/** The post-hub failure sentence: the token is already spent. */
const PAIR_TOKEN_CONSUMED =
  "The pairing token has been consumed; mint a new one with 'flair federation token' on the hub and re-run pair.";
/** A rejected hub fetch may or may not have reached the hub, so be uncertain. */
const PAIR_TOKEN_MAYBE_CONSUMED =
  "The request may not have reached the hub; verify the pairing token there before re-minting one with 'flair federation token'.";

/**
 * Strip any userinfo (user:password) and query string from a URL before printing
 * it. An --ops-target like https://user:pass@host/?token=... must never put the
 * credential or the query token on stderr. If parsing fails, none of the
 * caller-controlled text is safe to classify, so print a fixed placeholder.
 */
export function redactUrl(u: string): string {
  try {
    const url = new URL(u);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "<unparseable URL>";
  }
}

/**
 * A fetch error's code or name — NEVER its message. Under Node a rejected
 * fetch to a user-supplied URL can carry the full URL (credentials included)
 * in err.message, so the message must never reach an error line.
 */
export function fetchErrorLabel(err: unknown): string {
  // Node's fetch wraps the OS error: the useful code (ECONNREFUSED, ENOTFOUND,
  // …) is on err.cause.code, so prefer it over the wrapper's code/name.
  const e = err as { code?: unknown; name?: unknown; cause?: { code?: unknown } };
  const causeCode = typeof e?.cause?.code === "string" && e.cause.code ? e.cause.code : undefined;
  const code = typeof e?.code === "string" && e.code ? e.code : undefined;
  const name = typeof e?.name === "string" && e.name ? e.name : undefined;
  return causeCode ?? code ?? name ?? "request failed";
}

/** Strip any userinfo from URLs embedded in a message before printing it. */
function redactMessage(text: string): string {
  return text.replace(/\/\/[^/@\s]+@/g, "//");
}

/**
 * Make the hub ready to pair, before `flair federation token` writes a token:
 * the role its bootstrap user holds, the identity row the hub answers a pairing with
 * (the server creates it on `GET /FederationInstance`), and that row's role `hub`, which
 * the cleanup of pairing users reads. What is already there is not written again.
 * Throws one error naming what is missing, where, and what to do.
 */
async function makeHubReadyToPair(opts: any, opsEndpoint: string, opsFetch: FederationOpsFetch, adminPass: string): Promise<void> {
  const baseUrl = resolveBaseUrl(opts).replace(/\/$/, "");
  const ops = { opsUrl: opsEndpoint, fetchImpl: opsFetch as typeof fetch };
  let [what, where] = [`the role ${PAIR_INITIATOR_ROLE}`, opsEndpoint];
  try {
    await cli.requireFlairPairInitiatorRole((body) => opsPost(ops, body, String(body.operation)));
    [what, where] = ["its identity", `${baseUrl}${FEDERATION_INSTANCE_PATH}`];
    const identity = await api("GET", FEDERATION_INSTANCE_PATH, undefined, {
      baseUrl, opsUrl: opsEndpoint, explicitAdminPass: adminPass, adminUser: opts.adminUser,
    });
    if (!identity?.id || !identity?.publicKey) throw new Error("the answer names no id and public key");
    [what, where] = ["its role as a hub", opsEndpoint];
    // The writer below creates a missing row: two different instances must stop here, or one gets the other's identity.
    if (!(await readInstanceRows(ops)).some((row) => row.id === identity.id)) {
      throw new Error(`it has no identity row ${identity.id}, which ${redactUrl(baseUrl)} answered with. Pass both --target and --ops-target, for the same hub`);
    }
    await cli.reconcileFederationInstanceViaOpsApi(opsEndpoint, { instanceId: identity.id, publicKey: identity.publicKey },
      resolveAdminUser(opts.adminUser), undefined /* opsFetch adds it */, { fetchImpl: ops.fetchImpl, command: PAIR_INITIATOR_FIX_COMMAND });
  } catch (err: any) {
    if (err instanceof InstanceGuardRefusal) throw err;
    const fetchShaped = ["TypeError", "AbortError", "TimeoutError"].includes(err?.name);
    const why = fetchShaped ? fetchErrorLabel(err) : redactMessage(String(err?.message ?? err));
    const prune = why.includes("multiple_instance_rows") ? `; keep one row with ${INSTANCE_ROW_PRUNE_REMEDY}` : "";
    throw new Error(`this hub is not ready to pair: ${what} is not confirmed at ${redactUrl(where)}: ${why}${prune}. No token was written. ` +
      `Once that is fixed, run \`${PAIR_INITIATOR_FIX_COMMAND}\` again with the hub's admin credential.`);
  }
}

/**
 * The one line `flair federation token` prints about its PairingToken rollback.
 *
 * A rollback is only real if Harper CONFIRMS the delete. A `delete` answers 200
 * even when it removes nothing, naming what it removed in `deleted_hashes` and a
 * record it did NOT remove in `skipped_hashes`; a body that names no ids at all
 * is also not a confirmation. One rule, shared with the identity-row writes and
 * the cleanup sweep — `writeConfirmed` (flair#1899). A confirmed rollback is
 * reported as such; anything else is reported as a FAILED rollback that names
 * the token by its 8-character prefix only.
 */
export function pairingTokenRollbackLine(result: unknown, tokenId: string): string {
  const prefix = tokenId.slice(0, 8);
  if (writeConfirmed(result, "deleted_hashes", tokenId)) {
    // Only the delete is claimed. A LOST add_user response does not establish
    // that the user was not created, so the line says nothing about it.
    return `Rolled back pairing token ${prefix}…: Harper confirmed it was deleted.`;
  }
  const body = (result ?? {}) as Record<string, unknown>;
  const why =
    body.error !== undefined && body.error !== null
      ? `Harper reported: ${redactTokenMessage(String(body.error), [tokenId])}`
      : Array.isArray(body.skipped_hashes) && body.skipped_hashes.map(String).includes(tokenId)
        ? "Harper named it in skipped_hashes"
        : "Harper's result did not name it as deleted";
  // An unconfirmed delete is NOT proof the row survived: the response may have
  // been lost. Report what is known (the delete is unconfirmed), not the state
  // we cannot see.
  return (
    `Pairing token rollback FAILED: Harper did not confirm that token ${prefix}… was deleted — ${why}. ` +
    `A lost response does not mean the row survived; check the PairingToken table.`
  );
}

/**
 * Delete the PairingToken a failed `flair federation token` persisted, and
 * return the one-line outcome for the caller to print.
 *
 * Never throws: the caller is already failing, and its ORIGINAL error is what
 * must reach the exit code, so a rollback that itself fails is reported, not
 * raised. Sends `hash_values` (a list) — the field Harper's delete schema
 * REQUIRES; the singular `hash_value` is refused with a 400, which left the
 * token in the table so it outlived the user it was minted for (flair#1895).
 */
export async function rollbackPairingToken(
  opsEndpoint: string,
  opsFetch: FederationOpsFetch,
  tokenId: string,
): Promise<string> {
  try {
    const res = await opsFetch(`${opsEndpoint}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operation: "delete",
        database: "flair",
        table: "PairingToken",
        hash_values: [tokenId],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await res.json().catch(() => null);
    return pairingTokenRollbackLine(result, tokenId);
  } catch (err: any) {
    return pairingTokenRollbackLine({ error: String(err?.message ?? err) }, tokenId);
  }
}

/**
 * Whether a Harper permission object can WRITE the Peer table: a super_user, or
 * an explicit flair.Peer insert+update grant. A restrictive `operations`
 * allowlist additionally gates the operation itself, so `upsert` must be
 * permitted for any Peer write to reach the table. A read-only credential can
 * search but not upsert, so the preflight must check this, not readability.
 */
export function canWritePeerPermission(permission: any): boolean {
  if (permission?.super_user === true) return true;
  const operations = permission?.operations;
  if (Array.isArray(operations) && !operations.includes("upsert") && !operations.includes("standard_user")) {
    return false;
  }
  const peer = permission?.flair?.tables?.Peer;
  return peer?.insert === true && peer?.update === true;
}

async function loadInstanceSecretKey(instanceId: string, opts: { adminPass?: string; adminUser?: string; opsPort?: string | number; port?: string | number; target?: string; opsTarget?: string }): Promise<Uint8Array> {
  // Try keystore first
  const seed = keystore.getPrivateKeySeed(instanceId);
  if (seed) {
    return nacl.sign.keyPair.fromSeed(seed).secretKey;
  }

  // Fallback: check DB for legacy _keySeed. Use the SAME three-source
  // credential and the SAME resolved ops endpoint as the pair preflight, so a
  // legacy-key spoke cannot pass preflight and then fail here for a different
  // endpoint or a credential the fallback would not send.
  const opsEndpoint = resolveEffectiveOpsUrl(opts) ?? `http://127.0.0.1:${resolveOpsPort(opts)}`;
  const adminPass: string = opts.adminPass ?? envAdminPass() ?? "";
  const res = await federationOpsFetcher(opts, opsEndpoint, adminPass)(`${opsEndpoint}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation: "search_by_value", schema: "flair", table: "Instance", search_attribute: "id", search_type: "equals", search_value: instanceId, get_attributes: ["*"] }),
  });
  if (res.ok) {
    const rows = await res.json() as any[];
    if (rows[0]?._keySeed) {
      const seedFromDb = Buffer.from(rows[0]._keySeed, "base64url");
      // Migrate to keystore
      keystore.setPrivateKeySeed(instanceId, new Uint8Array(seedFromDb));
      return nacl.sign.keyPair.fromSeed(new Uint8Array(seedFromDb)).secretKey;
    }
  }

  // flair#1233: the old advice here — "Re-run 'flair federation status' to
  // regenerate" — was impossible: the server's create branch only fires when
  // NO Instance row exists, so a re-run can never regenerate a key for an
  // existing identity. Name the real remedy instead.
  throw new Error(
    `No usable private key for instance ${instanceId}. Expected keystore file: ${keystoreKeyPath(instanceId)} ` +
    `(no legacy _keySeed in the Instance table either). Restore that key file from a backup of ~/.flair/keys ` +
    `(and FLAIR_KEY_PASSPHRASE, if one was set when it was written), or re-key this instance: delete its ` +
    `Instance row and re-pair to mint a fresh identity.`,
  );
}

/**
 * Sign a request body and return a new body with the signature field added.
 */
export function signRequestBody(body: Record<string, any>, secretKey: Uint8Array): Record<string, any> {
  // Fresh signing with anti-replay: embeds _ts and _nonce before signing.
  // Equivalent to federation-crypto.ts signBodyFresh — duplicated here because
  // the CLI module has its own local signBody for dependency isolation.
  const freshBody = {
    ...body,
    _ts: Date.now(),
    _nonce: Buffer.from(nacl.randomBytes(16)).toString("base64url"),
  };
  const sig = signBody(freshBody, secretKey);
  return { ...freshBody, signature: sig };
}

// Alias: signBodyFresh for clarity at call sites
const signBodyFresh = signRequestBody;

/**
 * Persist last-contact on the local Peer row after confirmed hub contact.
 *
 * Callers must invoke this only after a successful FederationSync response (sendBatch or the
 * no-change liveness ping). lastSyncAt is the value HealthDetail counts as
 * `connected` (flair#1499 / flair#1146) AND the spoke's OUTBOUND sync cursor
 * (`federation sync` re-sends from it) — so a frozen value re-sends from the
 * frozen point forever and goes stale on the hub dashboard.
 *
 * SEMANTICS (flair#1835): `connected` means RECENT CONTACT. It does not mean a
 * verified hub identity or pull readiness. Inbound federation separately
 * verifies the pinned key (resources/Federation.ts post — verifyBodySignatureFresh),
 * so a keyless row reading `connected` is correct under that definition. The
 * missing key is repaired by #1837, not here.
 *
 * WHY A FIELD-ONLY UPDATE (flair#1835, was flair#1146): the 0.55.0 write was a
 * read + FULL-row upsert gated on `isCompletePeerRow` (id + non-empty
 * `publicKey`). A legacy pairing's local hub row has `publicKey: ""`, so the
 * gate refused on every poll and the cursor froze. The read + full upsert also
 * races: a key repair or a revocation written between the read and the upsert
 * is reverted, and a row deleted in that window is recreated. The field-only
 * `update` carries only {id, lastSyncAt, updatedAt}, so it cannot revert
 * `publicKey`/`status`, and it never inserts.
 *
 * HTTP 200 is NOT success: an update that matched no row (deleted or missing)
 * is a REFUSAL, never an insert. Harper reports which ids matched in
 * `update_hashes`; we require ours there.
 */
export async function persistLocalPeerLastSyncAt(args: {
  opsEndpoint: string;
  /** Carries the admin credential itself (federationOpsFetcher). */
  opsFetch: FederationOpsFetch;
  peerId: string;
  lastSyncAt: string;
}): Promise<{ ok: boolean; status: number; error?: string }> {
  const headers = { "Content-Type": "application/json" };
  const updateRes = await args.opsFetch(`${args.opsEndpoint}/`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      operation: "update",
      database: "flair",
      table: "Peer",
      records: [{ id: args.peerId, lastSyncAt: args.lastSyncAt, updatedAt: args.lastSyncAt }],
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!updateRes.ok) {
    const txt = await updateRes.text().catch(() => "");
    return { ok: false, status: updateRes.status, error: txt.slice(0, 200) };
  }
  // The result check — HTTP 200 alone is not success. A miss (deleted/missing
  // row) is reported in skipped_hashes with an empty update_hashes; refuse and
  // never insert.
  const parsed = (await updateRes.json().catch(() => null)) as { update_hashes?: unknown } | null;
  const matched = !!parsed && Array.isArray(parsed.update_hashes) && parsed.update_hashes.includes(args.peerId);
  if (!matched) {
    return {
      ok: false,
      status: updateRes.status,
      error:
        `Peer row ${args.peerId} was not matched by the cursor update (deleted or missing) — ` +
        `the sync cursor stays frozen; re-pair the hub. Not inserting a Peer row.`,
    };
  }
  return { ok: true, status: updateRes.status };
}

/**
 * Attempt the Presence watermark update after contact. Presence has no `updatedAt`, so
 * the row cursor over `lastHeartbeatAt` / `activityUpdatedAt` is compared against
 * this field instead of `lastSyncAt`.
 *
 * Same shape and same result contract as {@link persistLocalPeerLastSyncAt}: a
 * field-only `update` carrying `{id, presenceLastSyncAt, updatedAt}`, so it
 * cannot revert `publicKey`/`status` or re-create a deleted row, and HTTP 200 is
 * not success — the id must appear in `update_hashes`; otherwise the update is
 * unconfirmed (a committed update with an unreadable response also reads as
 * unconfirmed), unless Harper explicitly reports a miss.
 * Callers invoke it only after contact — a confirmed batch, or a successful
 * liveness ping on a no-change pass.
 */
export async function persistLocalPeerPresenceSyncAt(args: {
  opsEndpoint: string;
  /** Carries the admin credential itself (federationOpsFetcher). */
  opsFetch: FederationOpsFetch;
  peerId: string;
  presenceLastSyncAt: string;
}): Promise<{ ok: boolean; status: number; error?: string }> {
  const headers = { "Content-Type": "application/json" };
  const updateRes = await args.opsFetch(`${args.opsEndpoint}/`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      operation: "update",
      database: "flair",
      table: "Peer",
      records: [{ id: args.peerId, presenceLastSyncAt: args.presenceLastSyncAt, updatedAt: args.presenceLastSyncAt }],
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!updateRes.ok) {
    const txt = await updateRes.text().catch(() => "");
    return { ok: false, status: updateRes.status, error: txt.slice(0, 200) };
  }
  const parsed = (await updateRes.json().catch(() => null)) as { update_hashes?: unknown } | null;
  const matched = !!parsed && Array.isArray(parsed.update_hashes) && parsed.update_hashes.includes(args.peerId);
  if (!matched) {
    return {
      ok: false,
      status: updateRes.status,
      error: `Presence watermark update for Peer ${args.peerId} was not confirmed.`,
    };
  }
  return { ok: true, status: updateRes.status };
}

/**
 * The most recent CONTACT with any peer (max of peer.lastSyncAt), or null.
 *
 * Contact, not merge: a sync that reaches the peer and legitimately has
 * nothing to send still proves the driver ran. This is half of what lets
 * `federation status` tell "nothing is driving sync" apart from "sync is
 * running, the peer is unreachable" (flair#922) — the other half is whether
 * the service manager has a driver loaded.
 *
 * Returns `lastSyncAt: null` when the read succeeded and no peer has synced,
 * and `error` when the peer list could not be read. A driver verdict is a
 * diagnostic aid; it must never be the reason `federation sync status` fails.
 */
async function latestPeerContact(opts: { target?: string; port?: string | number; adminPass?: string; adminUser?: string }): Promise<{ lastSyncAt: string | null; error: Error | null }> {
  try {
    const target = resolveTarget(opts);
    const baseUrl = target ? target.replace(/\/$/, "") : undefined;
    const requestOptions: { baseUrl?: string; explicitAdminPass?: string; adminUser?: string } = {};
    if (baseUrl) requestOptions.baseUrl = baseUrl;
    if (opts.adminPass) requestOptions.explicitAdminPass = opts.adminPass;
    if (opts.adminUser) requestOptions.adminUser = opts.adminUser;
    const { peers } = await api(
      "GET",
      "/FederationPeers",
      undefined,
      Object.keys(requestOptions).length ? requestOptions : undefined,
    );
    let best: number | null = null;
    for (const p of peers ?? []) {
      if (!p?.lastSyncAt) continue;
      const t = Date.parse(p.lastSyncAt);
      if (Number.isFinite(t) && (best === null || t > best)) best = t;
    }
    return { lastSyncAt: best === null ? null : new Date(best).toISOString(), error: null };
  } catch (err) {
    return { lastSyncAt: null, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

/**
 * True when the CLI is pointed at the instance running on THIS machine.
 *
 * The scheduler check is inherently local — launchctl/systemctl only know
 * about jobs on the host the CLI is running on. Reporting "no driver" while
 * `--target` points at someone else's hub would be a confident claim about a
 * machine we cannot see, so the driver block is suppressed for remote targets.
 */
function driverCheckAppliesTo(opts: { target?: string; port?: string | number }): boolean {
  const target = resolveTarget(opts);
  return !target || isLocalBase(target.replace(/\/$/, ""));
}

/**
 * flair#1108: a bare undici/Node "fetch failed" names neither the URL
 * that was probed nor the knob that would change it. These helpers are
 * the operator-facing sentence and the setting that produced (or would
 * change) that URL. Pure so the contract can be unit-tested without
 * driving process.exit.
 */
export function federationStatusUrlSetting(opts: { target?: string; port?: string | number }): string {
  if (opts.target) return "--target";
  if (typedPort(opts) !== null) return "--port";
  if (process.env.FLAIR_TARGET) return "FLAIR_TARGET";
  if (process.env.FLAIR_URL) return "FLAIR_URL";
  return "FLAIR_URL or --port";
}

export function describeFederationStatusFetchFailed(url: string, setting: string): string {
  return `fetch failed against ${url} (set ${setting})`;
}

/** True for a connect-level failure (no HTTP status): Node's undici
 *  `TypeError: fetch failed`, Bun's `Unable to connect…`, or a cause
 *  carrying a connect/DNS errno. Auth and HTTP errors stay out. */
export function isFederationStatusConnectFailure(err: unknown): boolean {
  // Every ApiHttpError is excluded: the ones sendJsonRequest raises are built
  // only after a response arrived, so that connection did not fail, whatever
  // the body says (flair#2764).
  if (err instanceof ApiHttpError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (/\bfetch failed\b/i.test(msg)) return true;
  if (/unable to connect/i.test(msg)) return true;
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  const code = cause && typeof cause === "object" && cause && "code" in cause
    ? String((cause as { code?: unknown }).code)
    : "";
  return /^(ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH)$/.test(code);
}

export function rewriteFederationStatusFetchFailed(err: unknown, url: string, setting: string): unknown {
  if (!isFederationStatusConnectFailure(err)) return err;
  const next = new Error(describeFederationStatusFetchFailed(url, setting));
  if (err && typeof err === "object" && "status" in err) {
    (next as { status?: unknown }).status = (err as { status?: unknown }).status;
  }
  return next;
}

/**
 * Auth-shaped vs connect-level for `federation status`. A rewritten
 * fetch-failed sentence embeds the probed URL; that URL can contain a
 * whole-token `401` (e.g. `--port 401`). The old `message.includes("401")`
 * check then printed the credential remedy and hid the URL+setting this
 * change exists to surface (Bugbot on flair#1108).
 */
export function isFederationStatusAuthFailure(err: unknown): boolean {
  if (!err) return false;
  if (isFederationStatusConnectFailure(err)) return false;
  if (typeof err === "object" && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (status === 401 || status === 403) return true;
  }
  const m = apiErrorRawBody(err) || (err instanceof Error
    ? err.message
    : String(typeof err === "object" && err && "message" in err
      ? (err as { message?: unknown }).message ?? err
      : err));
  return m.includes("missing_or_invalid_authorization") || /(?:^|\D)401(?:\D|$)/.test(m);
}

/**
 * Whether to print the "set one of: FLAIR_AGENT_ID / FLAIR_ADMIN_PASS /
 * FLAIR_TOKEN" block. Narrower than `isFederationStatusAuthFailure`: a
 * 403 with credentials already sent (wrong password) is fatal, but the
 * server's own body is the honest message — the credential-list remedy
 * is for missing/invalid auth (401), not a rejected password (flair#634).
 */
export function isFederationStatusAuthRemedy(err: unknown): boolean {
  if (!err || isFederationStatusConnectFailure(err)) return false;
  if (typeof err === "object" && "status" in err && (err as { status?: unknown }).status === 401) {
    return true;
  }
  const m = apiErrorRawBody(err) || (err instanceof Error
    ? err.message
    : String(typeof err === "object" && err && "message" in err
      ? (err as { message?: unknown }).message ?? err
      : err));
  return m.includes("missing_or_invalid_authorization") || /(?:^|\D)401(?:\D|$)/.test(m);
}

/** Parse a JSON triple file for --token-from.
 *  Expected shape: { "token": "...", "user": "pair-bootstrap-<id>", "password": "...", "expiresAt": "<ISO>" }
 *  Returns the triple on success. Validation failures exit(1).
 */
export function parseTokenFromFile(filePath: string): {
  token: string; user: string; password: string; expiresAt: string;
} {
  let raw: string;
  if (filePath === "-") {
    raw = readFileSync("/dev/stdin", "utf-8");
  } else {
    if (!existsSync(filePath)) {
      console.error(`Error: --token-from file not found: ${filePath}`);
      process.exit(1);
    }
    raw = readFileSync(filePath, "utf-8");
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(`Error: --token-from file is not valid JSON: ${filePath}`);
    process.exit(1);
  }

  // Validate all four fields present and non-empty
  const required = ["token", "user", "password", "expiresAt"] as const;
  for (const field of required) {
    if (!parsed[field] || typeof parsed[field] !== "string" || parsed[field].trim() === "") {
      console.error(`Error: --token-from JSON is missing or has empty required field "${field}"`);
      process.exit(1);
    }
  }

  // Validate expiresAt is a parseable date and is in the future
  const expiry = new Date(parsed.expiresAt);
  if (isNaN(expiry.getTime())) {
    console.error(`Error: --token-from JSON has invalid expiresAt date: "${parsed.expiresAt}"`);
    process.exit(1);
  }
  const now = new Date();
  if (expiry <= now) {
    console.error(`Error: --token-from JSON has expired token (expiresAt: ${parsed.expiresAt})`);
    process.exit(1);
  }
  const fiveMin = 5 * 60 * 1000;
  if (expiry.getTime() - now.getTime() < fiveMin) {
    console.error(`warning: pairing token expires in less than 5 minutes (expiresAt: ${parsed.expiresAt})`);
  }

  return {
    token: parsed.token.trim(),
    user: parsed.user.trim(),
    password: parsed.password.trim(),
    expiresAt: parsed.expiresAt.trim(),
  };
}

/**
 * The counts of one FederationSync batch response, or null when they are not
 * counts (flair#2455 rev 2.1 N2).
 *
 * The response body is receiver-authored. Its `merged` and `skipped` reach the
 * sender's success log and the watch loop's line, so each must be an integer
 * from 0 to the number of records in the batch it answers; anything else
 * (text, a fraction, a negative, a count larger than the batch, a missing
 * field) makes the whole response invalid. Their sum must also be at most the
 * batch size: a receiver cannot report more outcomes than records it was
 * offered. The bound is "at most", not "equal", because older receivers send
 * counts without refusal lists and indeterminate rows fall in neither count.
 * The caller reports a rejection in local text, never a received value that is
 * not an in-range count.
 */
export function parseSyncBatchCounts(body: unknown, batchSize: number): { merged: number; skipped: number } | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const { merged, skipped } = body as { merged?: unknown; skipped?: unknown };
  if (!isSyncBatchCount(merged, batchSize) || !isSyncBatchCount(skipped, batchSize)) return null;
  if (merged + skipped > batchSize) return null;
  return { merged, skipped };
}

function isSyncBatchCount(v: unknown, batchSize: number): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= batchSize;
}

/** Local text naming why a batch response's counts were rejected: the table
 *  and, when both counts are in range individually, their values. Other
 *  receiver-authored values stay out of the message. */
export function describeSyncBatchCountsRejection(body: unknown, batchSize: number, table: string): string {
  const counts = body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as { merged?: unknown; skipped?: unknown })
    : {};
  if (isSyncBatchCount(counts.merged, batchSize) && isSyncBatchCount(counts.skipped, batchSize)) {
    return `${table}: merged ${counts.merged} + skipped ${counts.skipped} exceeds ${batchSize} records offered`;
  }
  return `${table}: merged/skipped are not counts from 0 to ${batchSize}`;
}

/** One receiver-authored refusal from a FederationSync batch: which record the
 *  receiver refused and under which name. Only well-formed entries are kept; a
 *  refused field that is absent or not an array of {table,id,reason} strings is
 *  ignored (the sender acts on a retryable name, never on a shape it invented). */
export function parseSyncBatchRefused(body: unknown): Array<{ table: string; id: string; reason: string }> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return [];
  const refused = (body as { refused?: unknown }).refused;
  if (!Array.isArray(refused)) return [];
  const out: Array<{ table: string; id: string; reason: string }> = [];
  for (const entry of refused) {
    if (entry === null || typeof entry !== "object") continue;
    const { table, id, reason } = entry as { table?: unknown; id?: unknown; reason?: unknown };
    if (typeof table !== "string" || typeof id !== "string" || typeof reason !== "string") continue;
    out.push({ table, id, reason });
  }
  return out;
}

/** Keep well-formed indeterminate entries from a FederationSync batch. */
export function parseSyncBatchIndeterminate(body: unknown): Array<{ table: string; id: string }> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return [];
  const indeterminate = (body as { indeterminate?: unknown }).indeterminate;
  if (!Array.isArray(indeterminate)) return [];
  const out: Array<{ table: string; id: string }> = [];
  for (const entry of indeterminate) {
    if (entry === null || typeof entry !== "object") continue;
    const { table, id } = entry as { table?: unknown; id?: unknown };
    if (typeof table !== "string" || typeof id !== "string") continue;
    out.push({ table, id });
  }
  return out;
}

export async function runFederationSyncOnce(opts: any): Promise<{ pushed: number; skipped: number; error?: Error }> {
  const target = resolveTarget(opts);
  const baseUrl = target ? target.replace(/\/$/, "") : undefined;
  // Same allowAdmin listing as federation verify — flag/file admin pass
  // must reach GET /FederationPeers and /FederationInstance, not just the
  // ops-API Basic header used later in this function.
  // The credential guard (flair#3232) checks the ops endpoint these options
  // name, not one an earlier command in this process recorded.
  const apiOpts = {
    ...(baseUrl ? { baseUrl } : {}),
    ...(opts.adminPass ? { explicitAdminPass: opts.adminPass as string } : {}),
    ...(opts.adminUser ? { adminUser: opts.adminUser as string } : {}),
    opsFlags: {
      ...(typeof opts.opsPort === "string" || typeof opts.opsPort === "number" ? { opsPort: opts.opsPort } : {}),
      ...(typeof opts.opsTarget === "string" && opts.opsTarget !== "" ? { opsTarget: opts.opsTarget } : {}),
    },
  };
  let totalMerged = 0;
  let totalSkipped = 0;
  try {
    const { peers } = await api("GET", "/FederationPeers", undefined, apiOpts);
    const hub = peers.find((p: any) => p.role === "hub" && p.status !== "revoked");
    if (!hub) {
      return { pushed: 0, skipped: 0, error: new Error("No hub peer configured. Use 'flair federation pair' first.") };
    }

    console.log(`Syncing to hub: ${hub.id}...`);
    const since = hub.lastSyncAt ?? new Date(0).toISOString();
    // Capture queriedAt BEFORE the table queries (task #146 no-miss).
    // Mid-sync writes have updatedAt > queriedAt and are re-sent next
    // cycle. The stamp is still written only after confirmed FederationSync
    // contact (flair#1146) — the gate is when we persist, not what value
    // we persist. Completion time here would make those writes permanently
    // unfederated.
    const queriedAt = new Date().toISOString();
    const opsEndpoint = resolveEffectiveOpsUrl(opts) ?? `http://127.0.0.1:${resolveOpsPort(opts)}`;
    const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";
    // Every ops request below carries the admin password through this
    // command's guard (flair#3232). A refusal is thrown with nothing sent and
    // ends this sync run ({ error }); `federation watch` forgets the guards
    // before its next cycle.
    const opsFetch = federationOpsFetcher(opts, opsEndpoint, adminPass);
    const tables = ["Memory", "Soul", "Agent", "Relationship"];
    const instance = await api("GET", "/FederationInstance", undefined, apiOpts);
    if (instance.id === hub.id) {
      throw new Error(
        `The stored hub peer ${hub.id} has this instance's own id, so nothing was sent. Delete that Peer row as administrator ` +
        `(DELETE /Peer/${hub.id}). If this instance was made from a copy of another one's data directory, also delete its ` +
        `Instance row (DELETE /Instance/${hub.id}) and restart it. Then pair with the hub.`,
      );
    }

    // ── federation retry bookkeeping (flair#2797) ─────────────────────────
    // An eligible generic Memory row the hub refused for a retryable reason is
    // kept in FederationRetry and offered again on a later cycle while its
    // pending row is valid, its backoff is due and the source row is still
    // eligible, independent of the since cursor. A source the cursor selects
    // that also has a pending row gets the same treatment: a valid row's
    // attempt is reserved before the send and the outcome updates or resolves
    // it; a malformed row is reported and left as stored. A non-retryable
    // refusal ends the obligation; the retry path in one sender run does not
    // select a terminal row again, and concurrent sender runs for one peer are
    // not serialized (a separate issue).
    const retryHeaders = { "Content-Type": "application/json" };
    // One projection for every Memory read: the cursor query and the retry
    // re-read must not differ in what a row exposes to the signed batch.
    const memorySelect = [...FEDERATION_MEMORY_SELECT];
    const pendingRetries = new Map<string, RetryQueueRow>();
    /** Pending rows whose attempt this run reserved before sending. */
    const reservedOffers = new Set<string>();
    /** Pending retry rows to reserve when their batch is reached. */
    const reservationTargets = new Map<string, RetryQueueRow>();
    /** Retry row ids already reported malformed in this run. */
    const reportedMalformedRetries = new Set<string>();

    function reportMalformedRetryRow(id: string, malformed: RetryRowMalformedness): void {
      if (reportedMalformedRetries.has(id)) return;
      reportedMalformedRetries.add(id);
      console.warn(`⚠️  FederationRetry row ${id} is malformed (${malformed.problem}: ${malformed.field}); left as stored.`);
    }

    async function loadPendingRetries(): Promise<void> {
      const res = await opsFetch(`${opsEndpoint}/`, {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify({
          operation: "search_by_conditions",
          schema: "flair",
          table: "FederationRetry",
          operator: "and",
          conditions: [
            { search_attribute: "peerId", search_type: "equals", search_value: hub.id },
            { search_attribute: "table", search_type: "equals", search_value: "Memory" },
            { search_attribute: "state", search_type: "equals", search_value: "pending" },
          ],
          get_attributes: ["*"],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`FederationRetry read failed (${res.status})`);
      const list = await res.json() as unknown;
      if (!Array.isArray(list)) throw new Error("FederationRetry read failed: body is not a row list");
      for (const row of list as RetryQueueRow[]) pendingRetries.set(row.id, row);
    }

    /** Read the stored retry rows for `keys`, whatever their state. */
    async function readStoredRetryRows(keys: string[]): Promise<Map<string, Record<string, unknown>>> {
      const out = new Map<string, Record<string, unknown>>();
      if (keys.length === 0) return out;
      const res = await opsFetch(`${opsEndpoint}/`, {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify({ operation: "search_by_hash", database: "flair", table: "FederationRetry", hash_values: keys, get_attributes: ["*"] }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`FederationRetry read failed (${res.status})`);
      const rows = await res.json() as unknown;
      if (!Array.isArray(rows)) throw new Error("FederationRetry read failed: body is not a row list");
      for (const row of rows as Array<Record<string, unknown>>) {
        if (typeof row.id === "string") out.set(row.id, row);
      }
      return out;
    }

    /** Read one retry row back and check it with retryRowConfirmation. */
    async function confirmRetryRow(operation: "upsert" | "update", record: Record<string, unknown>): Promise<void> {
      const read = await opsFetch(`${opsEndpoint}/`, {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify({ operation: "search_by_hash", database: "flair", table: "FederationRetry", hash_values: [record.id], get_attributes: ["*"] }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!read.ok) throw new Error(`FederationRetry read-back failed (${read.status})`);
      const rows = await read.json() as unknown;
      if (!Array.isArray(rows)) throw new Error("FederationRetry read-back failed: body is not a row list");
      const stored = (rows as any[]).find((r) => r.id === record.id) ?? null;
      const mismatch = retryRowConfirmation(record, stored);
      if (mismatch !== null) {
        throw new Error(`FederationRetry ${operation} was not confirmed for ${String(record.id)} (${mismatch})`);
      }
    }

    /** Write one retry row; an unconfirmed write is an error, never a silent success. */
    async function writeRetryRow(operation: "upsert" | "update", record: Record<string, unknown>): Promise<void> {
      const res = await opsFetch(`${opsEndpoint}/`, {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify({ operation, database: "flair", table: "FederationRetry", records: [record] }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`FederationRetry ${operation} failed (${res.status})`);
      if (operation === "update") {
        const body = await res.json().catch(() => null) as any;
        if (!Array.isArray(body?.update_hashes) || !body.update_hashes.map(String).includes(String(record.id))) {
          throw new Error(`FederationRetry update was not confirmed for ${String(record.id)}`);
        }
      }
      // The upsert answer does not name the row and an update's hash only says
      // it matched one. Read the row back: a write the sender cannot see is not
      // a recorded obligation.
      await confirmRetryRow(operation, record);
    }

    async function retireRetry(row: RetryQueueRow, resolution: string, nowIso = new Date().toISOString()): Promise<void> {
      await writeRetryRow("update", terminalRetryRow(row, resolution, nowIso));
      pendingRetries.delete(row.id);
    }

    async function loadMemoryRow(id: string): Promise<any | null> {
      const res = await opsFetch(`${opsEndpoint}/`, {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify({
          operation: "search_by_conditions",
          schema: "flair",
          table: "Memory",
          operator: "and",
          conditions: [{ search_attribute: "id", search_type: "equals", search_value: id }],
          get_attributes: memorySelect,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Memory read failed (${res.status})`);
      const rows = await res.json() as unknown;
      if (!Array.isArray(rows)) throw new Error("Memory read failed: body is not a row list");
      return (rows as any[])[0] ?? null;
    }

    async function applyMemoryOutcomes(
      batch: any[],
      result: { refused: Array<{ table: string; id: string; reason: string }>; indeterminate: Array<{ table: string; id: string }> },
    ): Promise<void> {
      const keyOf = (table: string, id: string) => JSON.stringify([table, id]);
      const refused = new Map(result.refused.map((r) => [keyOf(r.table, r.id), r.reason]));
      const undecided = new Set(result.indeterminate.map((r) => keyOf(r.table, r.id)));
      const nowIso = new Date().toISOString();
      // Read what is stored for this batch whatever each row's state: a
      // malformed row is left as stored and its outcome write is skipped.
      const storedRows = await readStoredRetryRows(
        batch.filter((record) => record.table === "Memory").map((record) => retryEntryKey(hub.id, "Memory", record.id)),
      );
      for (const record of batch) {
        if (record.table !== "Memory") continue;
        const key = retryEntryKey(hub.id, "Memory", record.id);
        const attemptReserved = reservedOffers.delete(key);
        const prior = pendingRetries.get(key) ?? null;
        const stored = storedRows.get(key) ?? null;
        if (stored !== null) {
          const malformed = retryRowMalformedness(stored);
          if (malformed !== null) {
            reportMalformedRetryRow(key, malformed);
            continue;
          }
        }
        // A row the shared validator names malformed is reported before the
        // offer and left as stored: the outcome does not transition it.
        if (prior !== null && retryOfferProblem(prior) !== null) continue;
        if (undecided.has(keyOf(record.table, record.id))) {
          // The receiver did not decide this record. Offering it again is safe
          // (the merge is idempotent); `retry_unknown` is the sender's own name.
          // A first offer records the obligation too, or the cursor advance
          // would lose it.
          const row = retryRowForRefusal({ peerId: hub.id, recordId: record.id, reason: "retry_unknown", nowIso, existing: prior, attemptReserved });
          await writeRetryRow("upsert", row);
          pendingRetries.set(String(row.id), row as unknown as RetryQueueRow);
          continue;
        }
        const reason = refused.get(keyOf(record.table, record.id));
        if (reason !== undefined) {
          if (MEMORY_RETRY_REASONS.has(reason)) {
            const row = retryRowForRefusal({ peerId: hub.id, recordId: record.id, reason, nowIso, existing: prior, attemptReserved });
            await writeRetryRow("upsert", row);
            pendingRetries.set(String(row.id), row as unknown as RetryQueueRow);
          } else if (prior) {
            await retireRetry(prior, "refused_terminal", nowIso);
          }
          continue;
        }
        if (prior) await retireRetry(prior, "merged", nowIso);
      }
    }

    /**
     * Reserve one attempt for each Memory record in `batch` that selection recorded
     * in `reservationTargets` (a record with a valid pending retry row).
     * Called immediately before that batch is sent, so a
     * batch the run never reaches leaves its rows' attempts and lastAttemptAt
     * as stored. A reservation write that fails throws here, before the send.
     */
    async function reserveBatchAttempts(batch: any[]): Promise<void> {
      const nowIso = new Date().toISOString();
      for (const record of batch) {
        if (record.table !== "Memory") continue;
        const pending = reservationTargets.get(String(record.id));
        if (!pending) continue;
        reservationTargets.delete(String(record.id));
        const reserved = retryRowForAttempt(pending, nowIso);
        await writeRetryRow("upsert", reserved);
        pendingRetries.set(String(reserved.id), reserved as unknown as RetryQueueRow);
        reservedOffers.add(String(reserved.id));
      }
    }

    await loadPendingRetries();
    // A stored endpoint with a trailing slash still yields `<hub>/FederationSync`.
    const hubUrl = normalizeHubUrl(hub.endpoint ?? hub.id);

    // ── Batching constants ──────────────────────────────────────────────
    // 2MB JSON budget (server cap is 10MB; 2MB leaves headroom for headers
    // and signature metadata) + 50 records max per batch. The hub merge itself
    // is fast (~1.7s/50 records, per its SyncLog), but the Fabric ingress was
    // observed to intermittently stall on larger POSTs — a 50-record batch hung
    // ~2 min while the same records split into 2×25 went through immediately.
    // 50 keeps batches in the reliable range, and sendBatch's adaptive split
    // recovers if a stretch still stalls.
    const BUDGET_BYTES = 2_000_000;
    const BUDGET_RECORDS = 50;

    // ── sendBatch helper ────────────────────────────────────────────────
    // Secret key is lazy-loaded: only needed when there are records to send.
    // Loading earlier would cause a spurious error when SQL queries fail
    // (e.g. 401) before we know we have records.
    let secretKey: Uint8Array | undefined;
    // Statuses the Fabric ingress returns when a batch POST didn't complete in
    // time (408) or was too large (413), plus the transient gateway 5xx family.
    // Splitting the batch and retrying smaller chunks lets the sync converge
    // instead of aborting the whole run.
    const TIMEOUT_STATUSES = new Set([408, 413, 502, 503, 504]);
    // Per-batch wall-clock cap. Without it a stalled connection to the Fabric
    // ingress hangs the whole sync until the *gateway's* timeout fires (~2 min
    // observed), which is what stranded the re-pair. A 45s cap is generous —
    // a healthy 50-record batch merges in <2s — so a trip means a real stall,
    // and we split-and-retry rather than wait it out.
    const BATCH_TIMEOUT_MS = 45_000;
    async function sendBatch(batch: any[], validatePresence = false): Promise<{ merged: number; skipped: number; refused: Array<{ table: string; id: string; reason: string }>; indeterminate: Array<{ table: string; id: string }> }> {
      if (!secretKey) secretKey = await loadInstanceSecretKey(instance.id, opts);
      const syncBody: Record<string, any> = { instanceId: instance.id, records: batch, lamportClock: Date.now() };
      const signedSyncBody = signBodyFresh(syncBody, secretKey);

      // Halve and retry down to a single record. Covers both an explicit
      // timeout status AND a client-side abort (stalled socket). The hub
      // merges idempotently (put-by-id), so retried records are safe.
      const splittable = (status: number | null) =>
        batch.length > 1 && (status === null || TIMEOUT_STATUSES.has(status));
      const split = async () => {
        const mid = Math.floor(batch.length / 2);
        const left = await sendBatch(batch.slice(0, mid), validatePresence);
        const right = await sendBatch(batch.slice(mid), validatePresence);
        return {
          merged: left.merged + right.merged,
          skipped: left.skipped + right.skipped,
          refused: [...left.refused, ...right.refused],
          indeterminate: [...left.indeterminate, ...right.indeterminate],
        };
      };

      let syncRes: Response;
      try {
        syncRes = await fetch(`${hubUrl}/FederationSync`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(signedSyncBody),
          signal: AbortSignal.timeout(BATCH_TIMEOUT_MS),
        });
      } catch (err: any) {
        // Timeout/abort or network drop — no status. Split if we can.
        if (splittable(null)) return await split();
        throw new Error(`Sync batch (${batch.length} record${batch.length === 1 ? "" : "s"}) failed: ${err?.message ?? err}`);
      }
      if (!syncRes.ok) {
        if (splittable(syncRes.status)) return await split();
        // flair#2455 rev 2.1 N2: the receiver's response body is receiver-authored
        // text and is never logged. Report the status only.
        throw new Error(`Sync batch failed: HTTP ${syncRes.status}`);
      }
      // A 200 is still receiver-authored: a body that is not JSON (the parser's
      // own error quotes part of it) or whose counts are not counts is an
      // invalid response, reported in local text only (flair#2455 N2).
      let body: unknown;
      try {
        body = await syncRes.json();
      } catch {
        throw new Error(`Sync batch failed: invalid response (HTTP ${syncRes.status}, body is not JSON)`);
      }
      const counts = parseSyncBatchCounts(body, batch.length);
      if (!counts) {
        const table = typeof batch[0]?.table === "string" ? batch[0].table : "batch";
        throw new Error(
          `Sync batch failed: invalid response (HTTP ${syncRes.status}, ${describeSyncBatchCountsRejection(body, batch.length, table)})`,
        );
      }
      const refused = parseSyncBatchRefused(body);
      const indeterminate = parseSyncBatchIndeterminate(body);
      // A Memory batch changes the sender's retry state and advances its
      // cursor, so its response must account for every offered record. Presence
      // already requires the same. Other generic tables are checked on their
      // counts.
      if (validatePresence || batch[0]?.table === "Memory") {
        const outcomeBody = body as { refused?: unknown; indeterminate?: unknown };
        const validList = (raw: unknown, parsed: readonly unknown[]) =>
          raw === undefined || (Array.isArray(raw) && raw.length === parsed.length);
        const key = (row: { table: string; id: string }) => JSON.stringify([row.table, row.id]);
        const offered = new Set(batch.map(key));
        const unresolved = [...refused, ...indeterminate].map(key);
        if (
          !validList(outcomeBody.refused, refused) ||
          !validList(outcomeBody.indeterminate, indeterminate) ||
          unresolved.some((entry) => !offered.has(entry)) ||
          new Set(unresolved).size !== unresolved.length ||
          counts.skipped !== refused.length ||
          counts.merged + refused.length + indeterminate.length !== batch.length
        ) {
          throw new Error(
            `Sync batch failed: invalid response (HTTP ${syncRes.status}, outcomes do not account for ${batch.length} offered records)`,
          );
        }
      }
      return { ...counts, refused, indeterminate };
    }

    let totalBatches = 0;
    // Memory rows that passed the since-cursor filter but were excluded as
    // private. Used only so the quiet path can distinguish "nothing since
    // the cursor" from "found rows, all withheld" (flair#1232). Does not
    // change what gets pushed — private still never leaves the instance.
    let privateHeldBack = 0;

    for (const table of tables) {
      let rows: any[] = [];
      for (const query of [
        { search_attribute: "updatedAt", search_type: "greater_than", search_value: since },
        // Rows with null updatedAt (legacy direct-insert rows) use createdAt.
        // COALESCE(updatedAt, createdAt) > since → pick up null-updatedAt rows
        // whose createdAt > since. Filtered in JS below.
        { search_attribute: "updatedAt", search_type: "equals", search_value: null },
      ]) {
        let res: Response;
        try {
          res = await opsFetch(`${opsEndpoint}/`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operation: "search_by_conditions", schema: "flair", table, operator: "and", conditions: [query], get_attributes: table === "Memory" ? memorySelect : ["*"] }),
            signal: AbortSignal.timeout(15_000),
          });
        } catch (err: any) {
          return { pushed: totalMerged, skipped: totalSkipped, error: err instanceof Error ? err : new Error(String(err)) };
        }
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          return { pushed: totalMerged, skipped: totalSkipped, error: new Error(`SQL query failed (${res.status}): ${text}`) };
        }
        const batch = await res.json() as any[];
        // For null-updatedAt rows, use createdAt as the effective timestamp.
        // Skip rows created before the last sync cursor. Only Memory carries
        // a `visibility` field (Soul/Agent/Relationship don't — see
        // schemas/memory.graphql vs agent.graphql), so the private-exclusion
        // filter only applies there; on the other 3 tables `row.visibility`
        // is always undefined, which isFederationPrivateVisibility() treats
        // as non-private (included) — a no-op for them.
        const sinceCursor = batch.filter((r: any) => r.updatedAt !== null || r.createdAt > since);
        const federable = sinceCursor.filter((r: any) => table !== "Memory" || !isFederationPrivateVisibility(r.visibility));
        if (table === "Memory") privateHeldBack += sinceCursor.length - federable.length;
        rows = rows.concat(federable);
      }
      if (table === "Memory" && pendingRetries.size > 0) {
        // Re-offer the pending rows whose backoff has elapsed. A row still
        // selected by the since cursor is offered once (the set below). A row
        // that is gone or has become private ends its obligation here.
        const seen = new Set(rows.map((r: any) => r.id));
        for (const pending of pendingRetries.values()) {
          const malformed = retryRowMalformedness(pending as Record<string, unknown>);
          if (malformed !== null) reportMalformedRetryRow(pending.id, malformed);
        }
        // A source the cursor selects that also has a valid pending row is
        // offered now — a new change is not a retry, so the backoff does not
        // hold it back. Its attempt is reserved immediately before the batch
        // carrying it is sent, as on the re-offer path. A malformed row
        // reserves nothing.
        for (const row of rows) {
          const pending = pendingRetries.get(retryEntryKey(hub.id, "Memory", row.id));
          if (!pending || retryOfferProblem(pending) !== null) continue;
          reservationTargets.set(String(row.id), pending);
        }
        for (const pending of dueRetryRows([...pendingRetries.values()], Date.now())) {
          if (seen.has(pending.recordId)) continue;
          const row = await loadMemoryRow(pending.recordId);
          if (!row) {
            await retireRetry(pending, "source_deleted");
            continue;
          }
          if (isFederationPrivateVisibility(row.visibility)) {
            await retireRetry(pending, "source_ineligible");
            continue;
          }
          // An unconfirmed send keeps the reservation; retry backoff applies
          // while the row remains behind the cursor.
          reservationTargets.set(String(row.id), pending);
          rows.push(row);
          seen.add(pending.recordId);
        }
      }
      if (rows.length === 0) continue;

      // Records are signed (below) before they're batched, so the secret key
      // is needed here rather than only inside sendBatch. Still deferred
      // until we know THIS table has rows to send — preserves the "don't
      // load the key on a no-op run" property the original lazy load had.
      if (!secretKey) secretKey = await loadInstanceSecretKey(instance.id, opts);

      let batch: any[] = [];
      let batchBytes = 0;

      for (const row of rows) {
        const updatedAt = row.updatedAt ?? row.createdAt;
        const originatorInstanceId = instance.id;

        // Per-record signature (federation-edge-hardening slice 3a): signed by
        // THIS instance — the originator — over a versioned canonical form, so
        // a receiver (including a hub relaying this record onward to other
        // spokes) can verify authorship independent of who forwarded the
        // batch. Closes the hub-relay forgery hole — see
        // resources/Federation.ts FederationSync.post's verification gate.
        //
        // CONTRACT — must match reconstructRecordVerifyBody
        // (resources/federation-classify.ts) byte-for-byte. canonicalize()
        // sorts keys, so field ORDER doesn't matter, but the field SET and
        // values do. `v` versions the canonical form itself: a v:1
        // signature cannot verify as v:2 (principalId in the field set).
        //
        // v: 2 puts principalId in the signed payload when the row carries
        // a provenance stamp, and puts `v` on the wire so Phase 1
        // receivers (`const v = record.v ?? 1`) don't default these
        // records back to 1. Soul/Agent/Relationship have no stamp and
        // omit principalId; Memory without a stamp also omits it (the
        // receiver then skips Memory as principal_mismatch — absent is
        // not an accept).
        const principalId = principalIdFromRow(row);
        const signedPayload: Record<string, any> = {
          v: 2,
          table,
          id: row.id,
          data: row,
          updatedAt,
          originatorInstanceId,
        };
        if (principalId) signedPayload.principalId = principalId;
        const signature = signBody(signedPayload, secretKey);

        const sr: Record<string, any> = {
          v: 2,
          table,
          id: row.id,
          data: row,
          updatedAt,
          originatorInstanceId,
          signature,
        };
        if (principalId) sr.principalId = principalId;

        const srBytes = JSON.stringify(sr).length;

        if (batch.length >= BUDGET_RECORDS || (batch.length > 0 && batchBytes + srBytes > BUDGET_BYTES)) {
          if (table === "Memory") await reserveBatchAttempts(batch);
          const result = await sendBatch(batch);
          if (table === "Memory") await applyMemoryOutcomes(batch, result);
          totalMerged += result.merged;
          totalSkipped += result.skipped;
          totalBatches++;
          batch = [];
          batchBytes = 0;
        }

        batch.push(sr);
        batchBytes += srBytes;
      }

      // Send final partial batch for this table
      if (batch.length > 0) {
        if (table === "Memory") await reserveBatchAttempts(batch);
        const result = await sendBatch(batch);
        if (table === "Memory") await applyMemoryOutcomes(batch, result);
        totalMerged += result.merged;
        totalSkipped += result.skipped;
        totalBatches++;
      }
    }

    // lastSyncAt is contact, not "the driver ran" (flair#1146). Persist only
    // after a successful FederationSync response — sendBatch already threw on non-ok or invalid JSON, so
    // totalBatches > 0 means the hub answered. The no-change path must ping
    // first; a failed ping leaves the stamp untouched → unknown.
    const stampLocalContact = async () => {
      try {
        const advanced = await persistLocalPeerLastSyncAt({
          opsEndpoint,
          opsFetch,
          peerId: hub.id,
          lastSyncAt: queriedAt,
        });
        if (!advanced.ok) {
          console.warn(`⚠️  Local hub.lastSyncAt advance failed (${advanced.status}): ${advanced.error ?? ""}. Next poll will re-send memories.`);
        }
      } catch (advErr: any) {
        if (advErr instanceof InstanceGuardRefusal) throw advErr;
        console.warn(`⚠️  Local hub.lastSyncAt advance error: ${advErr?.message ?? advErr}. Next poll will re-send memories.`);
      }
    };

    const genericBatches = totalBatches;
    const failPresence = async (err: unknown) => {
      if (genericBatches > 0 && !(err instanceof InstanceGuardRefusal)) await stampLocalContact();
      return { pushed: totalMerged, skipped: totalSkipped, error: err instanceof Error ? err : new Error(String(err)) };
    };

    // ── flair#2578 slice 2: Presence push (P6) ──────────────────────────────
    // Presence has no updatedAt/createdAt, so the generic cursor above cannot
    // select it. Home rows travel by their OWN per-table watermark on
    // lastHeartbeatAt / activityUpdatedAt, sent AFTER the generic tables so the
    // receiver can bind Presence to an accepted Agent row.
    // A scan, send or response failure returns before watermark persistence.
    let presenceAdvanceMs: number | null = null;
    let presenceCapMs = Number.POSITIVE_INFINITY;
    try {
      if (presenceSendEnabled()) {
        const presenceScanAtMs = Date.now();
        const presenceRes = await opsFetch(`${opsEndpoint}/`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operation: "sql", sql: "SELECT * FROM flair.Presence" }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!presenceRes.ok) {
          const text = await presenceRes.text().catch(() => "");
          throw new Error(`Presence scan failed (${presenceRes.status}): ${text.slice(0, 200)}`);
        }
        const parsed = await presenceRes.json() as any;
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.results) ? parsed.results : null;
        if (!list) {
          throw new Error("Presence scan failed: body is not a row list");
        }
        const presenceRows = list;
        const watermarkMs = presenceWatermarkMs(hub.presenceLastSyncAt);
        // Clamp selection to scan time.
        const effectiveWatermarkMs = Math.min(watermarkMs, presenceScanAtMs);
        // Re-scan from the effective watermark minus the overlap.
        const scanFloorMs = Math.max(0, effectiveWatermarkMs - PRESENCE_SEND_OVERLAP_MS);
        const toSend = selectPresenceRowsToSend(presenceRows, instance.id, scanFloorMs);
        if (toSend.length === 0 && watermarkMs > effectiveWatermarkMs) {
          presenceAdvanceMs = effectiveWatermarkMs;
        }
        if (toSend.length > 0) {
          if (!secretKey) secretKey = await loadInstanceSecretKey(instance.id, opts);
          let presenceBatch: any[] = [];
          let presenceBatchBytes = 0;
          // Overlap resends retain the effective watermark unless capped below.
          let advanceMs = effectiveWatermarkMs;
          const flushPresence = async () => {
            const result = await sendBatch(presenceBatch, true);
            totalMerged += result.merged;
            totalSkipped += result.skipped;
            totalBatches++;
            // Cap the candidate below retryable refusals, and below a row
            // refused because the hub's Presence receipt is off: enabling it
            // later must not need a new heartbeat to re-offer that row.
            for (const refusal of result.refused) {
              if (refusal.table !== "Presence") continue;
              if (!PRESENCE_SEND_RETRYABLE_SKIP_REASONS.has(refusal.reason) &&
                  refusal.reason !== PRESENCE_SEND_RECEIVE_DISABLED_SKIP_REASON) continue;
              const sent = presenceBatch.find((r) => r.id === refusal.id);
              if (!sent) continue;
              const refusedCursor = Date.parse(sent.updatedAt);
              if (Number.isFinite(refusedCursor)) presenceCapMs = Math.min(presenceCapMs, refusedCursor - 1);
            }
            // Apply the same cap to indeterminate outcomes.
            for (const undecided of result.indeterminate) {
              if (undecided.table !== "Presence") continue;
              const sent = presenceBatch.find((r) => r.id === undecided.id);
              if (!sent) continue;
              const undecidedCursor = Date.parse(sent.updatedAt);
              if (Number.isFinite(undecidedCursor)) presenceCapMs = Math.min(presenceCapMs, undecidedCursor - 1);
            }
            presenceBatch = [];
            presenceBatchBytes = 0;
          };
          for (const row of toSend) {
            const cursor = presenceCursorMs(row);
            // A row dated more than the receiver's future allowance past this
            // scan is left out of the batch: the receiver may refuse it, and
            // its cursor must not count toward the watermark.
            if (cursor != null && cursor > presenceScanAtMs + PRESENCE_SEND_FUTURE_ALLOWANCE_MS) continue;
            const payload = presenceWireRecord(row, instance.id);
            if (!payload) continue;
            const sr = { ...payload, signature: signBody(payload, secretKey) };
            const srBytes = JSON.stringify(sr).length;
            if (presenceBatch.length >= BUDGET_RECORDS || (presenceBatch.length > 0 && presenceBatchBytes + srBytes > BUDGET_BYTES)) {
              await flushPresence();
            }
            presenceBatch.push(sr);
            presenceBatchBytes += srBytes;
            // Clamp the candidate to scan time.
            if (cursor != null && Math.min(cursor, presenceScanAtMs) > advanceMs) advanceMs = Math.min(cursor, presenceScanAtMs);
          }
          if (presenceBatch.length > 0) await flushPresence();
          presenceAdvanceMs = Math.min(advanceMs, presenceCapMs);
        }
      }
    } catch (err) {
      return await failPresence(err);
    }

    // Attempt the watermark update after contact.
    const persistPresence = async (presenceMs: number) => {
      try {
        const advanced = await persistLocalPeerPresenceSyncAt({
          opsEndpoint,
          opsFetch,
          peerId: hub.id,
          presenceLastSyncAt: new Date(presenceMs).toISOString(),
        });
        if (!advanced.ok) {
          console.warn(`⚠️  Local hub.presenceLastSyncAt advance failed (${advanced.status}): ${advanced.error ?? ""}.`);
        }
      } catch (advErr: any) {
        if (advErr instanceof InstanceGuardRefusal) throw advErr;
        console.warn(`⚠️  Local hub.presenceLastSyncAt advance error: ${advErr?.message ?? advErr}.`);
      }
    };

    if (totalBatches === 0) {
      // No-change syncs must still ping the hub so it updates the
      // spoke's lastSyncAt (liveness). Without this, idle-but-alive spokes
      // look indistinguishable from dead ones on the hub dashboard.
      let pingOk = false;
      try {
        if (!secretKey) secretKey = await loadInstanceSecretKey(instance.id, opts);
        const pingBody = signBodyFresh({
          instanceId: instance.id,
          records: [],
          lamportClock: Date.now(),
        }, secretKey);
        const pingRes = await fetch(`${hubUrl}/FederationSync`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(pingBody),
          signal: AbortSignal.timeout(10_000),
        });
        if (!pingRes.ok) {
          // flair#2455 rev 2.1 N2: no receiver-authored body in the sender's log.
          console.warn(`⚠️  Liveness ping to hub failed (HTTP ${pingRes.status}). Hub won't update spoke liveness.`);
        } else {
          pingOk = true;
        }
      } catch (pingErr: any) {
        if (pingErr instanceof InstanceGuardRefusal) throw pingErr;
        console.warn(`⚠️  Liveness ping error: ${pingErr?.message ?? pingErr}. Hub won't update spoke liveness.`);
      }
      if (pingOk) await stampLocalContact();
      if (pingOk && presenceAdvanceMs != null) await persistPresence(presenceAdvanceMs);

      // flair#1232: "No changes" is true only when nothing was found since
      // the cursor. If rows were found and every one was withheld as private,
      // say so — count and reason only, never content. A zero withheld count
      // must not invent a private-withheld story.
      console.log(
        privateHeldBack > 0
          ? `No federable changes since last sync (${privateHeldBack} row${privateHeldBack === 1 ? "" : "s"} held back: private visibility).`
          : "No changes since last sync.",
      );
      return { pushed: 0, skipped: 0 };
    }

    await stampLocalContact();
    if (presenceAdvanceMs != null) await persistPresence(presenceAdvanceMs);
    console.log(`✅ Synced ${totalMerged} records (${totalSkipped} skipped) across ${totalBatches} batches`);
    return { pushed: totalMerged, skipped: totalSkipped };
  } catch (err: any) {
    return { pushed: totalMerged, skipped: totalSkipped, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

export async function runFederationWatch(opts: any): Promise<void> {
  const intervalMs = Math.max(5, parseFloat(opts.interval) || 30) * 1000;
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(`flair federation watch — interval ${intervalMs / 1000}s. Ctrl-C to stop.`);
  try {
    while (!stopped) {
      try {
        // flair#3232: each sync is its own command for the credential guard, so
        // an instance that restarted or came up since the last one is checked
        // afresh rather than refused for the life of this loop.
        forgetCommandInstanceGuards();
        const r = await runFederationSyncOnce(opts);
        const ts = new Date().toISOString();
        if (r.error) console.error(`[${ts}] sync error: ${r.error.message}`);
        else console.log(`[${ts}] sync ok — pushed ${r.pushed}, skipped ${r.skipped}`);
      } catch (err: any) {
        console.error(`[${new Date().toISOString()}] watch loop error: ${err.message}`);
      }
      // Sleep but exit early on signal
      const t = Date.now();
      while (!stopped && Date.now() - t < intervalMs) {
        const remaining = intervalMs - (Date.now() - t);
        await new Promise((r) => setTimeout(r, Math.min(250, remaining)));
      }
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  console.log("flair federation watch — stopped.");
}

// `flair federation prune` — remove stale spoke peers (never the hub).
// Productizes flair#695 into a real CLI
// subcommand with safety: dry-run is the default, --apply required to delete.
function parseDuration(spec: string): number | null {
  // Accept forms like "30d", "12h", "90m". Returns milliseconds.
  // Rejects zero and sub-1-minute durations: a 0-ms cutoff would equal Date.now()
  // and prune every non-hub peer (Sherlock review on #314).
  const m = spec.match(/^(\d+)\s*([smhd])$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const mul = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[unit] ?? null;
  if (mul == null) return null;
  const ms = n * mul;
  const ONE_MINUTE = 60 * 1000;
  if (ms < ONE_MINUTE) return null;
  return ms;
}

export function register(program: Command): void {
  // ─── flair federation ────────────────────────────────────────────────────────

  const federation = program.command("federation").description("Manage federation (hub-and-spoke sync)");

  federation
    .command("status")
    .description("Show federation status and peer connections")
    .option("--port <port>", "Harper HTTP port")
    .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET)")
    .option("--ops-target <url>", "Explicit ops API URL (env: FLAIR_OPS_TARGET; bypasses port derivation)")
    .option("--json", "Emit JSON {instance, peers, driver} (also: pipe + FLAIR_OUTPUT=json)")
    .action(async (opts: any) => {
      // Same URL api() would have derived, including --port (the command
      // advertised --port but previously dropped it on the floor). Naming
      // that URL on fetch failure is only honest if it is the URL we probe.
      const baseUrl = resolveBaseUrl(opts).replace(/\/$/, "");
      const urlSetting = federationStatusUrlSetting(opts);
      const mode = render.resolveOutputMode(opts);

      // flair#1233: fetch instance and peers INDEPENDENTLY. One read failing
      // must never take down the whole render — the principle latestPeerContact
      // already documents for the driver verdict ("must never be the reason
      // `federation status` fails"), extended to the two primary reads. Print
      // what's available; mark the rest unverifiable.
      let instance: any = null;
      let instanceErr: any = null;
      try {
        instance = await api("GET", "/FederationInstance", undefined, { baseUrl });
      } catch (err) {
        instanceErr = rewriteFederationStatusFetchFailed(err, baseUrl, urlSetting);
      }

      // peers: null = unverifiable (the read failed), [] = verified empty.
      let peers: any[] | null = null;
      let peersErr: any = null;
      try {
        const r = await api("GET", "/FederationPeers", undefined, { baseUrl });
        peers = r.peers ?? [];
      } catch (err) {
        peersErr = rewriteFederationStatusFetchFailed(err, baseUrl, urlSetting);
      }

      // Federation retry rows (flair#2455): the sender's pending, terminal and
      // malformed retry rows, read through the admin-only /FederationRetries
      // resource. null = unverifiable (the read failed), like peers.
      let retries: { pending: any[]; terminal: any[]; malformed: any[] } | null = null;
      let retriesErr: any = null;
      try {
        const r = await api("GET", "/FederationRetries", undefined, { baseUrl });
        retries = { pending: r.pending ?? [], terminal: r.terminal ?? [], malformed: r.malformed ?? [] };
      } catch (err) {
        retriesErr = err;
      }

      // Auth-shaped failures stay FATAL even when the other read succeeded:
      // both endpoints sit behind the same allowAdmin gate, so a 401/403 is a
      // property of the session's credentials, not of one endpoint — and
      // degrading it to "unverifiable" would swallow the actionable remedy
      // (flair#634's UX, kept). Only non-auth failures degrade independently.
      // Both reads failed → nothing to render at all. Either way keep the
      // classic failure UX (auth remedy when it's an auth problem), exit
      // non-zero.
      if ((instanceErr && peersErr) || isFederationStatusAuthFailure(instanceErr) || isFederationStatusAuthFailure(peersErr)) {
        const primaryErr = instanceErr ?? peersErr;
        const msg = String(primaryErr.message ?? primaryErr);
        if (isFederationStatusAuthRemedy(primaryErr)) {
          console.error(`${render.icons.error} federation status requires auth.`);
          console.error(`  ${render.wrap(render.c.dim, "Set one of:")}`);
          console.error(`    ${render.wrap(render.c.cyan, "FLAIR_AGENT_ID=<your-agent-id>")}     ${render.wrap(render.c.dim, "(Ed25519 — uses ~/.flair/keys/<id>.key)")}`);
          console.error(`    ${render.wrap(render.c.cyan, "FLAIR_ADMIN_PASS=<admin-password>")}  ${render.wrap(render.c.dim, "(admin Basic auth, remote targets)")}`);
          console.error(`    ${render.wrap(render.c.cyan, "FLAIR_TOKEN=<bearer>")}               ${render.wrap(render.c.dim, "(legacy)")}`);
          process.exit(1);
        }
        console.error(`${render.icons.error} ${msg}`);
        process.exit(1);
      }

      // Driver state (flair#922). Computed from the LOCAL service manager, so
      // it is only meaningful when the CLI is pointed at the local instance —
      // and only when the peer read succeeded: the verdict is derived from
      // peer contact, so with peers unverifiable it would be a confident claim
      // built on no data.
      let driver: import("../federation/scheduler.js").SchedulerStatus | null = null;
      let assessment: import("../federation/scheduler.js").DriverAssessment | null = null;
      if (peers !== null && driverCheckAppliesTo(opts)) {
        try {
          const { schedulerStatus, assessDriver } = await import("../federation/scheduler.js");
          driver = schedulerStatus();
          let lastSyncAt: string | null = null;
          for (const p of peers) {
            if (!p?.lastSyncAt) continue;
            const t = Date.parse(p.lastSyncAt);
            if (Number.isFinite(t) && (lastSyncAt === null || t > Date.parse(lastSyncAt))) {
              lastSyncAt = new Date(t).toISOString();
            }
          }
          assessment = assessDriver({
            installed: driver.installed,
            active: driver.active,
            intervalSeconds: driver.intervalSeconds,
            lastSyncAt,
            now: Date.now(),
          });
        } catch {
          // An unsupported platform (neither darwin nor linux) or an
          // unreadable unit must not take down `federation status` — the peer
          // table is still the primary output.
          driver = null;
          assessment = null;
        }
      }

      if (mode === "json") {
        console.log(render.asJSON({
          instance,
          peers,
          retries,
          driver,
          driverAssessment: assessment,
          // flair#1233: name what could not be read, so a partial result is
          // distinguishable from "verified absent" (instance/peers stay null
          // when their read failed).
          ...(instanceErr || peersErr || retriesErr
            ? {
                unverifiable: {
                  ...(instanceErr ? { instance: String(instanceErr.message ?? instanceErr) } : {}),
                  ...(peersErr ? { peers: String(peersErr.message ?? peersErr) } : {}),
                  ...(retriesErr ? { retries: String(retriesErr.message ?? retriesErr) } : {}),
                },
              }
            : {}),
        }));
        return;
      }

      console.log(render.wrap(render.c.bold, "Federation"));
      if (instance) {
        const statusColor = instance.status === "active" ? render.c.green : render.c.yellow;
        console.log(render.kv("Instance", `${instance.id}  ${render.wrap(render.c.dim, `(${instance.role})`)}`));
        console.log(render.kv("Public key", render.wrap(render.c.dim, instance.publicKey)));
        console.log(render.kv("Status", render.wrap(statusColor, instance.status)));

        // flair#1233 degraded marker — actor + state + remedy. The server sets
        // signingKeyAvailable (runtime-only) on GET /FederationInstance; only
        // an explicit false fires this. Older servers omit the field, which
        // proves nothing either way, so no marker.
        if (instance.signingKeyAvailable === false) {
          console.log();
          console.log(`${render.icons.warn} ${render.wrap(render.c.yellow, "Signing key unavailable — the server could not store or read this instance's private key.")}`);
          console.log(`  ${render.wrap(render.c.dim, "Reads (this status) still work; pair/sync signing on that instance will fail until the keystore is fixed.")}`);
          console.log(`  ${render.wrap(render.c.cyan, "Fix on the server: make $HOME/.flair/keys (under the Harper process's HOME) a directory writable by the Harper process, mode 0700. If the key was never stored, re-key: delete the Instance row and re-pair.")}`);
        }
      } else {
        // Instance read failed but peers succeeded — render what we have.
        console.log(render.kv("Instance", `${render.icons.warn} unverifiable — ${render.wrap(render.c.dim, String(instanceErr?.message ?? instanceErr))}`));
      }

      // Federation retry rows (flair#2455): the sender's retry bookkeeping per
      // peer, table and record. Rendered after the peer table, and also on the
      // two early returns below (no peers configured; a peer read that fails
      // while the instance read succeeds). The fatal exits above (an instance or
      // peer read auth failure, or both those reads failing) render nothing. A
      // retry-row read that fails, including on auth, renders the section as
      // unverifiable and does not by itself make the command exit non-zero.
      // No production sender path creates rows yet; admin-written rows show.
      // Once the sender is active, it re-offers pending rows; a terminal row
      // ended with a named resolution; a malformed row breaks a sender
      // convention and is never transitioned.
      const renderRetrySection = (): void => {
        if (retriesErr) {
          console.log();
          console.log(`${render.icons.warn} ${render.wrap(render.c.yellow, "Federation retries unverifiable — the retry read failed.")}`);
          console.log(`  ${render.wrap(render.c.dim, String(retriesErr?.message ?? retriesErr))}`);
          return;
        }
        if (!retries || (retries.pending.length === 0 && retries.terminal.length === 0 && retries.malformed.length === 0)) return;
        console.log();
        console.log(render.wrap(render.c.bold, "Federation retries"));
        const retryCols: render.TableColumn[] = [
          { label: "state", key: "state" },
          { label: "peer", key: "peerId" },
          { label: "table", key: "table" },
          { label: "id", key: "id" },
          { label: "reason", key: "reason", format: (v) => String(v ?? "—") },
          { label: "attempts", key: "attempts", format: (v) => String(v ?? "—") },
          { label: "bound", key: "bound", format: (v) => String(v ?? "—") },
          { label: "resolution", key: "resolution", format: (v) => String(v ?? "—") },
        ];
        if (retries.pending.length > 0 || retries.terminal.length > 0) {
          console.log(render.table(retryCols, [...retries.pending, ...retries.terminal] as Array<Record<string, unknown>>));
        }
        if (retries.malformed.length > 0) {
          console.log();
          console.log(`${render.icons.warn} ${render.wrap(render.c.yellow, `${retries.malformed.length} malformed retry row${retries.malformed.length === 1 ? "" : "s"}: not pending, never transitioned.`)}`);
          const malformedCols: render.TableColumn[] = [
            { label: "problem", key: "problem" },
            { label: "key", key: "key", format: (v) => String(v ?? "—") },
            { label: "state", key: "state", format: (v) => String(v ?? "—") },
          ];
          console.log(render.table(malformedCols, retries.malformed as Array<Record<string, unknown>>));
        }
      };

      if (peers === null) {
        // Peer read failed but the instance rendered — say so explicitly
        // instead of aborting: "unverifiable" is a different claim from "no
        // peers", and conflating them is how hub state became unobservable.
        console.log();
        console.log(`${render.icons.warn} ${render.wrap(render.c.yellow, "Peers unverifiable — the peer read failed. This says nothing about whether peers exist or sync runs.")}`);
        console.log(`  ${render.wrap(render.c.dim, String(peersErr?.message ?? peersErr))}`);
        renderRetrySection();
        return;
      }

      const renderDriver = (): void => {
        if (!assessment) return;
        const icon = assessment.verdict === "driving" || assessment.verdict === "external-driver"
          ? render.icons.ok
          : assessment.verdict === "unknown"
            ? render.icons.info
            : render.icons.warn;
        const color = assessment.verdict === "driving" || assessment.verdict === "external-driver"
          ? render.c.green
          : assessment.verdict === "unknown"
            ? render.c.dim
            : render.c.yellow;
        console.log();
        console.log(`${icon} ${render.wrap(color, assessment.headline)}`);
        console.log(`  ${render.wrap(render.c.dim, assessment.detail)}`);
        if (assessment.remedy) console.log(`  ${render.wrap(render.c.cyan, assessment.remedy)}`);
      };

      if (peers.length === 0) {
        console.log(`\n${render.icons.info} ${render.wrap(render.c.dim, "No peers configured. Use 'flair federation pair' to connect to a hub.")}`);
        // Without peers a missing driver is no finding. One that runs without its files is (flair#3618).
        if (assessment?.verdict === "driver-without-files") renderDriver();
        renderRetrySection();
        return;
      }

      // Print the driver line BEFORE the per-peer table: "is anything running
      // sync at all" is the question that decides how to read everything
      // below it.
      renderDriver();

      const now = Date.now();
      const formatPeerAge = (iso: string | null, refNow: number, staleAfterMs: number): string => {
        if (!iso) return render.wrap(render.c.red, "never");
        const t = Date.parse(iso);
        if (!Number.isFinite(t)) return render.wrap(render.c.red, "never");
        const ageMs = refNow - t;
        const ageStr = ageMs < 60_000 ? "<1m ago"
          : ageMs < 3_600_000 ? `${Math.floor(ageMs / 60_000)}m ago`
          : ageMs < 86_400_000 ? `${Math.floor(ageMs / 3_600_000)}h ago`
          : `${Math.floor(ageMs / 86_400_000)}d ago`;
        const stale = ageMs > staleAfterMs;
        return render.wrap(stale ? render.c.yellow : render.c.dim, ageStr);
      };
      console.log();
      const cols: render.TableColumn[] = [
        { label: "peer", key: "id" },
        { label: "role", key: "role", format: (v) => String(v ?? "—") },
        {
          label: "status",
          key: "status",
          format: (v) => {
            const s = String(v ?? "—");
            const color = isPeerMemberStatus(s) ? render.c.green : s === PEER_STATUS.REVOKED ? render.c.red : render.c.yellow;
            return render.wrap(color, s);
          },
        },
        {
          // Liveness: "did we hear from this peer recently?" Updates on every
          // contact, even when 100% of records were skipped. See flair#444.
          label: "last_sync",
          key: "lastSyncAt",
          format: (v) => formatPeerAge(v as string | null, now, 86_400_000),
        },
        {
          // Progress: "did data actually flow in?" Updates only when merged>0.
          // Diverging from last_sync means contact-yes but data-no — investigate.
          label: "last_merge",
          key: "lastMergeAt",
          format: (v) => formatPeerAge(v as string | null, now, 86_400_000),
        },
        {
          label: "relay",
          key: "relayOnly",
          format: (v) => (v ? render.wrap(render.c.cyan, "yes") : render.wrap(render.c.dim, "no")),
        },
      ];
      console.log(render.table(cols, peers as Array<Record<string, unknown>>));

      renderRetrySection();

      // Stale warning is gated on lastMergeAt (real progress), not lastSyncAt.
      // A peer that "syncs" every 5min but hasn't merged a record in 24h is
      // exactly the failure mode we want surfaced.
      const haveStale = peers.some((p: any) => {
        const cursor = p.lastMergeAt ?? p.lastSyncAt;
        if (!cursor) return true;
        const t = Date.parse(cursor);
        return !Number.isFinite(t) || (now - t) > 86_400_000;
      });
      if (haveStale) {
        console.log();
        // The staleness warning used to fire identically whether sync was
        // running and the peer was unreachable, or nothing had run sync since
        // the day the spoke was paired (flair#922). Those need opposite
        // actions, so the remedy is now chosen by the driver verdict instead
        // of always pointing at SyncLog.
        const noDriver = assessment?.verdict === "no-driver" || assessment?.verdict === "driver-inactive";
        const remedy = noDriver
          ? "Nothing is driving sync — see the driver line above. Run 'flair federation sync enable'."
          : "Check skippedReasons in SyncLog or run 'flair federation sync'.";
        console.log(`${render.icons.warn} ${render.wrap(render.c.yellow, "One or more peers haven't merged a record in >24h.")} ${render.wrap(render.c.dim, remedy)}`);
      }

      const haveContactButNoMerge = peers.some((p: any) => {
        if (!p.lastSyncAt || !Number.isFinite(Date.parse(p.lastSyncAt))) return false;
        if ((now - Date.parse(p.lastSyncAt)) > 3_600_000) return false; // only recent contact
        // Contact within the last hour, but no merge ever (or stale by >1h)
        if (!p.lastMergeAt) return true;
        const tm = Date.parse(p.lastMergeAt);
        return !Number.isFinite(tm) || (now - tm) > 3_600_000;
      });
      if (haveContactButNoMerge && !haveStale) {
        console.log();
        console.log(`${render.icons.warn} ${render.wrap(render.c.yellow, "Peer contact is fresh but no records merged in the last hour.")} ${render.wrap(render.c.dim, "Possible silent-skip scenario — check SyncLog.skippedReasons.")}`);
      }
    });

  // `flair federation reachability` — probe local instance + all paired peers.
  // Productizes flair#695: a single command that tells
  // you whether memories CAN flow across the federation right now. Read-only;
  // no mutations, no side effects beyond a single tagged status read per peer.
  federation
    .command("reachability")
    .description("Probe local Flair + each paired peer for reachability (read-only)")
    .option("--port <port>", "Harper HTTP port")
    .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET)")
    .option("--quiet", "Suppress output on full success")
    .option("--json", "Emit machine-readable JSON instead of text")
    .option("--peer-timeout <seconds>", "HTTP timeout per peer probe (default 5)", "5")
    .action(async (opts: any) => {
      const target = resolveTarget(opts);
      const baseUrl = target ? target.replace(/\/$/, "") : undefined;
      const timeoutMs = (Number(opts.peerTimeout) || 5) * 1000;
      type Result = { host: string; port: number | null; status: "ok" | "fail" | "skip"; detail: string };
      const results: Result[] = [];

      // 1. Local probe.
      try {
        const inst = await api("GET", "/FederationInstance", undefined, baseUrl ? { baseUrl } : undefined);
        results.push({ host: "local", port: null, status: "ok", detail: `instance ${inst.id} (${inst.role}, ${inst.status})` });
      } catch (e: any) {
        results.push({ host: "local", port: null, status: "fail", detail: e.message });
      }

      // 2. Per-peer probes. For each peer with an `endpoint` (URL), probe it.
      // Peers without an endpoint are reverse-tunnel-paired (the spoke can't
      // reach the hub directly without the tunnel) and we skip.
      let peers: any[] = [];
      try {
        const r = await api("GET", "/FederationPeers", undefined, baseUrl ? { baseUrl } : undefined);
        peers = r.peers ?? [];
      } catch (e: any) {
        results.push({ host: "/FederationPeers", port: null, status: "fail", detail: formatPeerReadError(e) });
      }

      for (const p of peers) {
        const endpoint = p.endpoint as string | undefined;
        if (!endpoint) {
          results.push({ host: p.id, port: null, status: "skip", detail: `${p.role ?? "—"} (no endpoint — needs tunnel)` });
          continue;
        }
        // Any HTTP response (including 401) means the peer is reachable + responding.
        // We're checking the network path, not auth; 401 is expected for unauth probes.
        // Use new URL() to avoid path-swallowing when endpoint includes a query
        // (Sherlock review on #314).
        let probeUrl: URL;
        try {
          probeUrl = new URL("/Health", endpoint);
        } catch {
          results.push({ host: p.id, port: null, status: "fail", detail: `${p.role ?? "—"} invalid endpoint URL` });
          continue;
        }
        if (probeUrl.protocol !== "http:" && probeUrl.protocol !== "https:") {
          results.push({ host: p.id, port: null, status: "fail", detail: `${p.role ?? "—"} unsupported protocol ${probeUrl.protocol}` });
          continue;
        }
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), timeoutMs);
          const res = await sendFetch(probeUrl, { signal: ctrl.signal, long: timeoutMs > FETCH_WAIT_LIMIT_MS });
          clearTimeout(t);
          // The status is the answer: an unread body can keep the process open.
          await res.body?.cancel().catch(() => {});
          results.push({ host: p.id, port: null, status: "ok", detail: `${p.role ?? "—"} HTTP ${res.status}` });
        } catch (e: any) {
          const msg = e.name === "AbortError" ? `timeout after ${opts.peerTimeout}s` : e.message;
          results.push({ host: p.id, port: null, status: "fail", detail: `${p.role ?? "—"} ${msg}` });
        }
      }

      const failures = results.filter(r => r.status === "fail").length;

      if (opts.json) {
        console.log(JSON.stringify({ ts: new Date().toISOString(), failures, results }, null, 2));
      } else if (!(opts.quiet && failures === 0)) {
        console.log(`── Flair reachability — ${new Date().toISOString()} ──`);
        for (const r of results) {
          const tag = r.status === "ok" ? "OK  " : r.status === "skip" ? "SKIP" : "FAIL";
          console.log(`${tag} ${r.host.padEnd(40)} ${r.detail}`);
        }
        if (failures > 0) {
          console.log(`── ${failures} path(s) FAILED ──`);
        } else {
          console.log("── all reachable ──");
        }
      }

      if (failures > 0) process.exit(1);
    });

  addAdminPassOptions(
    federation
      .command("pair <hub-url>")
      .description("Pair this spoke with a hub instance")
      .option("--port <port>", "Harper HTTP port"),
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--token <token>", "One-time pairing token from hub admin (env: FLAIR_PAIRING_TOKEN) [deprecated: use --token-from]")
    .option("--token-from <file>", "Read bootstrap triple from JSON file (use '-' for stdin)")
    .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET)")
    .option("--ops-target <url>", "Explicit ops API URL (env: FLAIR_OPS_TARGET; bypasses port derivation)")
    .action(async (hubUrlArg: string, opts: any) => {
      // Strip trailing slashes once, before the hub URL is used or stored, so a
      // trailing slash on the typed URL does not add an empty path segment to
      // the appended pairing route or the stored hub-peer endpoint.
      const hubUrl = normalizeHubUrl(hubUrlArg);
      // flair#1873: resolve the SPOKE admin credential FIRST, before any
      // request. `--admin-pass-file` is read in-process (mode 0600 enforced),
      // so a refusal sends nothing anywhere; combining it with --admin-pass is
      // a usage error. The value is written back into opts.adminPass, which the
      // ops preflight and the signing-key fallback below both read.
      const adminPass = resolveFederationAdminPass(
        opts,
        envAdminPass(),
      );
      // One URL for the identity GET and the named error. resolveBaseUrl
      // honors --target / --url / a typed --port / FLAIR_TARGET / FLAIR_URL —
      // the same host the GET actually probes (do not cite resolveBaseUrl only
      // in the rewriter while api() falls through to resolveHttpPort({})).
      const identityUrl = resolveBaseUrl(opts).replace(/\/$/, "");
      // A typed --port resolves to a loopback URL on this host, so the side is
      // whatever URL is actually contacted, not whether a target was set.
      const remoteInstance = !isLocalBase(identityUrl);
      // Set immediately before the hub's FederationPair request, so the outer
      // catch can say whether the one-time token may already be consumed.
      let hubContacted = false;
      try {
        // flair#820: the identity GET is pair's first step and is allowAdmin.
        // This refusal comes from the spoke identity GET at identityUrl, before
        // the hub handshake.
        // Rewrite Harper's raw AccessViolation into a named role/grant error.
        let instance: any;
        try {
          // flair#1873: hand the identity GET the credential the operator
          // provided (--admin-pass-file / --admin-pass), not only baseUrl — a
          // protected instance refuses this allowAdmin GET before pair ever
          // reaches the authenticated ops preflight.
          instance = await api("GET", "/FederationInstance", undefined, {
            baseUrl: identityUrl,
            explicitAdminPass: opts.adminPass,
            adminUser: opts.adminUser,
          });
        } catch (err: unknown) {
          throw rewriteFederationPairLocalAccessError(err, {
            url: redactUrl(identityUrl),
            side: remoteInstance ? "REMOTE" : "LOCAL",
            agentId: process.env.FLAIR_AGENT_ID,
          });
        }
        console.log(`${remoteInstance ? "Remote" : "Local"} instance: ${instance.id} (${instance.role})`);

        // Determine token source: --token-from wins if both specified
        if (opts.tokenFrom && opts.token) {
          console.error("warning: --token-from takes precedence over --token. The --token flag is deprecated; use --token-from <file> instead.");
        }

        let pairingToken: string;
        let authHeader: string | undefined;

        if (opts.tokenFrom) {
          // ── Bootstrap triple path (--token-from) ──
          const triple = parseTokenFromFile(opts.tokenFrom);
          pairingToken = triple.token;
          authHeader = `Basic ${Buffer.from(`${triple.user}:${triple.password}`).toString("base64")}`;
          console.log(`Using bootstrap user: ${triple.user}`);
        } else if (opts.token) {
          // ── Bare token path (--token) — deprecated ──
          pairingToken = opts.token || process.env.FLAIR_PAIRING_TOKEN;
          console.error("warning: --token is deprecated. Use --token-from <file> to keep credentials out of shell history.");

          // Warning: inline token may leak to shell history.
          const tokenFromEnv = !opts.token && !!process.env.FLAIR_PAIRING_TOKEN;
          if (shouldShowInlineSecretWarning(opts.token, tokenFromEnv, new Set(["--token"]), "--token")) {
            console.error(
              "warning: --token passed inline. Consider --token-from <file> or FLAIR_PAIRING_TOKEN env " +
              "to keep secrets out of shell history."
            );
          }
        } else {
          console.error("Error: --token or --token-from is required. Ask the hub admin to run 'flair federation token' and provide the token.");
          process.exit(1);
        }

        // flair#1875: the SPOKE admin credential was resolved at the top of this
        // action (flair#1873) and preflighted BEFORE any request that consumes the
        // one-time token. The hub's FederationPair burns the token, so a missing or
        // refused admin credential must be caught here — while the token is still
        // valid — not after the hub has already paired us. Zero hub requests happen
        // on this path.
        if (!adminPass) {
          console.error(
            "Error: refusing to contact the hub: the local hub-peer record needs admin auth to write — " +
            "pass --admin-pass-file (preferred), --admin-pass, or set FLAIR_ADMIN_PASS / HDB_ADMIN_PASSWORD (the SPOKE admin password), then re-run pair. " +
            NOTHING_SENT_TO_HUB
          );
          process.exit(1);
        }
        const opsEndpoint = resolveEffectiveOpsUrl(opts) ?? `http://127.0.0.1:${resolveOpsPort(opts)}`;
        const safeOps = redactUrl(opsEndpoint);
        // The spoke admin password goes to the ops endpoint only through this
        // command's credential guard (flair#3232); a refusal ends the command.
        const opsFetch = federationOpsFetcher(opts, opsEndpoint, adminPass);

        // Preflight the credential against the LOCAL ops API before the hub
        // request. user_info reports the credential's own role/permissions, so
        // this proves it can WRITE flair.Peer — a read-only credential can search
        // but is refused by the upsert, and by then the hub has burned the token.
        let preflightRes: Awaited<ReturnType<typeof fetch>>;
        try {
          preflightRes = await opsFetch(`${opsEndpoint}/`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ operation: "user_info" }),
            signal: AbortSignal.timeout(10_000),
          });
        } catch (err) {
          if (err instanceof InstanceGuardRefusal) {
            console.error(`Error: ${err.message} ${NOTHING_SENT_TO_HUB}`);
            process.exit(1);
          }
          // Never print err.message: a rejected fetch to the user-supplied ops
          // URL can carry the full URL (credentials included) in its message.
          console.error(
            `Error: could not reach the local ops API at ${safeOps} to preflight the spoke admin credential ` +
            `(${fetchErrorLabel(err)}). ${NOTHING_SENT_TO_HUB}`
          );
          process.exit(1);
        }
        if (preflightRes.status === 401 || preflightRes.status === 403) {
          console.error(
            `Error: the spoke admin credential was refused by the local ops API (${preflightRes.status}). ${NOTHING_SENT_TO_HUB}`
          );
          process.exit(1);
        }
        if (!preflightRes.ok) {
          console.error(
            `Error: the local ops API at ${safeOps} answered ${preflightRes.status} to user_info. ${NOTHING_SENT_TO_HUB}`
          );
          process.exit(1);
        }
        const userInfo = (await preflightRes.json().catch(() => null)) as any;
        const rolePermission = userInfo?.role?.permission;
        if (rolePermission === undefined || rolePermission === null) {
          console.error(`Error: user_info returned no role information. ${NOTHING_SENT_TO_HUB}`);
          process.exit(1);
        }
        // super_user is the supported credential. For a non-super_user role this
        // checks TABLE-level grants only (flair.Peer insert+update) plus the
        // operations allowlist; it cannot see attribute-level grants, so a role
        // with table access but restricted attributes still passes here and the
        // upsert may fail later (reported on the consumed-token path).
        if (!canWritePeerPermission(rolePermission)) {
          const roleName = userInfo?.role?.role ?? userInfo?.role?.name ?? "(unknown)";
          console.error(
            `Error: the spoke admin credential cannot write the Peer table (role ${roleName}). ${NOTHING_SENT_TO_HUB}`
          );
          process.exit(1);
        }

        // Load secret key and sign the pairing request.
        const secretKey = await loadInstanceSecretKey(instance.id, opts);
        const pairBody: Record<string, any> = {
          instanceId: instance.id,
          publicKey: instance.publicKey,
          role: "spoke",
          pairingToken,
        };
        const signedBody = signBodyFresh(pairBody, secretKey);

        const fetchHeaders: Record<string, string> = { "Content-Type": "application/json" };
        if (authHeader) {
          fetchHeaders.Authorization = authHeader;
        }

        let res: Awaited<ReturnType<typeof fetch>>;
        try {
          hubContacted = true;
          res = await fetch(`${hubUrl}/FederationPair`, {
            method: "POST",
            headers: fetchHeaders,
            body: JSON.stringify(signedBody),
          });
        } catch (err) {
          // A rejected fetch to the user-supplied hub URL: name the error, never
          // print its message (it can carry the URL). The request was sent, so
          // the token may already be consumed.
          console.error(
            `Error: could not reach the hub at ${redactUrl(hubUrl)} (${fetchErrorLabel(err)}). ${PAIR_TOKEN_MAYBE_CONSUMED}`
          );
          process.exit(1);
        }

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          const hubDenial = rewriteFederationPairHubAccessError(res.status, redactUrl(hubUrl), text);
          if (hubDenial) {
            console.error(`Error: ${hubDenial.message}`);
            process.exit(1);
          }
          console.error(`Pairing failed: ${res.status} ${text}`);
          process.exit(1);
        }

        const result = await res.json() as any;

        // flair#822: fail-closed. Pair already returns instance.{id,publicKey}
        // when the hub has a FederationInstance row. A missing key means that
        // row was absent (#839) — ERROR, never store "". Do not GET
        // /FederationInstance: bootstrap Basic cannot read it (allowAdmin),
        // and a successful GET find-or-creates a hub Instance. A spoke Peer
        // write does not provision the hub row.
        const resolvedHub = resolveHubPeerIdentity(result);
        if (resolvedHub.ok === false) {
          console.error(`Error: ${resolvedHub.error}`);
          process.exit(1);
        }
        console.log(`✅ Paired with hub: ${resolvedHub.peer.id}`);

        // Record the hub as our local peer. This is REQUIRED, not optional:
        // `flair federation sync` reads the Peer table to find the hub, so
        // without this record sync reports "No hub peer configured" and silently
        // never runs. Previously this was gated on `if (adminPass)` and the write
        // result was never checked — pairing with only an agent key (or a failed
        // upsert) left no peer behind a misleadingly green "✅ Paired".
        // flair#1875: the admin credential was resolved and preflighted BEFORE the
        // hub request, so reaching here means it was accepted. A rejected write
        // (or a failed upsert) is a genuine post-pair failure: the token is gone.
        let peerRes: Awaited<ReturnType<typeof fetch>>;
        try {
          peerRes = await opsFetch(`${opsEndpoint}/`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              operation: "upsert", database: "flair", table: "Peer",
              records: [{
                id: resolvedHub.peer.id,
                publicKey: resolvedHub.peer.publicKey,
                role: "hub", endpoint: hubUrl, status: "paired",
                pairedAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              }],
            }),
            signal: AbortSignal.timeout(10_000),
          });
        } catch (err) {
          if (err instanceof InstanceGuardRefusal) {
            console.error(`Error: paired on the hub, but the local hub-peer record was not written: ${err.message} ${PAIR_TOKEN_CONSUMED}`);
            process.exit(1);
          }
          // A THROWN upsert (network error) after the hub returned 200 is the same
          // post-pair failure as an HTTP error: the token is already consumed.
          // Name the error, never print its message (the ops URL is user-supplied).
          console.error(
            `Error: paired on the hub, but writing the local hub-peer record failed ` +
            `(${fetchErrorLabel(err)}). ${PAIR_TOKEN_CONSUMED}`
          );
          process.exit(1);
        }
        if (!peerRes.ok) {
          const text = await peerRes.text().catch(() => "");
          console.error(
            `Error: paired on the hub, but writing the local hub-peer record failed ` +
            `(${peerRes.status} ${text.slice(0, 200)}). ${PAIR_TOKEN_CONSUMED}`
          );
          process.exit(1);
        }
        console.log(`✅ Recorded hub as local peer: ${resolvedHub.peer.id} → ${hubUrl}`);
      } catch (err: any) {
        // A rejected fetch to a user-supplied URL can carry the full URL —
        // credentials included — in err.message, so for fetch-shaped errors
        // print the code/name instead. Append whether the hub was contacted: if
        // the identity GET (or anything before the hub fetch) failed, nothing
        // reached the hub and the token is untouched.
        const tail = hubContacted ? PAIR_TOKEN_CONSUMED : NOTHING_SENT_TO_HUB;
        const name = typeof err?.name === "string" ? err.name : "";
        const fetchShaped = name === "TypeError" || name === "AbortError" || name === "TimeoutError";
        console.error(`Error: ${fetchShaped ? fetchErrorLabel(err) : redactMessage(String(err?.message ?? err))}. ${tail}`);
        process.exit(1);
      }
    });

  addAdminPassOptions(
    federation
      .command("token")
      .description("Generate a one-time pairing token (run on the hub)")
      .option("--port <port>", "Harper HTTP port"),
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--ttl <minutes>", "Token TTL in minutes (default: 60)", "60")
    .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET)")
    .option("--ops-target <url>", "Explicit ops API URL (env: FLAIR_OPS_TARGET; bypasses port derivation)")
    .option("--format <format>", "Output format: json (default) or text (bare token, deprecated)", "json")
    .action(async (opts: any) => {
      const target = resolveTarget(opts);
      const baseUrl = target ? target.replace(/\/$/, "") : undefined;
      try {
        const token = randomBytes(24).toString("base64url");
        const ttlMinutes = parseInt(opts.ttl, 10) || 60;
        const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();

        const opsEndpoint = resolveEffectiveOpsUrl(opts) ?? `http://127.0.0.1:${resolveOpsPort(opts)}`;
        // flair#1873: read --admin-pass-file in-process (mode 0600 enforced);
        // an explicit --admin-pass-file or --admin-pass overrides FLAIR_ADMIN_PASS,
        // and file+flag is a usage error.
        const adminPass = resolveFederationAdminPass(opts, process.env.FLAIR_ADMIN_PASS);
        // The admin password goes to the ops endpoint only through this
        // command's credential guard (flair#3232); a refusal ends the command.
        const opsFetch = federationOpsFetcher(opts, opsEndpoint, adminPass);

        await makeHubReadyToPair(opts, opsEndpoint, opsFetch, adminPass);

        // 1. Persist the PairingToken record
        const opsRes = await opsFetch(`${opsEndpoint}/`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "upsert", database: "flair", table: "PairingToken",
            records: [{
              id: token,
              createdAt: new Date().toISOString(),
              expiresAt,
            }],
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!opsRes.ok) {
          const detail = await opsRes.text().catch(() => "");
          // Harper's error body can echo the upsert's record, whose `id` IS the
          // pairing token. Cut the token id to its prefix before it reaches the
          // thrown message, which this command's catch prints (flair#1902).
          throw new Error(
            `Failed to persist pairing token (${opsRes.status}): ${redactTokenMessage(detail || "no body", [token])}`,
          );
        }

        // 2. Create bootstrap user for this token
        const bootstrapPassword = randomBytes(32).toString("base64url");
        const bootstrapUsername = `pair-bootstrap-${token.slice(0, 8)}`;

        let addUserRes: Response;
        try {
          addUserRes = await opsFetch(`${opsEndpoint}/`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              operation: "add_user",
              username: bootstrapUsername,
              password: bootstrapPassword,
              role: "flair_pair_initiator",
              active: true,
            }),
            signal: AbortSignal.timeout(10_000),
          });
        } catch (err: any) {
          if (err instanceof InstanceGuardRefusal) {
            // The first refusal ends the command: no rollback request is sent.
            console.error(
              `Pairing token ${token.slice(0, 8)}… was written but not rolled back: the admin credential was refused before add_user. ` +
              `Check the PairingToken table.`,
            );
            throw err;
          }
          // Network failure creating bootstrap user — roll back PairingToken. The
          // rollback outcome is an ADDITIONAL line; the command still exits on the
          // original (network) failure below.
          console.error(await rollbackPairingToken(opsEndpoint, opsFetch, token));
          throw new Error(`Failed to create bootstrap user (network): ${err.message}`);
        }

        if (!addUserRes.ok) {
          // add_user failed — roll back PairingToken so the two stay in sync. The
          // rollback outcome is an ADDITIONAL line; the command still exits on the
          // original add_user failure below.
          console.error(await rollbackPairingToken(opsEndpoint, opsFetch, token));
          const detail = await addUserRes.text().catch(() => "");
          throw new Error(`Failed to create bootstrap user (${addUserRes.status}): ${detail || "no body"}`);
        }

        // 3. Output
        const format = (opts.format ?? "json").toLowerCase();
        if (format === "text") {
          process.stderr.write(`[DEPRECATION] --format text is deprecated. Default output is now JSON.\n`);
          console.log(token);
        } else {
          console.log(JSON.stringify({ token, user: bootstrapUsername, password: bootstrapPassword, expiresAt }, null, 2));
        }
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  const federationSync = addSharedCredentialOptions(
    federation
      .command("sync")
      .description("Push local changes to the hub (one-shot). Subcommands manage the scheduled driver.")
      .option("--port <port>", "Harper HTTP port")
      .option("--ops-port <port>", "Harper operations API port")
      .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET)")
      .option("--ops-target <url>", "Explicit ops API URL (env: FLAIR_OPS_TARGET; bypasses port derivation)"),
  ).action(async (opts: any) => {
      // --admin-pass-file resolves into the same `adminPass` slot the inline
      // flag uses, so the scheduler never has to embed a secret in a unit file.
      const r = await runFederationSyncOnce(opts);
      if (r.error) {
        console.error(`Error: ${r.error.message}`);
        process.exit(1);
      }
    });

  // ─── flair federation sync enable | disable | status ────────────────────────
  // The supervised driver (flair#922). Federation had no automatic driver at
  // all: `sync` is one-shot and `watch` is a foreground loop that dies with its
  // terminal, so every operator paired a spoke, saw one successful sync, and
  // then silently stopped syncing.
  //
  // Shape deliberately mirrors `flair rem nightly enable|disable|status` —
  // same verbs, same platform coverage (launchd on macOS, systemd --user timer
  // on Linux), same "never claim success before activation succeeded" rule.
  // Strategy is a PERIODIC ONE-SHOT rather than a supervised long-lived
  // watcher; the reasoning is in src/federation/scheduler.ts's header.

  federationSync
    .command("enable")
    .description("Install the sync driver (launchd on macOS, systemd timer on Linux)")
    .option("--interval <seconds>", `Seconds between syncs (default ${FEDERATION_SYNC_DEFAULT_INTERVAL})`, String(FEDERATION_SYNC_DEFAULT_INTERVAL))
    // Deliberately NOT `--no-admin-pass-file`: commander treats a `--no-x` flag
    // as the negation of `--x`, and declaring both on one command makes the
    // POSITIVE option silently parse to undefined — `--admin-pass-file /path`
    // would be accepted and dropped, producing a driver that fails auth every
    // cycle with no error anywhere. Verified against commander 14.
    .option("--no-credentials", "Do not wire any credential file into the unit")
    // `--admin-pass-file` and `--target` are NOT redeclared here (flair#926).
    // The parent `flair federation sync` owns both, and commander matches an
    // option against the parent's list before dispatching — so a duplicate
    // declaration here never receives a value, it only makes the option LOOK
    // local. Both flags still work on this command; they arrive via
    // optsWithGlobals() below and are listed under "Global Options" in --help.
    .addHelpText(
      "after",
      "\nCredentials:\n"
        + "  --admin-pass-file defaults to ~/.flair/admin-pass when that file exists.\n"
        + "  The PATH is stored in the unit — never the password.\n",
    )
    .action(async (_opts: any, cmd: any) => {
      // optsWithGlobals(), NOT the action's first argument: `--admin-pass-file`
      // and `--target` are declared on the PARENT (`flair federation sync`), and
      // commander binds their values there. The subcommand's own opts() has no
      // entry for them at all. Reading only the local opts silently dropped
      // `--admin-pass-file <path>` here (flair#923), which installed a driver
      // that failed auth every cycle with no error anywhere. Verified against
      // commander 14; test/unit/cli-option-collisions.test.ts pins the rule.
      const opts = cmd.optsWithGlobals();
      const intervalSeconds = Number(opts.interval);
      if (!Number.isFinite(intervalSeconds)) {
        console.error(`Error: --interval must be a number of seconds (got: ${opts.interval})`);
        process.exit(1);
      }

      // Default to the canonical admin-pass file when it is actually there.
      // Silently wiring a path that does not exist would produce a driver that
      // runs and fails auth every interval — the failure mode this whole issue
      // is about, in a new costume.
      let adminPassFile: string | undefined;
      if (opts.credentials === false) {
        adminPassFile = undefined;
      } else if (typeof opts.adminPassFile === "string" && opts.adminPassFile) {
        adminPassFile = opts.adminPassFile;
      } else {
        const fallback = defaultAdminPassPath();
        adminPassFile = existsSync(fallback) ? fallback : undefined;
      }

      const { enableScheduler, formatEnableReport } = await import("../federation/scheduler.js");
      try {
        const r = enableScheduler({ intervalSeconds, adminPassFile, target: opts.target });
        const { lines, ok } = formatEnableReport(r, { adminPassFile, target: opts.target });
        for (const line of lines) console.log(line);
        if (!ok) process.exit(1);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  federationSync
    .command("disable")
    .description("Remove the sync driver (peers and sync history are preserved)")
    .option("--remove-shim", "Also delete the ~/.flair/bin/flair-federation-sync shim")
    .hook("preAction", (_thisCommand, actionCommand) => applyInheritedAdminPass(actionCommand))
    .action(async (opts: any) => {
      const { disableScheduler, formatDisableReport } = await import("../federation/scheduler.js");
      try {
        const { lines, ok } = formatDisableReport(disableScheduler({ removeShim: !!opts.removeShim }));
        for (const line of lines) console.log(line);
        if (!ok) process.exit(1);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  federationSync
    .command("status")
    .description("Show whether a sync driver is installed and genuinely active")
    // `--port` and `--target` are NOT redeclared here (flair#926) — the parent
    // `flair federation sync` owns them and commander binds them there. They
    // still work on this command, via optsWithGlobals() below.
    .option("--json", "Emit JSON")
    .hook("preAction", (_thisCommand, actionCommand) => applyInheritedAdminPass(actionCommand))
    .action(async (_opts: any, cmd: any) => {
      // See the comment on `enable` above: `--target`/`--port` live on the
      // parent, so commander binds them there and only optsWithGlobals() sees
      // them.
      const opts = cmd.optsWithGlobals();
      const { schedulerStatus, formatStatusReport, assessDriver } = await import("../federation/scheduler.js");
      try {
        const s = schedulerStatus();
        const contact = await latestPeerContact(opts);
        const a = assessDriver({
          installed: s.installed,
          active: s.active,
          intervalSeconds: s.intervalSeconds,
          lastSyncAt: contact.lastSyncAt,
          contactUnknown: contact.error !== null,
          now: Date.now(),
        });
        if (render.resolveOutputMode(opts) === "json") {
          console.log(render.asJSON({ driver: s, assessment: a, lastSyncAt: contact.lastSyncAt, peerReadError: contact.error ? formatPeerReadError(contact.error) : null }));
          return;
        }
        if (contact.error) {
          console.error(`${render.icons.warn} The peer list could not be read, so the last peer contact is unknown: ${formatPeerReadError(contact.error)}`);
        }
        const { lines } = formatStatusReport(s, a);
        for (const line of lines) console.log(line);
      } catch (err: any) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
      }
    });

  addAdminPassOptions(
    federation
      .command("watch")
      .description("Run federation sync in a loop (foreground daemon)")
      .option("--interval <seconds>", "Seconds between syncs", "30")
      .option("--port <port>", "Harper HTTP port"),
    "Admin password",
  )
    .option("--admin-user <name>", "Admin username for Basic auth (env: FLAIR_ADMIN_USER; default: admin)")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--target <url>", "Remote Flair URL")
    .option("--ops-target <url>", "Explicit ops API URL")
    .action(async (opts: any) => {
      await runFederationWatch(opts);
    });

  federation
    .command("prune")
    .description("Remove stale spoke peers (older than --older-than). Hub is never pruned. Default dry-run.")
    .option("--older-than <duration>", "Duration spec (e.g. 30d, 12h, 90m)", "30d")
    .option("--apply", "Actually delete (default is dry-run)")
    .option("--include <pattern>", "Only consider peer IDs starting with this prefix")
    .option("--port <port>", "Harper HTTP port")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--target <url>", "Remote Flair URL")
    .option("--ops-target <url>", "Explicit ops API URL")
    .action(async (opts: any) => {
      const target = resolveTarget(opts);
      const baseUrl = target ? target.replace(/\/$/, "") : undefined;
      const olderThanMs = parseDuration(opts.olderThan);
      if (olderThanMs == null) {
        console.error(`Error: invalid or unsafe --older-than '${opts.olderThan}'. Use forms like 30d, 12h, 90m. Minimum 1 minute.`);
        process.exit(2);
      }
      const cutoff = Date.now() - olderThanMs;

      let peers: any[] = [];
      try {
        const r = await api("GET", "/FederationPeers", undefined, baseUrl ? { baseUrl } : undefined);
        peers = r.peers ?? [];
      } catch (e: any) {
        console.error(`Error fetching peers: ${formatPeerReadError(e)}`);
        process.exit(1);
      }

      const candidates = peers.filter(p => {
        // Hub-protection: never prune. Case-insensitive; null/undefined role is
        // treated as "unknown — refuse to prune to be safe" (Sherlock review on #314).
        const role = (p.role ?? "").toString().toLowerCase();
        if (role === "hub" || role === "") return false;
        // Include filter.
        if (opts.include && !String(p.id ?? "").startsWith(opts.include)) return false;
        // Stale threshold: a peer with NO lastSyncAt is treated as having been
        // born and immediately abandoned — qualifies if it's older than the
        // threshold based on pairedAt instead.
        const ts = p.lastSyncAt ?? p.pairedAt;
        if (!ts) return true; // truly orphaned record — prune candidate.
        return new Date(ts).getTime() < cutoff;
      });

      if (candidates.length === 0) {
        console.log(`flair federation prune: no peers older than ${opts.olderThan} (and not hub) — nothing to do.`);
        return;
      }

      if (!opts.apply) {
        console.log(`── flair federation prune — dry-run (use --apply to delete) ──`);
        console.log(`Would delete ${candidates.length} peer(s) older than ${opts.olderThan}:`);
        for (const p of candidates) {
          const ts = p.lastSyncAt ?? p.pairedAt ?? "never";
          const age = ts === "never" ? "(never synced/paired)" : `${Math.floor((Date.now() - new Date(ts).getTime()) / (24 * 60 * 60 * 1000))}d ago`;
          console.log(`  ${p.id}  ${(p.role ?? "—").padEnd(8)} lastSyncAt ${ts} (${age})`);
        }
        console.log(`Run with --apply to actually delete.`);
        return;
      }

      // Apply path: delete each peer's `flair.Peer` row through the admin-only
      // `/Peer/{id}` REST resource and read it back to confirm it is gone.
      let deleted = 0;
      let errors = 0;
      let unknown = 0;
      const requestOptions = baseUrl ? { baseUrl } : undefined;
      // The DELETE's own body is not evidence, so a 2xx whose body is empty or
      // not JSON must not throw: the server may already have deleted the row.
      const deleteOptions = { ...(requestOptions ?? {}), tolerateUnparsedSuccessBody: true };
      for (const p of candidates) {
        let refusal: ApiHttpError | undefined;
        try {
          await api("DELETE", `/Peer/${encodeRecordId(p.id)}`, undefined, deleteOptions);
        } catch (e: any) {
          if (e instanceof ApiRequestOutcomeUnknown) {
            // An expired request is reported as an unknown outcome, like every
            // other non-GET/HEAD request through the shared REST sender: the client cannot tell
            // whether the server acted. Count it apart from a definite failure
            // and exit 3 for it (unknown outranks a known failure, as rem's
            // `unresolved` does).
            unknown++;
            console.log(`Unknown outcome for ${p.id}: ${e.message}`);
            continue;
          }
          if (e instanceof ApiHttpError) refusal = e;
          else {
            errors++;
            console.log(`Failed to delete ${p.id}: ${e.message}`);
            continue;
          }
        }

        // 404 or a null body means absent; a row means it is still there. A
        // read failure after a successful DELETE is an unknown outcome.
        let present: boolean;
        try {
          const row = await api("GET", `/Peer/${encodeRecordId(p.id)}`, undefined, requestOptions);
          present = row != null;
        } catch (e: any) {
          if (e instanceof ApiHttpError && e.status === 404) present = false;
          else if (refusal) {
            errors++;
            console.log(`Failed to delete ${p.id}: ${refusal.message}`);
            continue;
          } else {
            unknown++;
            console.log(`Unknown outcome for ${p.id}: the delete returned, but reading the row back failed: ${e.message}`);
            continue;
          }
        }

        if (refusal) {
          errors++;
          console.log(`Failed to delete ${p.id}: ${refusal.message}`);
        } else if (!present) {
          deleted++;
          const ts = p.lastSyncAt ?? p.pairedAt ?? "never";
          console.log(`Deleted ${p.id} (last seen ${ts}).`);
        } else {
          errors++;
          console.log(`Failed to delete ${p.id}: the row is still present after the DELETE.`);
        }
      }
      console.log(`${deleted} peer(s) deleted; ${errors} error(s); ${unknown} unknown outcome(s).`);
      if (unknown > 0) process.exit(3);
      if (errors > 0) process.exit(1);
    });

  // ── flair federation instance — the identity row (flair#1883) ────────────
  //
  // A hub's identity is ONE `flair.Instance` row and the pairing-cleanup sweep
  // reads its role. `GET /FederationInstance` find-or-creates one, `flair init
  // --remote` used to insert a SECOND, and everything downstream that took "the
  // first row" then read whichever row the table yielded first. `list` shows the
  // rows; `prune` gets back to one.
  const instanceCmd = federation
    .command("instance")
    .description("Inspect and repair this instance's federation identity row");

  /** The ops endpoint these two subcommands read and write. */
  const instanceOpsEndpoint = (opts: any): OpsEndpoint => {
    // --admin-pass-file resolves into the same `adminPass` slot the inline flag
    // uses (the shared idiom: the secret stays out of ps and shell history).
    const opsUrl = resolveEffectiveOpsUrl(opts) ?? `http://127.0.0.1:${resolveOpsPort(opts)}`;
    const adminPass: string = opts.adminPass ?? process.env.FLAIR_ADMIN_PASS ?? "";
    // The password goes only through this command's credential guard
    // (flair#3232); the endpoint carries no credentials of its own.
    return { opsUrl, fetchImpl: federationOpsFetcher(opts, opsUrl, adminPass) as typeof fetch };
  };

  addSharedCredentialOptions(instanceCmd.command("list"))
    .description("List every Instance row on this instance (a hub should have exactly one)")
    .option("--port <port>", "Harper HTTP port")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET)")
    .option("--ops-target <url>", "Explicit ops API URL (env: FLAIR_OPS_TARGET)")
    .option("--json", "Emit JSON")
    .action(async (opts: any) => {
      let rows: InstanceIdentityRow[];
      try {
        rows = await readInstanceRows(instanceOpsEndpoint(opts));
      } catch (err: any) {
        console.error(`Error: ${err?.message ?? err}`);
        process.exit(1);
      }
      if (opts.json) {
        console.log(JSON.stringify({ rows }, null, 2));
        return;
      }
      if (rows.length === 0) {
        console.log("No Instance rows. This instance has no federation identity yet (it is created on the first `GET /FederationInstance`, or by `flair init --remote`).");
        return;
      }
      console.log(`${rows.length} Instance row(s):`);
      for (const row of rows) console.log(`  ${formatInstanceRow(row)}`);
      if (rows.length > 1) {
        console.log(`\nMore than one row means there is no canonical identity. Keep one and delete the rest:`);
        console.log(`  ${INSTANCE_ROW_PRUNE_REMEDY}`);
      }
    });

  addSharedCredentialOptions(instanceCmd.command("prune"))
    .description("Delete every Instance row except --keep <id> (dry-run by default)")
    .option("--keep <id>", "The Instance row to keep; the rest are deleted")
    .option("--apply", "Actually delete (default is dry-run)")
    .option("--port <port>", "Harper HTTP port")
    .option("--ops-port <port>", "Harper operations API port")
    .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET)")
    .option("--ops-target <url>", "Explicit ops API URL (env: FLAIR_OPS_TARGET)")
    .action(async (opts: any) => {
      const endpoint = instanceOpsEndpoint(opts);
      if (!opts.keep) {
        // No --keep: show what is there. Never guess which row is the identity —
        // the id and key peers know is the operator's fact, not this command's.
        try {
          const rows = await readInstanceRows(endpoint);
          if (rows.length === 0) {
            console.log("No Instance rows — nothing to prune.");
            return;
          }
          console.log(`${rows.length} Instance row(s):`);
          for (const row of rows) console.log(`  ${formatInstanceRow(row)}`);
          console.error(`\nError: --keep <id> is required: name the row to keep.`);
        } catch (err: any) {
          console.error(`Error: ${err?.message ?? err}`);
        }
        process.exit(1);
      }

      let decision: InstancePruneDecision;
      try {
        decision = decideInstancePrune(await readInstanceRows(endpoint), opts.keep);
      } catch (err: any) {
        console.error(`Error: ${err?.message ?? err}`);
        process.exit(1);
      }

      if (decision.kind === "unknown-id") {
        console.error(`Error: --keep ${opts.keep} names no Instance row on this instance. Rows present:`);
        for (const row of decision.rows) console.error(`  ${formatInstanceRow(row)}`);
        process.exit(1);
      }
      if (decision.kind === "nothing") {
        console.log(`Nothing to prune — --keep names the only Instance row this instance has.`);
        return;
      }

      // What a prune must tell the operator (flair#1883 round 3; tense
      // corrected in round 4): a paired peer pinned this instance's identity from
      // the `POST /FederationPair` response, which — while the table held several
      // rows — was whichever row the search yielded first. A peer that paired in
      // that state may have pinned ANY of the rows being deleted, and which one
      // it pinned is NOT determinable here, so the warning does not name one. (The
      // response is a 409 now, so this is history, not the current behaviour — but
      // those peers are still out there.) A peer paired with a deleted identity
      // must re-pair.
      const peerWarnings = prunePeerWarningLines({ drop: decision.drop });

      if (!opts.apply) {
        console.log(`── flair federation instance prune — dry-run (use --apply to delete) ──`);
        console.log(`Keeping ${formatInstanceRow(decision.keep)}`);
        console.log(`Would delete ${decision.drop.length} row(s):`);
        for (const row of decision.drop) console.log(`  ${formatInstanceRow(row)}`);
        for (const line of peerWarnings) console.log(line);
        return;
      }

      try {
        const { dropped } = await pruneInstanceRows(endpoint, opts.keep);
        console.log(`Kept ${decision.keep.id}; deleted ${dropped.length} row(s): ${dropped.join(", ")}`);
        for (const line of peerWarnings) console.log(line);
        console.log("Re-run `flair init --remote` to set the kept row's role to hub.");
      } catch (err: any) {
        console.error(`Error: ${err?.message ?? err}`);
        process.exit(1);
      }
    });

  // `flair federation verify` — end-to-end roundtrip: write a tagged memory
  // locally, push it (bring-up has no daemon yet), probe peers for the tag.
  // Same class as fleet-verify / flair#988: 401/403 and unreachable are
  // UNVERIFIABLE (warning), a reachable missing canary still FAILs (flair#823).
  addSharedCredentialOptions(
    addSharedIdentityOption(
      federation
        .command("verify")
        .description("End-to-end check: write a tagged memory, push it, and verify it shows up on each peer")
        .option("--peer <id>", "Verify only against this peer ID (default: all hubs + spokes)")
        .option("--wait <seconds>", "Post-push probe window in seconds (default 60)", "60")
        .option("--tag <prefix>", "Memory tag prefix (default: fed-verify)", "fed-verify")
        .option("--port <port>", "Harper HTTP port")
        .option("--ops-port <port>", "Harper operations API port")
        .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET)")
        .option("--ops-target <url>", "Explicit ops API URL (env: FLAIR_OPS_TARGET; bypasses port derivation)"),
    ),
  ).action(async (opts: any) => {
      const target = resolveTarget(opts);
      const baseUrl = target ? target.replace(/\/$/, "") : undefined;
      const waitSeconds = Number(opts.wait) || 60;
      const tag = `${opts.tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const agentId = opts.agent || process.env.FLAIR_AGENT_ID;
      if (!agentId) {
        console.error("Error: FLAIR_AGENT_ID not set. Set it, pass --agent, or use 'flair agent default <id>'.");
        process.exit(1);
      }

      const result = await runFederationVerify({
        agentId,
        waitMs: waitSeconds * 1000,
        waitSeconds,
        tag,
        peerId: opts.peer,
        baseUrl,
        syncOpts: opts,
        // GET /FederationPeers is allowAdmin. The preAction hook already
        // folded --admin-pass-file into opts.adminPass; without this the
        // injected api only sees { baseUrl } and flag-only creds never
        // reach the listing (UNVERIFIABLE, check never runs).
        explicitAdminPass: opts.adminPass,
        adminUser: opts.adminUser,
      }, {
        api,
        syncOnce: runFederationSyncOnce,
        fetch,
        log: (msg) => console.log(msg),
        error: (msg) => console.error(msg),
      });
      if (result.exitCode !== 0) process.exit(result.exitCode);
    });
}
