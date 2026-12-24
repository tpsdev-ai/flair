/**
 * POST /Presence — agent heartbeat writes its own presence.
 * GET  /Presence — verified-reader roster for The Office Space (public roster
 *                    is an explicit opt-in, flair#1880).
 *
 * Extends the auto-generated Presence table resource (from schema.graphql).
 * Overrides get() for public-safe roster and post() for Ed25519-authed
 * heartbeat writes.
 *
 * Auth:
 *   GET  — requires a VERIFIED reader by default (flair#1880): a valid
 *          TPS-Ed25519 signature from an agent registered on this instance, or
 *          the admin credential. An anonymous caller gets 401. Set
 *          `PRESENCE_PUBLIC_ROSTER=true` (publicRosterEnabled()) to opt in to
 *          the pre-#1880 anonymous, field-allowlisted roster. For a verified
 *          reader, currentTask/flairVersion/harperVersion stay content-gated
 *          to a valid TPS-Ed25519 signature (#592/#639).
 *   POST — Ed25519 agent credential (TPS-Ed25519 header). Agent writes only its
 *          own record; cross-agent writes are rejected (403).
 *
 * Security (Sherlock):
 *   - Write: per-agent Ed25519 auth. Cross-agent → 403.
 *   - Read: verified reader by default (401 for anonymous); when the
 *     publicRoster opt-in is on, the roster is field-allowlisted to a
 *     public-safe set. No secrets, no admin data.
 *   - currentTask is agent-authored free text → cap length, escape on render.
 *   - currentTask CONTENT gate (#592): for a verified reader the roster
 *     (id/displayName/role/runtime/activity/presenceStatus/lastHeartbeatAt) is
 *     public-safe, but currentTask is free text that the coordination
 *     convention (`presence set --task "investigating <host>: <symptom>"`) has
 *     put customer names and preprod hostnames in. sanitizeCurrentTask() only
 *     trims/caps length — it does not redact content. get() gates currentTask
 *     (and the versions) to a valid signature; see get()'s inline comment.
 */

import { databases } from "harper";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { resolveAgentAuth, isPrincipalDeactivated } from "./agent-auth.js";
import { agentRecordIsAdmin } from "./agent-admin.js";
import { WINDOW_MS, importEd25519Key, b64ToArrayBuffer, parseTpsEd25519Header } from "./ed25519-auth.js";
import { isKnownAgentReplay, claimAgentNonce } from "./replay-store.js";
import { currentInstanceId } from "./instance-identity.js";
import { requirePrincipalPolicy, principalPolicyResponse } from "./principal-policy.js";
import { applyOriginatorInstanceIdWith, resolveStoredRow } from "./originator-instance.js";
// The receipt validator shares the POST heartbeat's activity vocabulary and
// currentTask cap; aliased to this file's existing names.
import {
  PRESENCE_ACTIVITIES as VALID_ACTIVITIES,
  sanitizePresenceCurrentTask as sanitizeCurrentTask,
  presenceWriteHomeRefusal,
} from "./presence-receipt.js";
import { wholePathId } from "./path-id.js";

// ─── Constants ────────────────────────────────────────────────────────────────

function idleThresholdMs(): number {
  const env = process.env.PRESENCE_IDLE_THRESHOLD_MS;
  return env ? Number(env) || 90_000 : 90_000;
}

function offlineThresholdMs(): number {
  const env = process.env.PRESENCE_OFFLINE_THRESHOLD_MS;
  return env ? Number(env) || 600_000 : 600_000;
}

/**
 * Is the PUBLIC roster opt-in enabled? (flair#1880) Default OFF.
 *
 * Read from `PRESENCE_PUBLIC_ROSTER` — the same env-var channel the two
 * presence config keys above use (`PRESENCE_IDLE_THRESHOLD_MS` /
 * `PRESENCE_OFFLINE_THRESHOLD_MS`); this is the file where presence config is
 * read. Truthy: `1` / `true` / `yes` / `on` (case-insensitive), matching the
 * repo-wide boolean-env vocabulary (mcp-oauth-flag.ts, mcp-handler.ts,
 * rate-limit.ts). Anything else — unset, empty, `false`, `0`, garbage — is OFF,
 * so the DEFAULT is a verified reader.
 *
 * OFF  → GET /Presence requires a verified reader (a valid TPS-Ed25519
 *        signature from a registered agent, or the admin credential); an
 *        anonymous caller gets 401 (see get()).
 * ON   → today's behaviour exactly: an anonymous caller gets the
 *        field-allowlisted roster with currentTask / flairVersion /
 *        harperVersion null.
 *
 * Documented as "publishes your roster to the internet".
 */
export function publicRosterEnabled(): boolean {
  const raw = (process.env.PRESENCE_PUBLIC_ROSTER ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Reuse the auth middleware verdict without consuming the nonce again.
 *
 *   verifiedReader        — kind !== "anonymous": a signature-verified agent,
 *                           the admin credential, or a trusted in-process call
 *                           (kind "internal").
 *   includeVerifiedFields — the #592/#639 content gate, UNCHANGED: only a
 *                           request presenting a TPS-Ed25519 SIGNATURE sees
 *                           currentTask/flairVersion/harperVersion. The admin
 *                           credential authorizes the read but is not a
 *                           signature, so it stays redacted. An in-process
 *                           caller's seeded `_flairAgentAuth` memo counts.
 */
async function presenceReaderVerdict(ctx: any): Promise<{ verifiedReader: boolean; includeVerifiedFields: boolean }> {
  const auth = await resolveAgentAuth(ctx);
  const verifiedReader = auth.kind !== "anonymous";
  const request = ctx?.request ?? ctx;
  const header = request?.headers?.get?.("authorization") ?? request?.headers?.asObject?.authorization ?? "";
  const includeVerifiedFields =
    verifiedReader && (parseTpsEd25519Header(header) !== null || request?._flairAgentAuth != null);
  return { verifiedReader, includeVerifiedFields };
}

// ─── Version stamping (flair#639) ──────────────────────────────────────────────
//
// Auto-presence (packages/flair-mcp/src/presence.ts, flair#608) gives agents a
// heartbeat, but the record never said which Flair *instance* served it —
// fleet skew across hosts was only discoverable by probing each one by hand.
// Every heartbeat now stamps the RUNNING server's own flair + harper versions,
// so `flair doctor`'s fleet-presence section (src/cli.ts + src/fleet-presence.ts)
// can flag stale instances org-relatively, no per-host probing required.

/**
 * Resolve the running @tpsdev-ai/flair version from package.json (duplicated
 * from resources/health.ts / admin-layout.ts / AdminInstance.ts — same "keep
 * in sync" idiom noted in those files: each resource module keeps its own
 * copy for dependency isolation rather than importing a shared helper).
 * `process.env.npm_package_version` is only populated inside `npm run`, so
 * reading package.json relative to THIS running module is the only way to
 * report the version of the code that's actually executing.
 */
function resolveVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(here, "..", "..", "package.json"),
      join(here, "..", "package.json"),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        const pkg = JSON.parse(readFileSync(p, "utf-8"));
        if (pkg.version) return pkg.version;
      }
    }
  } catch { /* fall through */ }
  return process.env.npm_package_version ?? "dev";
}

/**
 * Resolve the running harper version. Unlike flair's own
 * package.json (readable via a plain relative path above), Harper's package
 * only exports "." → dist/index.js — there's no "./package.json" subpath, so
 * requiring it directly throws (Node's exports-map enforcement). Resolve the
 * main entry via createRequire instead, then walk up from dist/index.js to
 * the package root's package.json. Returns null (not a placeholder string)
 * on failure so callers/readers can tell "genuinely unknown" apart from a
 * real version — same tri-state as fabric-upgrade.ts's last-resort Harper
 * version lookup.
 */
function resolveHarperVersion(): string | null {
  try {
    const req = createRequire(import.meta.url);
    const mainPath = req.resolve("harper");
    const pkgPath = join(dirname(mainPath), "..", "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
      if (typeof pkg.version === "string") return pkg.version;
    }
  } catch { /* fall through */ }
  return null;
}

/**
 * Build the record to persist for a presence heartbeat. Pure — no Harper
 * calls, no version resolution of its own — so the record SHAPE (and post()'s
 * merge-vs-insert plumbing around it) can be unit-tested without a live
 * Harper or the real filesystem. Callers pass already-resolved versions
 * (resolveVersion()/resolveHarperVersion() above), so tests can pin them
 * directly. Mirrors buildPresenceBody() in packages/flair-mcp/src/presence.ts
 * — same "exported pure builder, exported for tests" idiom, server side.
 */
export function buildPresenceRecord(
  agentId: string,
  now: number,
  currentTask: unknown,
  activity: string | undefined,
  existingActivity: string | undefined,
  existingActivityUpdatedAt: number | null | undefined,
  flairVersion: string,
  harperVersion: string | null,
): Record<string, unknown> {
  // A heartbeat "asserts" what the agent is doing when it carries an activity
  // and/or a (non-empty) currentTask. Only such a beat re-stamps
  // activityUpdatedAt to `now`; a pure liveness beat (neither field) refreshes
  // lastHeartbeatAt but PRESERVES the prior stamp — so activity ages on its own
  // and lapses to last-known once the agent stops asserting it, with no manual
  // clear (natural-presence). Backward compatible: today every real heartbeat
  // carries activity, so this simply keeps activity fresh while an agent works.
  const asserted = activity !== undefined || sanitizeCurrentTask(currentTask) !== null;
  return {
    agentId,
    lastHeartbeatAt: now,
    currentTask: sanitizeCurrentTask(currentTask),
    activity: activity ?? (existingActivity ?? "idle"),
    activityUpdatedAt: asserted ? now : (existingActivityUpdatedAt ?? null),
    flairVersion,
    harperVersion,
  };
}

// ─── Nonce replay + crypto helpers ─────────────────────────────────────────────
// WINDOW_MS and importEd25519Key live in ./ed25519-auth.ts, and the replay
// guard (isKnownAgentReplay / claimAgentNonce) in ./replay-store.ts — shared by
// auth-middleware.ts, agent-auth.ts and Presence.ts, so a nonce recorded via
// any one of the three call sites, on any worker thread, is refused by all of
// them, and the crypto/decoder logic can't drift.

// ─── Status derivation (pure — exported for unit testing) ─────────────────────

export function derivePresenceStatus(
  now: number,
  lastHeartbeatAt: number | null | undefined,
  idleMs?: number,
  offlineMs?: number,
): "active" | "idle" | "offline" {
  const idle = idleMs ?? idleThresholdMs();
  const offline = offlineMs ?? offlineThresholdMs();

  if (lastHeartbeatAt == null || !Number.isFinite(lastHeartbeatAt)) return "offline";
  const elapsed = now - lastHeartbeatAt;

  if (elapsed < 0) return "active";
  if (elapsed < idle) return "active";
  if (elapsed < offline) return "idle";
  return "offline";
}

// ─── Activity decay (natural-presence) ─────────────────────────────────────────
//
// Presence is a LIVENESS BEACON, not a sticky status board: an offline agent
// has, by definition, no *current* activity, so returning its last `activity`
// / `currentTask` as if live is a lie (an agent offline 13 days still read as
// `activity: "debugging"`; another showed a finished-task `currentTask` 20h
// after going dark). These two pure functions decide "is this record's
// activity still CURRENT, or has it lapsed into last-known?" — same offline
// threshold, and the SAME graceful-degradation-on-old-records discipline, as
// derivePresenceStatus() above and flair#639's version staleness.

/**
 * Resolve the timestamp used to judge activity freshness. Prefer the per-field
 * `activityUpdatedAt` stamp (additive/nullable, mirrors flair#639); fall back
 * to `lastHeartbeatAt` for records written before this feature existed — so an
 * old row degrades to "activity is exactly as fresh as its heartbeat" (never
 * claiming activity is FRESHER than the beat that carried it) rather than
 * reading as permanently stale or throwing. Returns null only when NEITHER is
 * a finite number (nothing to judge against → treated as stale by callers).
 */
export function activityFreshnessAt(
  activityUpdatedAt: number | null | undefined,
  lastHeartbeatAt: number | null | undefined,
): number | null {
  if (typeof activityUpdatedAt === "number" && Number.isFinite(activityUpdatedAt)) return activityUpdatedAt;
  if (typeof lastHeartbeatAt === "number" && Number.isFinite(lastHeartbeatAt)) return lastHeartbeatAt;
  return null;
}

/**
 * Pure decay rule: is a record's activity/currentTask still CURRENT? Activity
 * is fresh while its freshness stamp is younger than the SAME offline
 * threshold that flips presenceStatus to "offline" — so an offline agent can
 * never present a live-looking activity label. Because the stamp only moves
 * forward when a heartbeat actually carries activity (see buildPresenceRecord),
 * activity also lapses INDEPENDENTLY of raw liveness: an agent that keeps
 * heartbeating liveness but stops asserting what it's doing decays to
 * last-known on its own, no manual "clear" call needed. Clock skew (a stamp in
 * the future) is treated as fresh, matching derivePresenceStatus().
 */
export function isActivityFresh(
  now: number,
  activityUpdatedAt: number | null | undefined,
  lastHeartbeatAt: number | null | undefined,
  offlineMs?: number,
): boolean {
  const offline = offlineMs ?? offlineThresholdMs();
  const at = activityFreshnessAt(activityUpdatedAt, lastHeartbeatAt);
  if (at == null) return false;
  const elapsed = now - at;
  if (elapsed < 0) return true;
  return elapsed < offline;
}

// ─── Public-safe field allowlist ──────────────────────────────────────────────

// flairVersion/harperVersion (flair#639) are content-gated the SAME way as
// currentTask (see get()'s includeVerifiedFields) even though version
// numbers aren't free text — precedent is HealthDetail vs the public /Health
// endpoint (resources/health.ts): version info is deliberately withheld from
// anonymous callers to avoid fingerprinting a publicly exposed instance for
// known-CVE targeting. Anonymous readers get null for both, same as currentTask.
// activity/lastActivity/activityUpdatedAt/activityAgeMs/activityFresh
// (natural-presence) are all public-safe: `activity` and `lastActivity` are a
// fixed vocabulary label (coding|reviewing|planning|debugging|idle), the two timestamps
// and the boolean are liveness metadata of the same class as the already-public
// lastHeartbeatAt. Only `currentTask` (free text) stays content-gated to
// verified readers — see get()'s includeVerifiedFields.
const ROSTER_ALLOWLIST = new Set([
  "id",
  "displayName",
  "role",
  "runtime",
  "activity",
  "lastActivity",
  "activityUpdatedAt",
  "activityAgeMs",
  "activityFresh",
  "presenceStatus",
  "currentTask",
  "lastHeartbeatAt",
  "flairVersion",
  "harperVersion",
]);

function pickAllowlisted(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (ROSTER_ALLOWLIST.has(key)) out[key] = record[key];
  }
  return out;
}

// ─── Federation receipt rules (flair#2578 slice 1) ──────────────────────────
//
// Office-wide Presence, receive side only: in a later slice a spoke will push
// its agents' Presence rows to the hub over the existing hub-and-spoke sync, and
// the hub will derive status locally from the replicated timestamps. The flag,
// the home binding, the receipt validation and the merge live in
// resources/presence-receipt.ts (PURE, so they are unit-testable without a live
// Harper, and so the activity vocabulary and currentTask cap have one definition
// shared with the receipt validator). Only the DB-touching local-write home
// guard lives here.

/**
 * Read the local Agent row for `agentId` and resolve the P2 refusal against
 * `currentId` — this instance's id as the caller read it FRESH from the
 * `Instance` table (`currentInstanceId`), never the process-cached id: after
 * that table changes, a write for an agent homed on the new id is local and one
 * for the old id is refused. A read FAILURE is a 500, never read as "no home" —
 * treating it as local would let a foreign-homed agent's write land while the
 * authority is unreadable.
 */
async function presenceWriteHomeDenial(agentId: string, currentId: string | null): Promise<Response | null> {
  let agentRow: any;
  try {
    agentRow = await (databases as any).flair.Agent.get(agentId);
  } catch (err: any) {
    console.error("presence: the agent home could not be read, so the write was refused", { agentId, err });
    return new Response(
      JSON.stringify({ error: "presence_home_lookup_failed", message: "the agent's home could not be read, so the write was refused" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
  const refusal = presenceWriteHomeRefusal(agentRow, currentId);
  if (!refusal) return null;
  return new Response(JSON.stringify(refusal), { status: 403, headers: { "Content-Type": "application/json" } });
}

/**
 * Use the URL-bound id; if absent, empty-string, or getId() throws, use a non-empty string
 * body `agentId`, else a non-empty scalar (string or number) body `id`.
 */
function presenceWriteTargetId(resource: any, content: any): string | number | null {
  try {
    const getId = resource?.getId;
    const id = typeof getId === "function" ? getId.call(resource) : undefined;
    if ((typeof id === "string" && id.length > 0) || typeof id === "number") return id;
  } catch {
    /* Fall back to the body below. */
  }
  if (content != null && typeof content === "object") {
    if (typeof content.agentId === "string" && content.agentId.length > 0) return content.agentId;
    if ((typeof content.id === "string" && content.id.length > 0) || typeof content.id === "number") return content.id;
  }
  return null;
}

/**
 * flair#2624: a Presence write must name the agent it is for. With no URL-bound
 * id and no usable body `agentId`/`id`, `presenceWriteTargetId` returns null;
 * for an authenticated administrator the owner (403) and home checks were
 * skipped and the keyless write still reached `super.put`/`super.patch`.
 * Refuse that by name before those checks and before any read-modify-write: an
 * authenticated administrator's keyless PUT/PATCH gets 400
 * presence_target_required; a non-admin agent's collection PUT/PATCH gets the
 * owner guard's named 403; an anonymous request gets 401.
 */
function presenceTargetRequiredRefusal(targetId: string | number | null): Response | null {
  if (targetId != null) return null;
  return new Response(
    JSON.stringify({ error: "presence_target_required", message: "a presence write must name the target agent (URL id, or a body agentId or id)" }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  );
}

// ─── Resource ─────────────────────────────────────────────────────────────────

/**
 * Extends the auto-generated Presence table resource (from schema.graphql) so
 * Harper resolves the /Presence path without conflict. Overrides get() for the
 * public-safe roster view and post() for Ed25519-authed heartbeat writes.
 */
export class Presence extends (databases as any).flair.Presence {
  /** The path is the row id, whatever it ends with (path-id.ts, flair#3562). */
  static parsePath = wholePathId;

  /**
   * GET /Presence read authorization is enforced in get(), NOT here (flair#1880).
   *
   * Returning `false` from allowRead() makes Harper throw AccessViolation and
   * reply **403** — MEASURED on the harness Harper: with allowRead() → false, an
   * anonymous GET /Presence returned 403 (context.user is truthy, so
   * AccessViolation picks its 403 branch). The issue requires **401** for an
   * anonymous reader, and a resource can only choose a status by returning a
   * Response from get(). So the verified-reader gate lives in get(), and
   * allowRead() stays `true` so the request reaches it and gets the correct 401
   * instead of a 403. (The currentTask content gate has likewise always lived in
   * get(), never here.)
   */
  allowRead() {
    return true;
  }

  /** Bypass Harper's role gate for POST (Ed25519 auth handled internally). */
  allowCreate() {
    return true;
  }

  /**
   * GET /Presence — verified-reader roster (see presenceReaderVerdict()).
   *
   * Joins Presence records with Agent metadata and derives presenceStatus.
   * Only allowlisted fields are returned (no secrets, no admin data).
   *
   * currentTask CONTENT gate (#592): Harper routes every GET — collection
   * (`GET /Presence`) AND single-record (`GET /Presence/<id>`) — through this
   * SAME method (REST.js: `resource.get(target, request)`, one call site for
   * both; this override ignores `target` and always returns the full roster
   * array), so gating once here, before the loop, covers every read path with
   * no separate return site to miss.
   *
   * The CONTENT gate (#592/#639) keys off whether the request presents a
   * TPS-Ed25519 SIGNATURE (`includeVerifiedFields`, see presenceReaderVerdict()):
   * only a signature-verified agent sees currentTask/flairVersion/harperVersion.
   * An admin credential verifies the READER but is not a signature, so it still
   * gets those three as null, exactly as before; anonymous/loopback/internal
   * without that signal likewise.
   *
   * allowRead() is UNCHANGED (still `true`): the read gate lives in get() so it
   * can return 401 (allowRead()=false would return 403 — see that method).
   *
   * flairVersion/harperVersion (flair#639) ride the SAME gate, renamed to
   * includeVerifiedFields since it now covers more than currentTask — see the
   * ROSTER_ALLOWLIST comment above for why version numbers are gated too.
   *
   * READ gate (flair#1880): the roster ITSELF now requires a verified reader by
   * default — a valid TPS-Ed25519 signature from an agent registered on this
   * instance, or the admin credential. An anonymous/unverified caller gets 401
   * (the same method emits it, so the status is ours to choose; see allowRead()).
   * `PRESENCE_PUBLIC_ROSTER` (publicRosterEnabled(), default false) is the
   * explicit opt-in that restores the pre-#1880 anonymous, field-allowlisted
   * roster (gated fields null). The gate runs BEFORE the loop, so `GET /Presence`
   * and `GET /Presence/<id>` are both covered by the one return site. The
   * allowlist and the includeVerifiedFields content gate are UNCHANGED for
   * verified readers.
   */
  async get() {
    // Extract the raw request the same way post() does (getContext().request
    // is populated for GET; fall back to the context itself).
    const ctx = (this as any).getContext?.();

    // READ GATE (flair#1880) + content gate, both resolved from the verdict the
    // auth middleware already established — see presenceReaderVerdict().
    const { verifiedReader, includeVerifiedFields } = await presenceReaderVerdict(ctx);
    if (!verifiedReader && !publicRosterEnabled()) {
      return new Response(
        JSON.stringify({ error: "authentication required" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }

    const now = Date.now();
    const idleThreshold = idleThresholdMs();
    const offlineThreshold = offlineThresholdMs();
    const results: Record<string, unknown>[] = [];

    try {
      const presenceRows = (databases as any).flair.Presence.search();
      for await (const row of presenceRows) {
        const agentId = row?.agentId;
        if (!agentId) continue;

        let agent: any = null;
        try {
          agent = await (databases as any).flair.Agent.get(agentId);
        } catch { /* agent may not exist or be deactivated */ }

        const lastHeartbeatAt = typeof row?.lastHeartbeatAt === "number"
          ? row.lastHeartbeatAt
          : Number(row?.lastHeartbeatAt ?? 0);
        // activityUpdatedAt is BigInt in the schema (Harper may hand it back as
        // number|string|bigint) and absent on pre-feature records — normalize
        // to a finite number or null so activityFreshnessAt() can fall back.
        const activityUpdatedAt = row?.activityUpdatedAt == null
          ? null
          : (typeof row.activityUpdatedAt === "number" ? row.activityUpdatedAt : Number(row.activityUpdatedAt));

        // NATURAL PRESENCE: bind activity/currentTask to freshness. A stale
        // record has no *current* activity — present the last-known label under
        // dedicated fields, never as the live `activity`. `activity` is the
        // CURRENT truth (falls to "idle" — the "nothing right now" vocabulary
        // value — once stale); `lastActivity` preserves the raw last-known
        // label so a reader can render "offline (was: coding)".
        const rawActivity = (typeof row?.activity === "string" && row.activity.length > 0)
          ? row.activity
          : "idle";
        const activityFresh = isActivityFresh(now, activityUpdatedAt, lastHeartbeatAt, offlineThreshold);
        const freshnessAt = activityFreshnessAt(activityUpdatedAt, lastHeartbeatAt);

        const entry: Record<string, unknown> = {
          id: agentId,
          displayName: agent?.displayName ?? agent?.name ?? agentId,
          // `role` is a human label on a PUBLIC roster (the publicRoster
          // opt-in serves it anonymously), and it is also the field that decides administrator status
          // (resources/agent-admin.ts). Publishing the admin sentinel would
          // hand an unauthenticated reader the list of privileged principals —
          // so the roster reports admins as ordinary agents. It is a display
          // label here and nothing authorizes on it (flair#941).
          role: agentRecordIsAdmin(agent) ? "agent" : (agent?.role ?? "agent"),
          runtime: agent?.runtime ?? null,
          // Current activity — only truthful while fresh; "idle" once decayed.
          activity: activityFresh ? rawActivity : "idle",
          // Last-known activity label regardless of freshness (public-safe, same
          // vocabulary as activity) → enables "was: <activity>" rendering.
          lastActivity: rawActivity,
          // When activity was last asserted (resolved; falls back to
          // lastHeartbeatAt for pre-feature records — see activityFreshnessAt).
          activityUpdatedAt: freshnessAt,
          // How stale that assertion is, so a reader can show "was active Xh
          // ago" without needing the server's clock or the threshold.
          activityAgeMs: freshnessAt != null ? Math.max(0, now - freshnessAt) : null,
          // The server's verdict — makes staleness impossible to misread.
          activityFresh,
          presenceStatus: derivePresenceStatus(
            now,
            lastHeartbeatAt,
            idleThreshold,
            offlineThreshold,
          ),
          // currentTask is current only when the reader is verified AND the
          // record is fresh. A stale record's task (a finished-task string it
          // never cleared) is NOT current → null, same as the anonymous case.
          // Anonymous/unverified readers always get null (key stays present,
          // schema-stable) — see the currentTask CONTENT gate doc above get().
          currentTask: (includeVerifiedFields && activityFresh) ? sanitizeCurrentTask(row?.currentTask) : null,
          lastHeartbeatAt,
          // flair#639: absent on records written before this feature (older
          // instance, never re-heartbeated since upgrading) — `row?.field ??
          // null` tolerates that directly, same as every other optional field
          // here. Gated to verified readers; see ROSTER_ALLOWLIST comment.
          flairVersion: includeVerifiedFields ? (row?.flairVersion ?? null) : null,
          harperVersion: includeVerifiedFields ? (row?.harperVersion ?? null) : null,
        };

        results.push(pickAllowlisted(entry));
      }
    } catch (err: any) {
      return new Response(
        JSON.stringify({ error: "presence_query_failed", detail: err?.message }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }

    return results;
  }

  /**
   * POST /Presence — agent heartbeat.
   *
   * Auth: TPS-Ed25519 header required. agentId from signature, NOT from body.
   * An agent may update ONLY its own presence; cross-agent writes → 403.
   *
   * Bypasses Harper's default table post handler — writes via databases.flair.Presence
   * directly so we control auth flow end-to-end.
   */
  async post(content: any, context?: any) {
    const ctx = (this as any).getContext?.();
    const request = ctx?.request ?? ctx;

    // ── Parse Ed25519 auth header ────────────────────────────────────────────
    const authHeader: string =
      request?.headers?.get?.("authorization") ??
      request?.headers?.asObject?.authorization ??
      "";

    // If the middleware already verified and set tpsAgent, trust it
    const middlewareAgent: string | undefined = request?.tpsAgent;

    let agentId: string;

    if (middlewareAgent) {
      // The principal policy for the annotated caller (an in-process context
      // included), read now; an id with no stored record keeps the asserted
      // verdict, as resolveAgentAuth does.
      const policy = await requirePrincipalPolicy(String(middlewareAgent), (id) => (databases as any).flair.Agent.get(id, {}), { missing: "allow", layer: "presence-annotated" });
      if (!policy.ok) return principalPolicyResponse(policy.refusal);
      agentId = middlewareAgent;
    } else {
      const parsed = parseTpsEd25519Header(authHeader);
      if (!parsed) {
        return new Response(
          JSON.stringify({ error: "Ed25519 agent auth required for heartbeat" }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }

      const { agentId: headerAgentId, tsRaw, nonce, signatureB64: sigB64 } = parsed;
      const ts = Number(tsRaw);
      const now = Date.now();

      if (!Number.isFinite(ts) || Math.abs(now - ts) > WINDOW_MS) {
        return new Response(
          JSON.stringify({ error: "timestamp_out_of_window" }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }

      // A nonce this thread already saw recorded is refused before any lookup.
      // A miss proves nothing: claimAgentNonce below is the authoritative check.
      if (isKnownAgentReplay(headerAgentId, nonce, now)) {
        return new Response(
          JSON.stringify({ error: "nonce_replay_detected" }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }

      const agent = await (databases as any).flair.Agent.get(headerAgentId).catch(() => null);
      if (!agent) {
        return new Response(
          JSON.stringify({ error: "unknown_agent" }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }

      try {
        // request.url is just the path portion (e.g. "/Presence")
        const pathname = (request.url ?? "/Presence").split("?")[0];
        const payload = `${headerAgentId}:${tsRaw}:${nonce}:POST:${pathname}`;
        const key = await importEd25519Key(agent.publicKey);
        const sigBuf = b64ToArrayBuffer(sigB64);
        const payloadBuf = new TextEncoder().encode(payload);

        const ok = await crypto.subtle.verify(
          { name: "Ed25519" } as any,
          key,
          sigBuf,
          payloadBuf,
        );
        if (!ok) {
          return new Response(
            JSON.stringify({ error: "invalid_signature" }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          );
        }
      } catch (e: any) {
        return new Response(
          JSON.stringify({ error: "signature_verification_failed", detail: e?.message }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }

      // The principal policy, on the row the signature was just verified
      // against, before the nonce is recorded.
      const policy = await requirePrincipalPolicy(headerAgentId, (id) => (databases as any).flair.Agent.get(id, {}), { missing: "deny", record: agent, layer: "presence-fallback" });
      if (!policy.ok) return principalPolicyResponse(policy.refusal);

      // Record the nonce instance-wide now that the signature has verified, and
      // before the heartbeat is written. A replay or an unusable store refuses.
      const claim = await claimAgentNonce(headerAgentId, nonce);
      if (!claim.ok) {
        return new Response(
          JSON.stringify({ error: claim.error }),
          { status: claim.status, headers: { "Content-Type": "application/json" } },
        );
      }
      // Deactivation guard — same predicate as the middleware Basic branches.
      // A deactivated principal must not be allowed to heartbeat, even when
      // the Ed25519 signature is valid.
      const agentRecord = await (databases as any).flair.Agent.get(headerAgentId).catch(() => null);
      if (isPrincipalDeactivated(agentRecord)) {
        return new Response(JSON.stringify({ error: "principal_deactivated" }), { status: 401 });
      }
      agentId = headerAgentId;
    }

    // ── Validate body ────────────────────────────────────────────────────────
    const { currentTask, activity } = content || {};

    if (activity !== undefined && !VALID_ACTIVITIES.has(activity)) {
      return new Response(
        JSON.stringify({
          error: "invalid_activity",
          detail: `activity must be one of: ${[...VALID_ACTIVITIES].join(", ")}`,
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    // ── P2: refuse a write for an agent homed on another instance ─────────────
    // A heartbeat writes the row keyed by agentId; a replicated row for the
    // same agent arrives on that same key. Refusing the local write for a
    // foreign-homed agent keeps one writer per row. The home is compared with
    // THIS instance's id read FRESH here (`currentInstanceId`), not the
    // process-cached id, so a change to the Instance table is followed. Null
    // home = local (rev 2.1).
    const currentId = await currentInstanceId();
    const homeDenial = await presenceWriteHomeDenial(agentId, currentId);
    if (homeDenial) return homeDenial;

    // ── Write presence ───────────────────────────────────────────────────────
    const now = Date.now();

    try {
      // A read FAILURE is refused by name — it is never read as "first
      // heartbeat". Treating a failed read as a miss would let an existing row
      // be re-stamped (and re-authored) when the read fails but the write lands.
      let existing: any;
      try {
        existing = await (databases as any).flair.Presence.get(agentId);
      } catch (err: any) {
        console.error("presence: the stored row could not be read, so the heartbeat was refused", { agentId, err });
        return new Response(
          JSON.stringify({ error: "presence_read_failed", message: "the stored presence row could not be read, so the write was refused" }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }

      // flair#639: stamp THIS server's own running versions on every
      // heartbeat — an upgrade takes effect on the instance's very next
      // heartbeat, no separate migration needed.
      const record = buildPresenceRecord(
        agentId,
        now,
        currentTask,
        activity,
        existing?.activity,
        // Preserve the prior activity-freshness stamp when THIS beat asserts no
        // activity/task (pure liveness) — normalize the BigInt-ish stored value
        // to a number so buildPresenceRecord's `?? null` fallback behaves.
        existing?.activityUpdatedAt == null ? null : Number(existing.activityUpdatedAt),
        resolveVersion(),
        resolveHarperVersion(),
      );

      // P3: CREATE stamps THIS instance's id — the same fresh `currentId` used
      // for the home guard, never the process-cached id; with no current
      // instance identity it stamps null. UPDATE keeps the stored value.
      applyOriginatorInstanceIdWith(record, existing, currentId);

      const written = existing ? { ...existing, ...record } : record;
      delete written.receivedAt;
      await (databases as any).flair.Presence.put(written);

      return {
        ok: true,
        agentId,
        lastHeartbeatAt: now,
        presenceStatus: "active" as const,
      };
    } catch (e: any) {
      return new Response(
        JSON.stringify({ error: "presence_write_failed", detail: e?.message }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  /**
   * PUT/DELETE are not part of the agent heartbeat contract (writes go through
   * POST, which carries its own Ed25519 auth). GET is gated in get() (verified reader by default) and
   * allowCreate=true lets POST self-auth — but those bypasses must NOT extend to
   * PUT/DELETE. The non-rejecting gate would otherwise let anonymous PUT/DELETE
   * straight to Harper's default handler (the leak this closes). Require a verified
   * non-anonymous principal, scoped to the agent's own record (Presence is keyed
   * by agentId).
   *
   * PATCH is the third local writer and shares every one of these controls.
   */
  async put(content: any, context?: any) {
    const auth = await resolveAgentAuth((this as any).getContext?.());
    if (auth.kind === "anonymous") {
      return new Response(JSON.stringify({ error: "authentication required" }), { status: 401, headers: { "Content-Type": "application/json" } });
    }
    const targetId = presenceWriteTargetId(this, content);
    const keylessDenial = presenceTargetRequiredRefusal(targetId);
    if (keylessDenial) return keylessDenial;
    if (auth.kind === "agent" && !auth.isAdmin && targetId != null && String(targetId) !== auth.agentId) {
      return new Response(JSON.stringify({ error: "forbidden: cannot write presence for another agent" }), { status: 403, headers: { "Content-Type": "application/json" } });
    }
    // P2: refuse a foreign-homed agent using that target and THIS instance's
    // id read FRESH here.
    const currentId = await currentInstanceId();
    if (targetId != null) {
      const homeDenial = await presenceWriteHomeDenial(String(targetId), currentId);
      if (homeDenial) return homeDenial;
    }
    // P3: stamp the row's author the same way post() does (CREATE → the fresh
    // current id, or null with no current instance identity; UPDATE → stored
    // value); a body value never replaces or clears it, and a body `receivedAt`
    // is never written.
    const resolved = await resolveStoredRow(this, "Presence", content, () => super.get());
    if (resolved.denial) return resolved.denial;
    applyOriginatorInstanceIdWith(content, resolved.row, currentId);
    if (content && typeof content === "object") delete content.receivedAt;
    return super.put(content, context);
  }

  /**
   * PATCH merges into the stored row (Harper partial update) and repeats put()'s
   * auth, home guard (P2), and author rule (P3).
   * A client `receivedAt` is never stored.
   */
  async patch(content: any, query?: any) {
    const auth = await resolveAgentAuth((this as any).getContext?.());
    if (auth.kind === "anonymous") {
      return new Response(JSON.stringify({ error: "authentication required" }), { status: 401, headers: { "Content-Type": "application/json" } });
    }
    const targetId = presenceWriteTargetId(this, content);
    const keylessDenial = presenceTargetRequiredRefusal(targetId);
    if (keylessDenial) return keylessDenial;
    if (auth.kind === "agent" && !auth.isAdmin && targetId != null && String(targetId) !== auth.agentId) {
      return new Response(JSON.stringify({ error: "forbidden: cannot write presence for another agent" }), { status: 403, headers: { "Content-Type": "application/json" } });
    }
    const currentId = await currentInstanceId();
    if (targetId != null) {
      const homeDenial = await presenceWriteHomeDenial(String(targetId), currentId);
      if (homeDenial) return homeDenial;
    }
    // P3: the same author stamp rule as put(), with the same fresh current id.
    const resolved = await resolveStoredRow(this, "Presence", content, () => super.get());
    if (resolved.denial) return resolved.denial;
    applyOriginatorInstanceIdWith(content, resolved.row, currentId);
    if (content && typeof content === "object") delete content.receivedAt;
    return super.patch(content, query);
  }

  async delete(id: any) {
    const auth = await resolveAgentAuth((this as any).getContext?.());
    if (auth.kind === "anonymous") {
      return new Response(JSON.stringify({ error: "authentication required" }), { status: 401, headers: { "Content-Type": "application/json" } });
    }
    const targetId = presenceWriteTargetId(this, id) ?? ((typeof id === "string" && id.length > 0) || typeof id === "number" ? id : null);
    const keylessDenial = presenceTargetRequiredRefusal(targetId);
    if (keylessDenial) return keylessDenial;
    if (auth.kind === "agent" && !auth.isAdmin && String(targetId) !== auth.agentId) {
      return new Response(JSON.stringify({ error: "forbidden: cannot delete presence for another agent" }), { status: 403, headers: { "Content-Type": "application/json" } });
    }
    return super.delete(targetId);
  }
}
