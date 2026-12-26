/**
 * REM nightly runner — orchestrates the cycle.
 *
 * Per FLAIR-NIGHTLY-REM § 4, in order:
 *   1. Pre-flight: check pause sentinel / FLAIR_REM_PAUSE env. Exit clean if
 *      paused. Then GET /Health within 2s (#1515); refuse to start if it
 *      cannot be served.
 *   2. Snapshot agent state (memory + soul) to ~/.flair/snapshots/<agent>/.
 *   3. Maintenance — delegate to /MemoryMaintenance (same code path `flair rem light` uses).
 *   4. Trust-tier filter on input memories — permanently deferred (see below).
 *   5. Distillation — call /ReflectMemories with execute:true, persist staged
 *      candidate ids to the audit row. TAG-AWARE (#1205b-1): enumerate the
 *      active adk:<app>:<user> tags for the agentId and distill ONCE PER TAG
 *      under scope:"tagged" (per-user isolation, no cross-user bleed); fall
 *      back to the agentId-only scope:"recent" distill when there are no adk:
 *      tags (ordinary single-tenant agents, unchanged).
 *   6. Instance-wide dedup-cluster stat — call /MemoryDedupStats (flair-
 *      quality Slice 1c). NOT part of FLAIR-NIGHTLY-REM's original per-agent
 *      § 4 list — added because a near-duplicate cluster count is inherently
 *      instance-wide (dupes across agents matter), so it runs once per cycle
 *      after the per-agent passes above, rather than being scoped to
 *      opts.agentId like everything else in this file.
 *   7. Append a row to ~/.flair/logs/rem-nightly.jsonl.
 *
 * Status today:
 *   - Steps 1, 2 shipped in slice-1 PR-1 (#414).
 *   - Step 3 (maintenance) shipped in a prior slice-2 PR — fills
 *     `archived`/`expired` in the audit row.
 *   - Step 4: per §3B (issue #707), "Deferred from parent § 4 step 4" —
 *     trust tiers aren't derivable yet
 *     (that's the emergent-trust arc). The input filter stays as today (own
 *     agent, non-archived, non-permanent, scope window); the safety net for
 *     un-tiered input is structural — candidates are staged, never
 *     auto-promoted.
 *   - Step 5 (distillation) ships in this PR: calls `/ReflectMemories` with
 *     `execute: true` after maintenance succeeds. `dryRun` skips the call
 *     entirely (staging rows + spending model tokens are side effects).
 *   - Step 6 (dedup-cluster stat, flair-quality Slice 1c): calls
 *     `/MemoryDedupStats` after distillation. `dryRun` skips it (persisting
 *     the stat file is a side effect); failure (e.g. the caller isn't admin
 *     — the resource is admin-gated) is recorded in `errors` and fails
 *     the cycle (#809). See resources/MemoryDedupStats.ts for the server-side
 *     computation and resources/dedup-cluster.ts for the stat's canonical
 *     storage location (NOT this log — see those files' module docs for why).
 *   - Step 7 shipped in slice-1 PR-1 (was step 6 before this PR).
 *
 * The audit row's `slice` field tells readers which steps populated which
 * counts: `slice: "1"` rows have `archived`/`expired` undefined; `slice:
 * "2-maintenance"` rows populate them but distillation didn't run this cycle
 * (dry-run skip); `slice: "2"` rows reached the non-dry-run distillation phase.
 * An idle ADK skip can contain no `/ReflectMemories` attempt.
 *
 * Pure dependency injection so the runner is unit-testable without Harper.
 * The CLI wires the real `apiCall` + `pkgVersion`; tests pass stubs.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { escapeMessageLines } from "../lib/terminal-text.js";
import { createSnapshot } from "./snapshot.js";
import { resolveHome } from "../lib/home.js";
import { ApiRequestOutcomeUnknown, apiErrorRawBody, boundErrorText } from "../lib/auth-resolve.js";

export const REM_PAUSE_FLAG = resolve(resolveHome(), ".flair", "rem.paused");
export const REM_NIGHTLY_LOG = resolve(resolveHome(), ".flair", "logs", "rem-nightly.jsonl");

// ─── ADK per-tag distillation (#1205b-1) ─────────────────────────────────────
// adk-flair collapses (app_name, user_id) → ONE Flair agentId, distinguishing
// users ONLY by a per-user tag `adk:<app>:<user>` (see the adk-flair
// memory_service compound-tag). An agentId-wide distill (scope:"recent")
// therefore mixes every user's sessions into shared claims — the cross-user
// bleed #1205 fixes. The tag-aware cycle instead distills once per active
// adk: tag under scope:"tagged", so each user's claims come only from that
// user's sessions.
export const ADK_TAG_PREFIX = "adk:";

// ─── Continuity-journal distillation (flair#1257 slice 3) ────────────────────
// The session-continuity journal (slice 2, #1283) writes ephemeral+private
// rows tagged `adk:continuity:<sessionId>`. Those tags share the `adk:` prefix
// but are NOT per-user ADK tags — they are per-SESSION journals with their own
// selection rule: a session is distilled only once it has SETTLED (its newest
// entry older than the settle window — never distill a live session) and only
// while it still has un-expired entries (the journal rows carry the ephemeral
// TTL; a fully-expired session has nothing left to distill). deriveActiveAdkTags
// EXCLUDES continuity tags for the same reason: the recency-based "active"
// rule would distill a session that is still live.
//
// Canonical prefix string duplicated in packages/flair-mcp/src/continuity.ts
// (CONTINUITY_TAG_PREFIX — the writer) and resources/memory-reflect-lib.ts /
// resources/auto-promote-lib.ts (CONTINUITY_SCOPE_TAG_PREFIX) — src/,
// packages/ and resources/ sit on opposite sides of npm-packaging boundaries
// (imports across them don't survive packaging; see src/cli.ts's header), so
// they are kept in sync by the shared canonical string.
export const CONTINUITY_TAG_PREFIX = "adk:continuity:";

/**
 * Settle window (ms) for continuity-session selection — a session is
 * distillable only when its NEWEST entry is older than this (Kern's ruling:
 * the window is measured on the newest entry's createdAt, which is
 * load-bearing — a 6h-long session whose last entry is 30min old is still
 * LIVE and must not be distilled; measuring on the oldest entry would
 * distill it). Default 2h, configurable via FLAIR_REM_SETTLE_HOURS.
 */
export const DEFAULT_REM_SETTLE_MS = 2 * 3600_000;

/** Resolve the settle window: explicit override > FLAIR_REM_SETTLE_HOURS env
 *  (positive, finite) > DEFAULT_REM_SETTLE_MS. Exported for tests. */
export function resolveSettleMs(override?: number, env: Record<string, string | undefined> = process.env): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) return override;
  const hours = Number(env.FLAIR_REM_SETTLE_HOURS);
  if (Number.isFinite(hours) && hours > 0) return hours * 3600_000;
  return DEFAULT_REM_SETTLE_MS;
}

/**
 * Recency window (ms) used to decide which adk: tags are ACTIVE — a tag is
 * enumerated (and distilled) only if it has memory records created within this
 * window. This is BOTH the bound that keeps enumeration off a full-table scan
 * (the query filters on the indexed `createdAt`) AND the threshold-gate that
 * skips idle users for free (Kern 1a). 48h (not 24h) so a single missed
 * nightly cycle doesn't skip a user who was active only in the gap; distilling
 * a tag pulls ALL its memories regardless, so a skipped cycle only delays, it
 * never loses content.
 */
export const DEFAULT_DISTILL_LOOKBACK_MS = 48 * 3600_000;

/**
 * Per-cycle ceiling on tag-driven /ReflectMemories calls (one LLM call each),
 * so a burst of active ADK users can't starve the nightly window for other
 * agents (Kern 1b). Sequential, not concurrent — matches the runner's existing
 * single-threaded shape. If more tags are active than this, the overflow is
 * recorded in `errors` and picked up on subsequent cycles (they stay active).
 */
export const DEFAULT_MAX_TAGS_PER_CYCLE = 200;

/**
 * Per-cycle ceiling on ADK candidate auto-promotions (#1205b-2). The nightly
 * cycle sweeps this agent's pending, scopeTag-bearing candidates and promotes
 * the eligible ones to own memory server-side (POST /AutoPromoteCandidates).
 * This bounds the blast radius of one cycle (Kern's cost-ceiling note); the
 * resource applies the same cap, and any overflow stays `pending` for a later
 * cycle. Mirror of resources/auto-promote-lib.ts's DEFAULT_MAX_AUTO_PROMOTE_
 * PER_CYCLE, duplicated across the npm-packaging boundary (src/ can't import
 * resources/ — see src/cli.ts) and kept in sync by value.
 */
export const DEFAULT_MAX_AUTO_PROMOTE_PER_CYCLE = 200;

/**
 * Per-run distillation gather cap (#1515). Tens, not thousands — a 3k
 * backlog drains across nights. Mirror of resources/memory-reflect-lib.ts
 * (src/ cannot import resources/).
 */
export const DEFAULT_MAX_MEMORIES_PER_RUN = 50;

/** Hard ceiling on FLAIR_REM_MAX_MEMORIES. Mirror of the resource-side cap. */
export const ABSOLUTE_MAX_MEMORIES_PER_RUN = 200;

/** Refuse to start if GET /Health cannot be served within this budget. */
export const DEFAULT_HEALTH_PREFLIGHT_MS = 2000;

/**
 * Resolve the per-run gather cap: explicit override > FLAIR_REM_MAX_MEMORIES
 * > DEFAULT_MAX_MEMORIES_PER_RUN, clamped to ABSOLUTE_MAX_MEMORIES_PER_RUN.
 */
export function resolveMaxMemoriesPerRun(
  override?: number,
  env: Record<string, string | undefined> = process.env,
): number {
  let resolved = DEFAULT_MAX_MEMORIES_PER_RUN;
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    resolved = Math.floor(override);
  } else {
    const fromEnv = Number(env.FLAIR_REM_MAX_MEMORIES);
    if (Number.isFinite(fromEnv) && fromEnv > 0) resolved = Math.floor(fromEnv);
  }
  return Math.min(resolved, ABSOLUTE_MAX_MEMORIES_PER_RUN);
}

export interface HealthPreflightResult {
  ok: boolean;
  elapsedMs: number;
  error?: string;
}

export type HealthProbe = (timeoutMs: number) => Promise<HealthPreflightResult>;

/**
 * Self-check that /Health can be served before snapshot/distillation.
 * Injected `healthProbe` is preferred (CLI uses fetch + AbortSignal). When
 * omitted, races `GET /Health` through apiCall against the same budget.
 */
export async function runHealthPreflight(
  apiCall: ApiCall,
  opts: { probe?: HealthProbe; timeoutMs?: number } = {},
): Promise<HealthPreflightResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HEALTH_PREFLIGHT_MS;
  const started = Date.now();
  if (opts.probe) return opts.probe(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      apiCall("GET", "/Health").then((body) => {
        if (body && typeof body === "object" && (body as Record<string, unknown>).ok === false) {
          throw new Error("GET /Health returned {ok:false}");
        }
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`GET /Health did not respond within ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    return { ok: true, elapsedMs: Date.now() - started };
  } catch (err: any) {
    return { ok: false, elapsedMs: Date.now() - started, error: err?.message ?? String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function formatHealthRefuseMessage(result: HealthPreflightResult, timeoutMs = DEFAULT_HEALTH_PREFLIGHT_MS): string {
  return `GET /Health could not be served within ${timeoutMs}ms (${result.error ?? "unknown error"}). Refusing to start REM so this run cannot take the instance down. Restore /Health, or \`flair rem pause\` to keep the scheduler from retrying.`;
}

export type ApiCall = (method: string, path: string, body?: unknown) => Promise<any>;

/**
 * Ops-API `search_by_conditions` helper (admin-authed). The runner is
 * agent-authed and cannot reach the ops port itself, so the CLI injects this
 * when admin credentials are available. When absent and the cycle reaches the
 * candidate-count step, the pending-candidate count is unknown.
 */
export type OpsSearch = (table: string, conditions: any[], getAttributes: string[]) => Promise<any[]>;

/**
 * flair#2680: a count the cycle prints. A number is the exact count from a
 * successful read; the object says why no count was taken.
 */
export type CountResult = number | { state: "unknown"; reason: string };

/** The cycle's pending-candidate count (flair#2680). */
export type PendingCandidateCount = CountResult;

export const PENDING_NO_ADMIN_REASON = "no admin credential for the operations API";

/** A count line's value: the count, `unknown (<reason>)`, or `—` when not reached. */
export function formatCount(count: CountResult | undefined): string {
  if (count === undefined) return "—";
  return typeof count === "number" ? String(count) : `unknown (${escapeMessageLines(count.reason)})`;
}

/** The `Pending:` value run-once prints. */
export function formatPendingCandidates(count: PendingCandidateCount | undefined): string {
  return formatCount(count);
}

/**
 * The `Auto-promoted:` line run-once prints for the auto-promote step's
 * outcome. `skipped` is the server's `skipped` list. flair#2714: incomplete
 * promotions (Memory written and stamped, candidate update threw, candidate
 * read back pending) and unconfirmed ones (the same throw, but the read did
 * not confirm the promotion on this row) are named on the line, never folded
 * into the promoted or skipped counts. A log row written before those fields
 * existed reads as 0.
 */
export function formatAutoPromoted(outcome: { promoted: number; skipped: number; incomplete?: number; unconfirmed?: number }): string {
  let line = `Auto-promoted: ${outcome.promoted} to own memory (${outcome.skipped} skipped)`;
  const incomplete = outcome.incomplete ?? 0;
  const unconfirmed = outcome.unconfirmed ?? 0;
  if (incomplete > 0) line += `; ${incomplete} incomplete (memory written, candidate update threw, candidate read back pending)`;
  if (unconfirmed > 0) line += `; ${unconfirmed} unconfirmed (memory written, candidate update threw, promotion on this row not confirmed)`;
  return line;
}

export interface RunnerOpts {
  agentId: string;
  flairVersion: string;
  apiCall: ApiCall;
  /**
   * Admin-authed REST call for the instance-wide, admin-only dedup step.
   * Defaults to `apiCall`. The CLI injects it when an admin credential is
   * available; agents cannot reach POST /MemoryDedupStats with their own key.
   */
  adminApiCall?: ApiCall;
  /**
   * Ops-API `search_by_conditions` helper (admin-authed). Injected by the CLI;
   * the runner is agent-authed and cannot reach the ops port itself. When
   * absent and the cycle reaches the candidate-count step, the
   * pending-candidate count is unknown.
   */
  opsSearch?: OpsSearch;
  /** Override snapshot root (testing). */
  snapshotRoot?: string;
  /** Override audit log path (testing). */
  logPath?: string;
  /** Override pause flag path (testing). */
  pauseFlagPath?: string;
  /** Override env-var check (testing). */
  envPaused?: boolean;
  /** When true, fetch and log but skip the snapshot write. */
  dryRun?: boolean;
  /** Override "now" (testing). */
  nowOverride?: Date;
  /**
   * #1205b-1: recency cutoff for adk: tag enumeration — only tags with memory
   * records created at/after this instant are treated as ACTIVE and distilled.
   * Defaults to now − DEFAULT_DISTILL_LOOKBACK_MS. Override in tests.
   */
  distillSince?: Date;
  /**
   * #1205b-1: per-cycle cap on tag-driven distillation calls (default
   * DEFAULT_MAX_TAGS_PER_CYCLE). Override in tests.
   */
  maxTagsPerCycle?: number;
  /**
   * #1205b-2: per-cycle cap on ADK candidate auto-promotions (default
   * DEFAULT_MAX_AUTO_PROMOTE_PER_CYCLE), passed to /AutoPromoteCandidates.
   * Override in tests.
   */
  maxAutoPromotePerCycle?: number;
  /**
   * flair#1257 slice 3: settle window (ms) for continuity-session selection —
   * a session distills only once its NEWEST entry is at least this old.
   * Defaults through resolveSettleMs (FLAIR_REM_SETTLE_HOURS, else 2h).
   * Override in tests.
   */
  settleMs?: number;
  /**
   * #1515: per-run gather cap passed to /ReflectMemories as maxMemories
   * (default DEFAULT_MAX_MEMORIES_PER_RUN / FLAIR_REM_MAX_MEMORIES).
   */
  maxMemoriesPerRun?: number;
  /**
   * #1515: health self-check before snapshot/distillation. CLI injects a
   * timed GET /Health. Tests inject a stub. When omitted, GET /Health goes
   * through apiCall with DEFAULT_HEALTH_PREFLIGHT_MS.
   */
  healthProbe?: HealthProbe;
  /** Override the health-preflight budget (testing). */
  healthTimeoutMs?: number;
}

export type RunnerStatus = "paused" | "completed" | "dry-run" | "unresolved" | "failed" | "refused";

/**
 * Audit-row `slice` field. Tracks which phase of FLAIR-NIGHTLY-REM
 * produced this row so log readers can distinguish snapshot-only cycles
 * from cycles with maintenance / distillation populated:
 *
 *   "1"             — snapshot + log only (slice-1, before #416)
 *   "2-maintenance" — snapshot + /MemoryMaintenance, distillation not
 *                     attempted this cycle (dry-run skip)
 *   "2"             — distillation attempted (success or failure — see
 *                     `candidates` / `errors`), per §3B (issue #707)
 */
export type RunnerSlice = "1" | "2-maintenance" | "2";

export interface RunnerLogRow {
  agentId: string;
  runAt: string;
  slice: RunnerSlice;
  status: RunnerStatus;
  dryRun?: boolean;
  snapshotPath?: string;
  memoryCount?: CountResult;
  soulCount?: CountResult;
  /** Absent when the cycle stopped before counting; see `PendingCandidateCount`. */
  pendingCandidates?: PendingCandidateCount;
  durationMs: number;
  errors: string[];
  /**
   * Writes on the nightly path (the maintenance and reflection calls and the
   * auto-promote and dedup writes) whose whole-request deadline expired
   * without a complete response: each may or may not have taken effect. They
   * are not in `errors`. A non-empty list makes `status` `unresolved`, never
   * `failed` or `completed`.
   */
  outcomeUnknown?: string[];
  /** Deliberate stage skips; errors alone fail the run. */
  skips: string[];
  /** `runAt` for a cycle with generation and no errors or skips. */
  distilledAt?: string;
  /** Slice-2 fields, written as empty placeholders so log readers don't break. */
  archived?: number;
  expired?: number;
  consolidated?: number;
  candidates?: string[];
  /**
   * #1205b-2: outcome of the server-side ADK auto-promote step (POST
   * /AutoPromoteCandidates), populated only when this cycle ran it and the
   * server returned a response without an error — i.e. a non-aborted,
   * non-dry-run cycle with active adk:
   * tags or selected settled continuity sessions (flair#1257 slice 3);
   * successful distillation is not required.
   * `promoted` is the count of candidates auto-promoted to own memory this
   * cycle; `skipped` the length of the server's `skipped` list (candidates
   * left pending by a fail-closed gate — absent scope tag, content-safety —
   * or for another reason the server names, such as a refused stamp or a
   * recorded row that changed). flair#2714: `incomplete` counts promotions
   * whose Memory row was written and stamped but whose candidate update
   * threw, with the candidate read back pending; `unconfirmed` counts the
   * same throw where the read did not confirm the promotion on this row.
   * Neither is counted in `promoted`. A later cycle re-sweeps a candidate still
   * pending and can adopt its recorded row without writing another one, when
   * the row identity is recorded on the candidate and the row still passes
   * the sweep's checks, approval included. Each is 0 when the server's
   * response has no such list. Absent for dry-run cycles and cycles with
   * neither. Rows written before flair#2714 have neither count, so both read
   * as 0 there.
   */
  autoPromoted?: {
    promoted: number;
    skipped: number;
    incomplete?: number;
    unconfirmed?: number;
  };
  /**
   * flair#1257 slice 3: count of SETTLED continuity sessions distilled this
   * cycle (scope:"tagged" with the session's adk:continuity: tag, focus
   * "continuity"). Absent for dry-run cycles or when no session had settled.
   */
  continuitySessions?: number;
  /**
   * flair-quality Slice 1c: instance-wide near-duplicate CLUSTER count,
   * populated when the POST /MemoryDedupStats step (below) succeeds this
   * cycle. Unlike every other field on this row, this is NOT scoped to
   * `agentId` — it's a whole-instance stat, mirrored here for audit-log
   * convenience. The CANONICAL copy `/HealthDetail` reads lives server-side
   * at REM_DEDUP_STATS_PATH (resources/dedup-cluster.ts), written directly
   * by the resource — see resources/MemoryDedupStats.ts's module doc for
   * why the runner's own log copy is NOT the source of truth (remote/
   * federated flairUrl deployments would leave HealthDetail with nothing to
   * read otherwise). Absent when dry-run skipped the step, the call failed
   * (see `errors`), or the response didn't carry the expected shape.
   *
   * flair#2596: when the embedding-space guard refused the sweep (the store's
   * model stamps were not verified uniform), the resource answers with null
   * counts and the guard's named state; that response is recorded HERE, below,
   * as the second variant rather than treated as an unexpected shape.
   */
  dedup?: {
    clusterCount: number;
    largestClusterSize: number;
    totalMemoriesInClusters: number;
    computedAt: string;
  } | {
    clusterCount: null;
    largestClusterSize: null;
    totalMemoriesInClusters: null;
    computedAt: string;
    embeddingSpace: { state: string; reason: string | null };
  };
  /**
   * #1515: per-run distillation bound actually applied this cycle. Absent
   * on pause / health-refuse / dry-run (no distill attempted).
   */
  distill?: {
    gathered: number;
    unreflected: number;
    maxMemories: number;
    aborted?: boolean;
  };
}

export interface RunnerResult {
  status: RunnerStatus;
  logRow: RunnerLogRow;
  snapshotPath?: string;
}

function readPauseSentinel(path: string): boolean {
  try {
    const contents = readFileSync(path, "utf-8");
    // Existence alone is enough; the body is just a touch-timestamp.
    return contents.length >= 0;
  } catch {
    return false;
  }
}

/**
 * A failed append of the nightly audit row. The row is carried so the CLI can
 * still report an unknown write outcome (exit 3) even though the log failed.
 */
export class RunnerLogWriteError extends Error {
  readonly row: RunnerLogRow;

  constructor(row: RunnerLogRow, cause: unknown) {
    super(`could not append the nightly log row: ${(cause as { message?: unknown })?.message ?? String(cause)}`);
    this.name = "RunnerLogWriteError";
    this.row = row;
  }
}

function appendLogRow(logPath: string, row: RunnerLogRow): void {
  const dir = dirname(logPath);
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(logPath, JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch (err) {
    throw new RunnerLogWriteError(row, err);
  }
}

/**
 * Coerces a Harper REST list response into a flat array. The /Memory and
 * /Soul resources can return either an array directly or a paginated shape
 * `{ results: [], items: [] }` depending on path/options.
 */
function asArray(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.results)) return obj.results as any[];
    if (Array.isArray(obj.items)) return obj.items as any[];
  }
  return [];
}

/**
 * A Memory or Soul read's rows. An unrecognised body is a failed read, not an
 * empty result: `asArray` would report it as 0, which reads as an empty store.
 */
function rowsFromRead(raw: unknown, label: string): any[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.results)) return obj.results as any[];
    if (Array.isArray(obj.items)) return obj.items as any[];
  }
  throw new Error(`${label} returned an unexpected response shape`);
}

/**
 * Best-effort extraction of a readable message out of a thrown API error.
 * `api()` (src/cli.ts) throws an ApiHttpError for a non-2xx HTTP response
 * (flair#2764). When that error was built from a non-empty response body
 * (ApiHttpError.fromResponse), its unredacted text is parsed here
 * (apiErrorRawBody); otherwise (the credential-less 403 and a refused redirect
 * carry only a message, as does any other error) the message is parsed
 * instead. /ReflectMemories's 503 (no backend configured) and 502
 * (distillation_failed) bodies are JSON `{ error: string, detail?: string }`.
 * A JSON object with a string `error` becomes one bounded line through
 * boundErrorText, which redacts the credential values read from the request's
 * Authorization header (credentialsInHeader) from the server's text within the
 * scope stated on ApiHttpError, or withholds that text when the header's
 * credential could not be read and the response text was non-empty, even when
 * the text derived from it is empty (a prefix added when the line is written
 * is outside the scope):
 * `error: detail` when `detail` is a non-empty string and `error` alone
 * otherwise, so distinct failure modes read distinctly in the audit log
 * instead of as a raw JSON blob. Text that is not JSON, or JSON without a
 * string `error`, falls back to the error's message.
 */
function describeApiError(err: unknown): string {
  const message = typeof err === "string" ? err : (err as any)?.message ?? String(err);
  try {
    const parsed = JSON.parse(apiErrorRawBody(err) || message);
    if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
      const detail = typeof parsed.detail === "string" ? parsed.detail : "";
      return boundErrorText(err, detail ? `${parsed.error}: ${detail}` : parsed.error);
    }
  } catch {
    // Not a JSON error body — network error, plain string, etc.
  }
  return message;
}

function structuredApiError(err: unknown): string | null {
  const message = apiErrorRawBody(err) || (typeof err === "string" ? err : (err as { message?: unknown })?.message);
  if (typeof message !== "string") return null;
  try {
    const body = JSON.parse(message);
    return body && typeof body.error === "string" ? body.error : null;
  } catch { return null; }
}

/** The server's structured pause response. */
export function isRemAbortedFailure(err: unknown): boolean {
  return (err as { status?: unknown })?.status === 503 && structuredApiError(err) === "rem_aborted";
}

/** A missing generative backend alone no longer fails the run (#924). */
export function isNoBackendConfigured(err: unknown): boolean {
  return (err as { status?: unknown })?.status === 503
    && structuredApiError(err) === "No generative backend configured. See the models configuration docs.";
}

/**
 * True when this agent owns any `adk:<app>:<user>` tag, regardless of
 * recency. Continuity session tags are excluded (they are not per-user).
 * Used so an idle ADK agent (no tag activity inside the 48h window) is
 * never treated as non-ADK and distilled with scope:"all" (#1515 / #1205b).
 */
export function hasAdkUserTags(memories: any[], agentId: string): boolean {
  for (const m of memories) {
    if (!m || typeof m !== "object") continue;
    if (m.agentId !== agentId) continue;
    const mt = m.tags;
    if (!Array.isArray(mt)) continue;
    for (const t of mt) {
      if (typeof t !== "string") continue;
      if (t.startsWith(CONTINUITY_TAG_PREFIX)) continue;
      if (t.startsWith(ADK_TAG_PREFIX)) return true;
    }
  }
  return false;
}

/**
 * Counts pending memory candidates for the agent.
 *
 * Uses the ops-API `search_by_conditions` convention (admin-authed) via the
 * injected `opsSearch` helper — the same shape `flair rem candidates` uses.
 * A failed query returns `unknown` with the error (flair#2680).
 */
async function fetchPendingCandidateCount(opsSearch: OpsSearch, agentId: string): Promise<PendingCandidateCount> {
  try {
    const rows: unknown = await opsSearch("MemoryCandidate", [
      { search_attribute: "agentId", search_type: "equals", search_value: agentId },
      { search_attribute: "status", search_type: "equals", search_value: "pending" },
    ], ["id"]);
    if (!Array.isArray(rows)) return { state: "unknown", reason: "ops API returned an unexpected response shape" };
    return rows.length;
  } catch (err: any) {
    return { state: "unknown", reason: err?.message || String(err) };
  }
}

/**
 * Derive the DISTINCT active `adk:<app>:<user>` tags from an agent's memory
 * set (#1205b-1). "Active" = the memory was created at/after `sinceDate`.
 * Returns the distinct set, sorted for determinism.
 *
 * Operates over the memories the runner ALREADY fetched for the snapshot
 * (step 2's `GET /Memory?agentId=<id>`), so enumeration adds NO extra query
 * and NO additional table scan on top of what the cycle already does — a
 * separate bounded distinct-tag DB query is NOT available here: the Memory
 * resource exposes no REST `search_by_conditions` handler (that verb 405s —
 * only MemoryCandidate overrides it), and Harper's ops-API `search_by_
 * conditions` needs admin creds the agent-authed nightly runner doesn't carry.
 * Reusing the already-loaded set is cheaper than either (no second round-trip)
 * and sidesteps that seam entirely. See the module header + issue #1205.
 *
 * The recency cutoff is applied in-memory here as the threshold-gate (Kern 1a):
 * a tag with no records at/after `sinceDate` is idle and is skipped for free.
 * Distilling a tag later still pulls ALL its memories (scope:"tagged" ignores
 * recency), so a skipped cycle only delays, never loses.
 *
 * OWNER-ONLY (Sherlock's user-enumeration-oracle flag): tags are collected
 * ONLY from records whose `agentId` equals `agentId` (the runner's own id).
 * This is load-bearing, NOT belt-and-suspenders: the snapshot fetch
 * (`GET /Memory?agentId=<id>`) resolves through Memory's "open-within-org"
 * read scope and returns org-wide rows — the `?agentId=` query param is NOT an
 * owner filter (verified empirically against Harper, #1205b-1). Without this
 * per-record agentId check the runner would enumerate (and try to distill)
 * OTHER agents' adk tags — a cross-agent user-enumeration oracle. Filtering
 * here confines enumeration to the runner's own users, and the reduction is
 * pure in-process (no endpoint an attacker could point at another id).
 */
export function deriveActiveAdkTags(memories: any[], sinceDate: Date, agentId: string): string[] {
  const tags = new Set<string>();
  for (const m of memories) {
    if (!m || typeof m !== "object") continue;
    // Owner scope: only this agent's own records (the fetch is org-wide).
    if (m.agentId !== agentId) continue;
    const createdAt = m.createdAt;
    // Recency / threshold gate: skip idle tags (no record since the cutoff).
    if (!createdAt || new Date(createdAt) < sinceDate) continue;
    const mt = m.tags;
    if (!Array.isArray(mt)) continue;
    for (const t of mt) {
      // flair#1257 slice 3: continuity tags share the adk: prefix but are
      // per-SESSION journals, not per-user ADK tags — they get their own
      // settle-window selection (deriveSettledContinuityTags). Admitting
      // them here would distill a session that is still LIVE (the recency
      // rule treats "written recently" as a reason TO distill; for a
      // journal it is the reason NOT to).
      if (typeof t === "string" && t.startsWith(CONTINUITY_TAG_PREFIX)) continue;
      if (typeof t === "string" && t.startsWith(ADK_TAG_PREFIX)) tags.add(t);
    }
  }
  return [...tags].sort();
}

/**
 * Derive the DISTINCT continuity-session tags that are SETTLED and still
 * distillable (flair#1257 slice 3 — the session-selection step). A tag is
 * returned iff, over this agent's OWN un-expired journal rows carrying it:
 *
 *   - the NEWEST entry's createdAt is at least `settleMs` old (the settle
 *     window, Kern's ruling — measured on the newest entry so a long-running
 *     session that wrote 30min ago is still live and excluded), and
 *   - at least one entry is un-expired (`expiresAt` absent or in the future)
 *     — "younger than TTL expiry": a fully-expired session has nothing left
 *     to distill (its rows are reaped, or excluded from the gather either
 *     way; see resources/MemoryReflect.ts's expired-row skip).
 *
 * Same owner-scoping discipline as deriveActiveAdkTags above (the snapshot
 * fetch is org-wide; the per-record agentId check is load-bearing — no
 * cross-agent session enumeration), and the same no-extra-query property:
 * this reduces over the memories the cycle already fetched.
 */
export function deriveSettledContinuityTags(
  memories: any[],
  params: { agentId: string; now: Date; settleMs: number },
): string[] {
  const { agentId, now, settleMs } = params;
  const newestByTag = new Map<string, number>();
  for (const m of memories) {
    if (!m || typeof m !== "object") continue;
    if (m.agentId !== agentId) continue; // owner scope (fetch is org-wide)
    // The JOURNAL is the ephemeral tier. Promoted rows PRESERVE the session
    // scopeTag but are persistent — counting them would keep a session
    // selectable (and re-distilled) forever after its journal expired.
    if (m.durability !== "ephemeral") continue;
    // TTL: only un-expired rows count — an expired row neither keeps a
    // session selectable nor (below) marks it live.
    if (typeof m.expiresAt === "string" && m.expiresAt !== "" && new Date(m.expiresAt) <= now) continue;
    const createdAt = m.createdAt ? new Date(m.createdAt).getTime() : NaN;
    if (!Number.isFinite(createdAt)) continue;
    const mt = m.tags;
    if (!Array.isArray(mt)) continue;
    for (const t of mt) {
      if (typeof t !== "string" || !t.startsWith(CONTINUITY_TAG_PREFIX)) continue;
      if (t.length <= CONTINUITY_TAG_PREFIX.length) continue; // bare prefix is not a session
      const prev = newestByTag.get(t);
      if (prev === undefined || createdAt > prev) newestByTag.set(t, createdAt);
    }
  }
  const settled: string[] = [];
  const cutoff = now.getTime() - settleMs;
  for (const [tag, newest] of newestByTag) {
    if (newest <= cutoff) settled.push(tag);
  }
  return settled.sort();
}

/**
 * Runs one nightly cycle for the given agent. See module header for steps.
 * Pure orchestration; all I/O goes through injected dependencies.
 */
export async function runNightlyCycle(opts: RunnerOpts): Promise<RunnerResult> {
  // Validate stage response envelopes before their existing error handlers.
  const apiCall = opts.apiCall;
  opts = { ...opts, apiCall: async (method, path, body) => {
    const raw = await apiCall(method, path, body);
    const stage = ["/MemoryMaintenance", "/ReflectMemories", "/AutoPromoteCandidates", "/MemoryDedupStats"];
    if (method === "POST" && stage.includes(path) &&
        (!raw || typeof raw !== "object" || Array.isArray(raw))) {
      throw new Error("unexpected " + path + " response shape: expected an object");
    }
    return raw;
  } };
  const startedAt = opts.nowOverride ?? new Date();
  const startedMs = startedAt.getTime();
  const logPath = opts.logPath ?? REM_NIGHTLY_LOG;
  const pauseFlagPath = opts.pauseFlagPath ?? REM_PAUSE_FLAG;
  const envPaused = opts.envPaused ?? process.env.FLAIR_REM_PAUSE === "1";

  const baseRow: Omit<RunnerLogRow, "status" | "durationMs"> = {
    agentId: opts.agentId,
    runAt: startedAt.toISOString(),
    slice: "1",
    errors: [],
    skips: [],
  };

  // Step 1: pre-flight (pause)
  if (envPaused || (existsSync(pauseFlagPath) && readPauseSentinel(pauseFlagPath))) {
    const row: RunnerLogRow = {
      ...baseRow,
      status: "paused",
      durationMs: Date.now() - startedMs,
      errors: [],
    };
    appendLogRow(logPath, row);
    return { status: "paused", logRow: row };
  }

  const errors: string[] = [];
  // A deadline expiry on a write can leave an effect behind: it is carried
  // apart from `errors` and makes the cycle `unresolved`.
  const outcomeUnknown: string[] = [];
  // flair#924 defect 1: deliberate skips (no backend / idle ADK / operator
  // pause) land here, not in `errors`. Dedup so a per-tag or per-stage repeat
  // of the same reason is recorded once.
  const skips: string[] = [];
  const pushSkipOnce = (reason: string): void => {
    if (!skips.includes(reason)) skips.push(reason);
  };
  const NO_BACKEND_SKIP = "distillation skipped: no generative backend configured";
  const healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_PREFLIGHT_MS;
  const health = await runHealthPreflight(opts.apiCall, {
    probe: opts.healthProbe,
    timeoutMs: healthTimeoutMs,
  });
  if (!health.ok) {
    const row: RunnerLogRow = {
      ...baseRow,
      status: "refused",
      durationMs: Date.now() - startedMs,
      errors: [formatHealthRefuseMessage(health, healthTimeoutMs)],
    };
    appendLogRow(logPath, row);
    return { status: "refused", logRow: row };
  }

  // Step 2: snapshot
  let snapshotPath: string | undefined;
  let memoryCount: CountResult = 0;
  let soulCount: CountResult = 0;
  let pendingCandidates: PendingCandidateCount | undefined;
  // #1205b-1: the memories fetched here (for the snapshot) are reused by the
  // step-5 tag enumeration — no second fetch. Hoisted so step 5 can read them.
  let fetchedMemories: any[] = [];
  let memories: any[] | undefined;
  let souls: any[] | undefined;
  let readOrSnapshotFailed = false;

  // The two reads are independent: when one fails the other still reports its
  // exact count, and each failed read is named under `Errors:`.
  try {
    memories = rowsFromRead(
      await opts.apiCall("GET", `/Memory?agentId=${encodeURIComponent(opts.agentId)}`),
      "GET /Memory",
    );
    memoryCount = memories.length;
  } catch (err: any) {
    const reason = err?.message ?? String(err);
    memoryCount = { state: "unknown", reason };
    errors.push(`memory-count: ${reason}`);
    readOrSnapshotFailed = true;
  }
  try {
    souls = rowsFromRead(
      await opts.apiCall("GET", `/Soul?agentId=${encodeURIComponent(opts.agentId)}`),
      "GET /Soul",
    );
    soulCount = souls.length;
  } catch (err: any) {
    const reason = err?.message ?? String(err);
    soulCount = { state: "unknown", reason };
    errors.push(`soul-count: ${reason}`);
    readOrSnapshotFailed = true;
  }
  fetchedMemories = memories ?? [];

  if (memories && souls) {
    try {
      // For the snapshot's soul.json: keep the full multi-row shape if there
      // are multiple souls (different keys), or unwrap a single-row response.
      const soulForSnapshot = souls.length === 1 ? souls[0] : souls.length > 1 ? souls : null;

      // flair#2680: a failed count is a failed check (an `errors` entry), not 0.
      // With no admin credential no query runs; when the cycle reaches this step
      // the count is reported unknown.
      if (opts.opsSearch) {
        pendingCandidates = await fetchPendingCandidateCount(opts.opsSearch, opts.agentId);
        if (typeof pendingCandidates !== "number") errors.push(`pending-count: ${pendingCandidates.reason}`);
      } else {
        pendingCandidates = { state: "unknown", reason: PENDING_NO_ADMIN_REASON };
      }

      if (!opts.dryRun) {
        const created = await createSnapshot({
          agentId: opts.agentId,
          flairVersion: opts.flairVersion,
          memories,
          soul: soulForSnapshot as Record<string, unknown> | null,
          pendingCandidateCount: typeof pendingCandidates === "number" ? pendingCandidates : null,
          rootOverride: opts.snapshotRoot,
          nowOverride: opts.nowOverride,
        });
        snapshotPath = created.path;
      }
    } catch (err: any) {
      errors.push(`snapshot: ${err?.message ?? String(err)}`);
      readOrSnapshotFailed = true;
    }
  }

  if (readOrSnapshotFailed) {
    const row: RunnerLogRow = {
      ...baseRow,
      status: "failed",
      memoryCount,
      soulCount,
      pendingCandidates,
      durationMs: Date.now() - startedMs,
      errors,
    };
    appendLogRow(logPath, row);
    return { status: "failed", logRow: row };
  }

  // Step 3: maintenance — soft-delete expired + soft-archive stale.
  // Delegates to /MemoryMaintenance (same endpoint `flair rem light` uses).
  // In dry-run mode the snapshot wasn't written, but we still want to know
  // what maintenance WOULD do — POST with dryRun=true so the response counts
  // are accurate without mutating state.
  let archived = 0;
  let expired = 0;
  let sliceLabel: RunnerLogRow["slice"] = "2-maintenance";

  try {
    // Only an id is sent: an empty or absent agentId is omitted rather than
    // sent as an empty string.
    const maintBody: Record<string, unknown> = { dryRun: opts.dryRun ?? false };
    if (opts.agentId) maintBody.agentId = opts.agentId;
    const maintRaw = await opts.apiCall("POST", "/MemoryMaintenance", maintBody);
    if (maintRaw && typeof maintRaw === "object") {
      const obj = maintRaw as Record<string, unknown>;
      if (obj.error) {
        // /MemoryMaintenance returned { error: "..." } — treat as failure.
        throw new Error(String(obj.error));
      }
      expired = typeof obj.expired === "number" ? obj.expired : 0;
      archived = typeof obj.archived === "number" ? obj.archived : 0;
    }
  } catch (err: any) {
    if (err instanceof ApiRequestOutcomeUnknown) {
      // The maintenance write may have landed. Do not continue writing state
      // whose order depended on it, and do not report a plain failure.
      outcomeUnknown.push(`maintenance: ${err.message}`);
      const row: RunnerLogRow = {
        ...baseRow,
        slice: sliceLabel,
        status: "unresolved",
        snapshotPath,
        memoryCount,
        soulCount,
        pendingCandidates,
        durationMs: Date.now() - startedMs,
        errors,
        outcomeUnknown,
        skips,
      };
      appendLogRow(logPath, row);
      return { status: "unresolved", logRow: row, snapshotPath };
    }
    errors.push(`maintenance: ${err?.message ?? String(err)}`);
    const row: RunnerLogRow = {
      ...baseRow,
      slice: sliceLabel,
      status: "failed",
      snapshotPath,
      memoryCount,
      soulCount,
      pendingCandidates,
      durationMs: Date.now() - startedMs,
      errors,
    };
    appendLogRow(logPath, row);
    return { status: "failed", logRow: row, snapshotPath };
  }

  // Step 5: distillation — call /ReflectMemories with execute:true, now that
  // maintenance has succeeded. Per spec § 3B, dryRun skips the call entirely:
  // staging MemoryCandidate rows and spending model tokens are side effects,
  // the same way dryRun skips the snapshot write.
  // When the call IS attempted (success or failure), the audit row's `slice`
  // flips to "2" — "2-maintenance" is reserved for the dry-run skip case.
  //
  // #1205b-1 — TAG-AWARE distillation. First enumerate the active
  // adk:<app>:<user> tags for this agentId. If any exist, this is (or includes)
  // an ADK agentId whose users share one agentId and are separated ONLY by
  // tag: distill ONCE PER TAG under scope:"tagged" so each user's candidates
  // are distilled from that user's sessions alone (no cross-user bleed). If
  // NONE exist, this is an ordinary single-tenant agent — fall back to the
  // unchanged agentId-only scope:"recent" distill so non-ADK agents behave
  // exactly as before. The single-node-runs-the-timer property is unchanged:
  // this all runs inside the one cycle on the one node.
  let candidates: string[] | undefined;
  // #1205b-2: outcome of the post-distillation auto-promote step, assigned
  // inside the !dryRun block below (only when this is an ADK agentId or a
  // cycle that distilled settled continuity sessions — flair#1257 slice 3).
  let autoPromoted: RunnerLogRow["autoPromoted"];
  // flair#1257 slice 3: settled continuity sessions distilled this cycle.
  let continuitySessions: RunnerLogRow["continuitySessions"];
  // #1515: aggregate gather stats from every /ReflectMemories call this cycle.
  let distill: RunnerLogRow["distill"];
  let distillAborted = false;
  let distillRan = false;

  const collectStagedIds = (obj: Record<string, unknown>): string[] =>
    asArray(obj.candidates)
      .map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>).id : c))
      .filter((id): id is string => typeof id === "string");

  const noteGather = (obj: Record<string, unknown>, maxMemories: number): void => {
    if (!Array.isArray(obj.candidates) || obj.count !== obj.candidates.length
      || typeof obj.model !== "string" || !obj.model.trim()
      || !obj.candidates.every((c: unknown) => c && typeof c === "object" && typeof (c as { id?: unknown }).id === "string" && (c as { id: string }).id.length > 0)
      || !Number.isInteger(obj.gathered) || (obj.gathered as number) < 0
      || !Number.isInteger(obj.unreflected) || (obj.unreflected as number) < 0
      || (obj.gathered === 0 && obj.candidates.length > 0)) {
      throw new Error("unexpected /ReflectMemories response shape");
    }
    distillRan ||= (obj.gathered as number) > 0;
    const gathered = typeof obj.gathered === "number" ? obj.gathered : 0;
    const unreflected = typeof obj.unreflected === "number" ? obj.unreflected : 0;
    if (!distill) {
      distill = { gathered, unreflected, maxMemories };
      return;
    }
    distill.gathered += gathered;
    distill.unreflected += unreflected;
  };

  const cycleIsAborted = (): boolean =>
    process.env.FLAIR_REM_PAUSE === "1" || (existsSync(pauseFlagPath) && readPauseSentinel(pauseFlagPath));

  if (!opts.dryRun) {
    sliceLabel = "2";

    const distillSince = opts.distillSince ?? new Date(startedMs - DEFAULT_DISTILL_LOOKBACK_MS);
    const maxTags = opts.maxTagsPerCycle ?? DEFAULT_MAX_TAGS_PER_CYCLE;
    const maxMemories = resolveMaxMemoriesPerRun(opts.maxMemoriesPerRun);
    // Derive active adk: tags from the memories already fetched in step 2 — no
    // extra query/scan. See deriveActiveAdkTags for why a separate bounded DB
    // query isn't available (Memory has no REST search handler; ops-API needs
    // admin the runner lacks).
    const activeAdkTags = deriveActiveAdkTags(fetchedMemories, distillSince, opts.agentId);
    const adkShaped = hasAdkUserTags(fetchedMemories, opts.agentId);

    if (activeAdkTags.length > 0) {
      // Per-tag distillation path (ADK). One scope:"tagged" call per active
      // tag; aggregate every batch's staged ids into the single `candidates`
      // list. A per-tag failure is recorded and does NOT abort the remaining
      // tags (or the cycle) — the same non-fatal discipline the agentId-only
      // path uses below.
      const staged: string[] = [];
      const tagsToRun = activeAdkTags.slice(0, maxTags);
      if (activeAdkTags.length > maxTags) {
        errors.push(
          `distillation: ${activeAdkTags.length} active adk tags exceed the per-cycle cap (${maxTags}); ${activeAdkTags.length - maxTags} deferred to a later cycle`,
        );
      }
      for (const tag of tagsToRun) {
        if (cycleIsAborted()) {
          distillAborted = true;
          skips.push("distillation: aborted by operator (flair rem pause or FLAIR_REM_PAUSE=1)");
          break;
        }
        await yieldToEventLoop();
        try {
          const reflectRaw = await opts.apiCall("POST", "/ReflectMemories", {
            agentId: opts.agentId,
            execute: true,
            scope: "tagged",
            tag,
            maxMemories,
          });
          const obj = (reflectRaw && typeof reflectRaw === "object") ? (reflectRaw as Record<string, unknown>) : {};
          if (obj.error) {
            errors.push(`distillation[${tag}]: ${describeApiError(obj.error)}`);
          } else {
            noteGather(obj, maxMemories);
            staged.push(...collectStagedIds(obj));
          }
        } catch (err: any) {
          if (err instanceof ApiRequestOutcomeUnknown) {
            // May have staged candidates; reported apart from `errors`.
            outcomeUnknown.push(`distillation[${tag}]: ${describeApiError(err)}`);
            continue;
          }
          if (isNoBackendConfigured(err)) {
            pushSkipOnce(NO_BACKEND_SKIP);
            break;
          }
          if (isRemAbortedFailure(err)) {
            pushSkipOnce("distillation: aborted by operator (rem_aborted)");
            distillAborted = true;
            break;
          }
          errors.push(`distillation[${tag}]: ${describeApiError(err)}`);
        }
      }
      // `candidates` is defined (even if empty) whenever distillation was
      // ATTEMPTED this cycle — same contract as the agentId-only path.
      candidates = staged;
    } else if (adkShaped) {
      // ADK agentId whose users are all idle this window. Do NOT fall through
      // to scope:"all" — that mixes every user's backlog (#1205b bleed).
      // Active tags will be re-selected next cycle when they have recent rows.
      skips.push(
        "distillation: ADK agent has no active adk tags this cycle; skipped agentId-wide distill to avoid cross-user bleed",
      );
    } else {
      // AgentId-only path (non-ADK). scope:"all" + oldest-unreflected cap so
      // a multi-thousand backlog drains across nights (#1515) instead of
      // only the default 24h recent window.
      try {
        await yieldToEventLoop();
        const reflectRaw = await opts.apiCall("POST", "/ReflectMemories", {
          agentId: opts.agentId,
          execute: true,
          scope: "all",
          maxMemories,
        });
        const obj = (reflectRaw && typeof reflectRaw === "object") ? (reflectRaw as Record<string, unknown>) : {};
        if (obj.error) {
          errors.push(`distillation: ${describeApiError(obj.error)}`);
        } else {
          noteGather(obj, maxMemories);
          candidates = collectStagedIds(obj);
        }
      } catch (err: any) {
        // Distillation failure is recorded, not fatal — maintenance already
        // succeeded and the cycle's guaranteed steps are done (spec § 3B item
        // 3). Zero partial candidates is guaranteed server-side (all-or-
        // nothing staging in /ReflectMemories). rem_aborted IS fatal to the
        // rest of this cycle (no auto-promote / dedup).
        if (err instanceof ApiRequestOutcomeUnknown) {
          outcomeUnknown.push(`distillation: ${describeApiError(err)}`);
        } else if (isNoBackendConfigured(err)) {
          pushSkipOnce(NO_BACKEND_SKIP);
        } else {
          if (isRemAbortedFailure(err)) {
            pushSkipOnce("distillation: aborted by operator (rem_aborted)");
            distillAborted = true;
          } else errors.push(`distillation: ${describeApiError(err)}`);
        }
      }
    }

    // ── Step 5a (flair#1257 slice 3): continuity-session distillation ─────────
    // Runs IN ADDITION to whichever path above ran — continuity journals are
    // per-session, not per-user, and a non-ADK agent (the primary continuity
    // consumer) still gets its regular agentId-only distill above. Selection:
    // deriveSettledContinuityTags — only SETTLED (newest entry older than the
    // settle window; never a live session) and un-expired sessions. Each runs
    // scope:"tagged" with focus:"continuity" (the server enforces the
    // continuity guard set for continuity tags regardless — the focus here is
    // explicitness, not the enforcement point). Shares the per-cycle tag cap
    // with the ADK path (Kern 1b); a deferred SETTLED session stays settled
    // and is re-selected next cycle while its rows are un-expired (with the
    // default 24h TTL and a nightly cadence a deferral can age a session out
    // — acceptable at the 200-tag cap, recorded in `errors` when it happens).
    // Same non-fatal per-tag failure discipline as the ADK path.
    const settleMs = resolveSettleMs(opts.settleMs);
    const settledContinuityTags = deriveSettledContinuityTags(fetchedMemories, {
      agentId: opts.agentId,
      now: startedAt,
      settleMs,
    });
    const continuityBudget = Math.max(0, maxTags - Math.min(activeAdkTags.length, maxTags));
    const continuityToRun = settledContinuityTags.slice(0, continuityBudget);
    if (settledContinuityTags.length > continuityToRun.length) {
      errors.push(
        `distillation: ${settledContinuityTags.length - continuityToRun.length} settled continuity session(s) deferred by the per-cycle tag cap (${maxTags}); re-selected next cycle while un-expired`,
      );
    }
    if (!distillAborted && continuityToRun.length > 0) {
      // `candidates` is defined whenever distillation was ATTEMPTED (same
      // contract as both paths above).
      candidates = candidates ?? [];
      let distilled = 0;
      for (const tag of continuityToRun) {
        if (distillAborted || cycleIsAborted()) {
          distillAborted = true;
          skips.push("distillation: aborted by operator (flair rem pause or FLAIR_REM_PAUSE=1)");
          break;
        }
        await yieldToEventLoop();
        try {
          const reflectRaw = await opts.apiCall("POST", "/ReflectMemories", {
            agentId: opts.agentId,
            execute: true,
            scope: "tagged",
            tag,
            focus: "continuity",
            maxMemories,
          });
          const obj = (reflectRaw && typeof reflectRaw === "object") ? (reflectRaw as Record<string, unknown>) : {};
          if (obj.error) {
            errors.push(`distillation[${tag}]: ${describeApiError(obj.error)}`);
          } else {
            noteGather(obj, maxMemories);
            candidates.push(...collectStagedIds(obj));
            distilled++;
          }
        } catch (err: any) {
          if (err instanceof ApiRequestOutcomeUnknown) {
            // May have staged candidates; reported apart from `errors`.
            outcomeUnknown.push(`distillation[${tag}]: ${describeApiError(err)}`);
            continue;
          }
          if (isNoBackendConfigured(err)) {
            pushSkipOnce(NO_BACKEND_SKIP);
            break;
          }
          if (isRemAbortedFailure(err)) {
            pushSkipOnce("distillation: aborted by operator (rem_aborted)");
            distillAborted = true;
            break;
          }
          errors.push(`distillation[${tag}]: ${describeApiError(err)}`);
        }
      }
      continuitySessions = distilled;
    }

    // ── Step 5b (#1205b-2): server-side ADK auto-promote ───────────────────────
    // For an ADK agentId (active adk: tags this cycle) OR a cycle that
    // distilled settled continuity sessions (flair#1257 slice 3 — continuity
    // candidates carry the session's adk:continuity: scopeTag and ride the
    // same server-side sweep, promoted default-private-unless per Sherlock's
    // ruling). An agent with neither has no scopeTag-bearing candidates, so
    // there is nothing to auto-promote and no call is made. The SERVER
    // enforces every security invariant (memory-only target, fail-closed tag
    // lineage, content-safety, machine reviewerId, default-private
    // visibility) — the runner only TRIGGERS the sweep; it never itself
    // decides where a claim lands or who can read it. Non-fatal like
    // distillation: a failure is recorded and the candidates stay pending
    // (re-swept next cycle, or promotable by the human `rem promote` path).
    // Bounded by the per-cycle cap.
    if (!distillAborted && (activeAdkTags.length > 0 || continuityToRun.length > 0)) {
      try {
        const apRaw = await opts.apiCall("POST", "/AutoPromoteCandidates", {
          agentId: opts.agentId,
          limit: opts.maxAutoPromotePerCycle ?? DEFAULT_MAX_AUTO_PROMOTE_PER_CYCLE,
        });
        const obj = (apRaw && typeof apRaw === "object") ? (apRaw as Record<string, unknown>) : {};
        if (obj.error) {
          errors.push(`auto-promote: ${describeApiError(obj.error)}`);
        } else {
          const promotedCount = typeof obj.count === "number" ? obj.count : asArray(obj.promoted).length;
          const skippedCount = asArray(obj.skipped).length;
          // flair#2714: a promotion whose candidate update threw is reported
          // apart from `promoted`; carry its counts instead of dropping them.
          const incompleteCount = asArray(obj.incomplete).length;
          const unconfirmedCount = asArray(obj.unconfirmed).length;
          autoPromoted = { promoted: promotedCount, skipped: skippedCount, incomplete: incompleteCount, unconfirmed: unconfirmedCount };
        }
      } catch (err: any) {
        if (err instanceof ApiRequestOutcomeUnknown) {
          // The sweep may have promoted candidates; its outcome is unknown.
          outcomeUnknown.push(`auto-promote: ${describeApiError(err)}`);
        } else {
          errors.push(`auto-promote: ${describeApiError(err)}`);
        }
      }
    }
  }

  // Step 6 (flair-quality Slice 1c): instance-wide dedup-cluster stat.
  // Distinct from every step above — NOT scoped to opts.agentId. Runs ONCE
  // per cycle, after the per-agent passes (spec: "a new instance-wide step
  // in the REM nightly runner... runs once per cycle, after the per-agent
  // passes"). Skipped in dry-run for the same reason distillation is:
  // persisting the stat file is a side effect. Non-fatal on failure — e.g.
  // POST /MemoryDedupStats is admin-gated (resources/MemoryDedupStats.ts),
  // so a non-admin agent's nightly cycle records a `dedup:` error here and
  // otherwise completes normally; maintenance + distillation already stand.
  //
  // NOTE (flagged for review): if MULTIPLE agents on the same instance each
  // run their own nightly cycle, each cycle triggers this same instance-wide
  // sweep independently — the stat is recomputed N times a night rather than
  // once. No cross-process guard was added (kept the smallest surface); the
  // recomputation is idempotent (same inputs → same aggregate, just wasted
  // work), not incorrect.
  let dedup: RunnerLogRow["dedup"];

  if (!opts.dryRun && !distillAborted) {
    try {
      const dedupRaw = await (opts.adminApiCall ?? opts.apiCall)("POST", "/MemoryDedupStats", {});
      const obj = (dedupRaw && typeof dedupRaw === "object") ? (dedupRaw as Record<string, unknown>) : {};
      if (obj.error) {
        errors.push(`dedup: ${describeApiError(obj.error)}`);
      } else if (
        typeof obj.clusterCount === "number" &&
        typeof obj.largestClusterSize === "number" &&
        typeof obj.totalMemoriesInClusters === "number" &&
        typeof obj.computedAt === "string" &&
        obj.embeddingSpace === undefined
      ) {
        dedup = {
          clusterCount: obj.clusterCount,
          largestClusterSize: obj.largestClusterSize,
          totalMemoriesInClusters: obj.totalMemoriesInClusters,
          computedAt: obj.computedAt,
        };
      } else if (
        // Accept the guard's refusal only with null counts and a refusal state: any
        // non-empty state other than "uniform" (a refusal claiming "uniform" is
        // contradictory and stays an unexpected shape). Not an enumeration of
        // today's states, so a new guard state is recorded rather than an error.
        obj.clusterCount === null &&
        obj.largestClusterSize === null &&
        obj.totalMemoriesInClusters === null &&
        typeof obj.computedAt === "string" &&
        obj.embeddingSpace !== null && typeof obj.embeddingSpace === "object" &&
        !Array.isArray(obj.embeddingSpace) &&
        typeof (obj.embeddingSpace as { state?: unknown }).state === "string" &&
        (obj.embeddingSpace as { state: string }).state.length > 0 &&
        (obj.embeddingSpace as { state: string }).state !== "uniform" &&
        ((obj.embeddingSpace as { reason?: unknown }).reason === null ||
          typeof (obj.embeddingSpace as { reason?: unknown }).reason === "string")
      ) {
        const space = obj.embeddingSpace as { state: string; reason: string | null };
        dedup = {
          clusterCount: null,
          largestClusterSize: null,
          totalMemoriesInClusters: null,
          computedAt: obj.computedAt,
          embeddingSpace: { state: space.state, reason: space.reason },
        };
      } else {
        errors.push("dedup: unexpected /MemoryDedupStats response shape");
      }
    } catch (err: any) {
      if (err instanceof ApiRequestOutcomeUnknown) {
        // The stat write may have persisted; its outcome is unknown.
        outcomeUnknown.push(`dedup: ${describeApiError(err)}`);
      } else {
        errors.push(`dedup: ${describeApiError(err)}`);
      }
    }
  }

  // Step 7: log
  if (distillAborted) {
    distill = {
      gathered: distill?.gathered ?? 0,
      unreflected: distill?.unreflected ?? 0,
      maxMemories: distill?.maxMemories ?? resolveMaxMemoriesPerRun(opts.maxMemoriesPerRun),
      aborted: true,
    };
  }
  const row: RunnerLogRow = {
    ...baseRow,
    slice: sliceLabel,
    status: outcomeUnknown.length > 0 ? "unresolved" : errors.length > 0 ? "failed" : opts.dryRun ? "dry-run" : "completed",
    dryRun: opts.dryRun || undefined,
    snapshotPath,
    memoryCount,
    soulCount,
    pendingCandidates,
    archived,
    expired,
    candidates,
    autoPromoted,
    continuitySessions,
    distill,
    dedup,
    durationMs: Date.now() - startedMs,
    errors,
    outcomeUnknown: outcomeUnknown.length > 0 ? outcomeUnknown : undefined,
    skips,
    distilledAt: distillRan && !distillAborted && errors.length === 0 && outcomeUnknown.length === 0 && skips.length === 0 ? baseRow.runAt : undefined,
    // `consolidated` remains undefined — this runner has no consolidation
    // step; it's reserved for a future slice that adds one.
  };
  appendLogRow(logPath, row);
  return { status: row.status, logRow: row, snapshotPath };
}
