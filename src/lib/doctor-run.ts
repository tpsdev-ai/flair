/**
 * doctor-run.ts — the enumerable install-health runner (flair#1439).
 *
 * `flair doctor` and `flair upgrade` used to keep two definitions of
 * "healthy". Upgrade's success line (`renderVerifiedSummary`) could only
 * qualify a ✅ by the facts in its signature — version plus launchd — so
 * every other doctor check was invisible and rendered green. The previous
 * fix special-cased one known-unhealthy form (launchd detach). That is a
 * blacklist: the next unmeasured fact (a Codex SessionStart hook 0.49.0
 * never wrote) printed the same unqualified success marker.
 *
 * This module is the single entry point that runs the named install-health
 * checks. Adding a check to `DOCTOR_CHECK_IDS` automatically widens what
 * upgrade claims. Success is asserted POSITIVELY: every catalog id must
 * have been executed and none may have failed. An `unrun` member is never
 * treated as a pass — if a reachable state cannot produce "unrun ⇒ no ✅",
 * the enumeration is decorative and we have rebuilt the same guard.
 *
 * Skip (N/A) is not unrun. Linux has no launchd; a machine without Codex
 * does not owe a Codex hook. Those checks execute and return `skip`.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  checkClaudeMdBootstrap,
  checkSessionStartHook,
  effectiveFlairUrl,
  hookCommandIsSilenced,
  isFlairHookCommand,
  partitionKeyIds,
  planAgentIterations,
  readClientMcpBlock,
} from "../doctor-client.js";
import {
  hookInstallHint,
  hookSettingsPath,
  installHook,
  SUPPORTED_HARNESSES,
  type Harness,
  type HookMutationResult,
} from "../hook-install.js";
import { findUnsafeWiredPins, mcpClientPinFindings, sessionStartHookPinFindings, staleHookRemedy } from "./owned-pins.js";
import { flairCliVersion, isResolvedVersion } from "./mcp-spec.js";
import { unsafeAdapterPinDetail } from "./stale-client-pin.js";
import { describeListenerSocket, formatHttpListenerHolder, type HttpListenerOwnerVerdict, type HttpListenerStep } from "./http-listener-owner.js";
import {
  isDetached,
  plistCarriesInlineAdminPassword,
  renderDetachedWarning,
  type LaunchdManagement,
} from "./launchd-management.js";

/** Status of one catalog member. `unrun` is a first-class state, not a skip.
 *  `warn` is a non-blocking finding (reported, never counted as an issue). */
export type DoctorCheckStatus = "pass" | "fail" | "skip" | "unrun" | "warn";

export interface DoctorCheckResult {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  detail?: string;
  remedy?: string;
  /** When the SessionStart-hook check fails, which harnesses are missing. */
  missingHarnesses?: Harness[];
  /** Launchd observation, when this is the launchd-management check. */
  launchd?: LaunchdManagement;
}

export interface DoctorRunContext {
  homeDir: string;
  cwd: string;
  /**
   * Detected client ids (claude-code, codex, …). Callers pass the same
   * detection doctor uses (`detectClients().filter(c => c.detected)`).
   * Tests inject a list so they do not depend on PATH.
   */
  detectedClientIds: readonly string[];
  /** Observed launchd state. Omit to skip the check as N/A. */
  launchd?: LaunchdManagement;
  workerThreads?: WorkerThreadsObservation;
  keysDir?: string;
  keyAgentIds?: string[];
  agentFlag?: string;
  /** The HTTP-port step of the listener proof, when doctor could run it. */
  httpListenerOwner?: HttpListenerOwnerVerdict | HttpListenerStep | null;
}

export type DoctorCheckFn = (ctx: DoctorRunContext) => DoctorCheckResult;

export interface DoctorCheckDef {
  id: string;
  label: string;
  run: DoctorCheckFn;
}

/**
 * The catalog. This is the contract upgrade asserts against.
 *
 * A new doctor install-health check is added HERE (id + runner). An id
 * without a runner is emitted as `unrun` and blocks the success marker —
 * that is the point, not a fallback.
 *
 * Flint's six named client-integration checks plus launchd (the previous
 * special-case, now a catalog member rather than a side channel).
 */
export const DOCTOR_CHECK_IDS = [
  "mcp-block",
  "flair-url",
  "claude-md",
  "session-start-hook",
  "verified-read",
  "keys-prune",
  "launchd-management",
  "worker-threads",
  "http-listener-owner",
] as const;

export type DoctorCheckId = (typeof DOCTOR_CHECK_IDS)[number];

const MCP_CLIENT_IDS = ["claude-code", "codex", "gemini", "cursor", "antigravity"] as const;

function result(
  id: string,
  label: string,
  status: DoctorCheckStatus,
  extra: Partial<DoctorCheckResult> = {},
): DoctorCheckResult {
  return { id, label, status, ...extra };
}

/**
 * flair#1834 round 3 (CodeRabbit): the icon for a `doctor --fix` MCP re-pin line.
 * An ATTEMPTED-but-SKIPPED fix (e.g. a behind Codex pin until A2 lands, or any
 * other skip) is not a success — render it with the warn icon, never ok. A hold
 * and a failed write are also warn. Only an actual update, or an already-current
 * noop, is ok.
 */
export function mcpRepinIcon(action: "update" | "noop" | "skip" | "hold", ok: boolean): "ok" | "warn" {
  if (!ok) return "warn";
  return action === "update" || action === "noop" ? "ok" : "warn";
}

function runMcpBlock(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "mcp-block";
  const label = "MCP server block";
  const mcp = ctx.detectedClientIds.filter((c): c is (typeof MCP_CLIENT_IDS)[number] =>
    (MCP_CLIENT_IDS as readonly string[]).includes(c),
  );
  if (mcp.length === 0) {
    return result(id, label, "skip", { detail: "no MCP client detected" });
  }
  // flair#989: DETECTION is not OPT-IN. A client whose binary or config merely
  // exists on the box — e.g. Codex is installed but the user ran `flair init
  // --client claude-code` — is not an install FAILURE for lacking a Flair
  // block; it was never opted into. The MCP block IS the opt-in signal, so the
  // install-health subject is the WIRED clients only. An un-wired but detected
  // client is surfaced as info by `flair doctor`, never counted as a failure
  // here (which used to inflate the ✗ count with clients the user never chose).
  const wired = mcp.filter((clientId) => readClientMcpBlock(clientId, ctx.homeDir).present);
  // flair#1834 A1 round 2: the PIN finding (and the opted-in check) keys on
  // STRUCTURAL presence — an entry without an identity is still an entry the
  // refresh repairs, so the catalog must flag it too. `present` stays for the
  // identity-keyed checks (unsafeWired below).
  const visitable = mcp.filter((clientId) => readClientMcpBlock(clientId, ctx.homeDir).entryExists);
  if (visitable.length === 0) {
    // Detected clients exist, but Flair is wired to none of them. Not a
    // per-client failure (nothing was opted in) — a skip that names the
    // detected clients, so a zero-wiring run neither invents a failure the
    // user didn't cause nor masquerades as a verified-healthy wiring.
    return result(id, label, "skip", {
      detail: `no Flair MCP server wired into any detected client (${mcp.join(", ")}) — wire one with: flair init --client <id>`,
    });
  }
  // flair#1485 / Bugbot: a failed MCP pin refresh used to print nothing and
  // leave the old @tpsdev-ai/flair-mcp pin in place. Presence is not
  // currency — the same catalogue upgrade refreshes must fail here too.
  // flair#1383: read the pins that are actually installed — flair-mcp
  // and flair-client — in wired host configs and cwd package.json.
  // Independent of "pin !== CLI version": a current MCP pin next to
  // flair-client@0.17.0 still silently drops writes.
  const unsafeWired = findUnsafeWiredPins(ctx.homeDir, ctx.cwd).filter((p) =>
    p.source === "package.json"
    || (p.source === "mcp-client" && visitable.includes(p.id as (typeof MCP_CLIENT_IDS)[number])),
  );
  if (unsafeWired.length > 0) {
    const first = unsafeWired[0]!;
    return result(id, label, "fail", {
      detail: unsafeAdapterPinDetail(first.surface, first.id, first.version, first.package),
      remedy: "flair upgrade",
    });
  }
  const expected = flairCliVersion();
  if (isResolvedVersion(expected)) {
    const findings = mcpClientPinFindings(ctx.homeDir, expected)
      .filter((f) => visitable.includes(f.reading.target.id as (typeof MCP_CLIENT_IDS)[number]));
    if (findings.length > 0) {
      // flair#1789: the same three-valued treatment the SessionStart hook gets.
      //   behind  -> stale, blocking: today's error + `flair doctor --fix`,
      //              which now re-pins a behind MCP block (flair#1779). It used
      //              to say `flair upgrade`, which in this state says
      //              up-to-date and acts on nothing.
      //   ahead   -> a held PASS: the refresh HOLDS an ahead pin (re-pinning
      //              would LOWER it), so a failure here would be a dead-end
      //              remedy that cannot act.
      //   unknown -> a pin we cannot compare: its own non-blocking warn, naming
      //              the raw value; the refresh holds it too, so it is not a
      //              failure and is never worded as an old adapter.
      const behind = findings.filter((f) => f.direction === "behind");
      const unknownFindings = findings.filter((f) => f.direction === "unknown");
      const aheadFindings = findings.filter((f) => f.direction === "ahead");
      if (behind.length > 0) {
        const readings = behind.map((f) => f.reading);
        const first = readings[0]!;
        const detail = behind.length === 1
          ? `MCP server (${first.target.id}): pinned to flair-mcp@${first.pin} (installed CLI is ${expected})`
          : `MCP server: stale pins ${readings.map((r) => `${r.target.id}@${r.pin}`).join(", ")} (installed CLI is ${expected})`;
        return result(id, label, "fail", {
          detail,
          remedy: "flair doctor --fix",
        });
      }
      if (unknownFindings.length > 0) {
        const detail = unknownFindings.length === 1
          ? `MCP server (${unknownFindings[0]!.reading.target.id}): pin is not a version I can compare: ${unknownFindings[0]!.reading.pin} — not re-pinned; edit the client config or run flair init if this is unintended`
          : `MCP server: pins I cannot compare: ${unknownFindings.map((f) => `${f.reading.target.id}@${f.reading.pin}`).join(", ")} — not re-pinned; edit the client config or run flair init if this is unintended`;
        return result(id, label, "warn", { detail });
      }
      const aheadDetail = aheadFindings.length === 1
        ? `MCP server (${aheadFindings[0]!.reading.target.id}): pinned to flair-mcp@${aheadFindings[0]!.reading.pin}, ahead of the installed CLI ${expected} — held`
        : `MCP server: pins ahead of the installed CLI ${expected} — held (${aheadFindings.map((f) => `${f.reading.target.id}@${f.reading.pin}`).join(", ")})`;
      return result(id, label, "pass", { detail: aheadDetail });
    }
  }
  // flair#1834 round 3 (CodeRabbit MAJOR): a VISITABLE entry with no
  // FLAIR_AGENT_ID is an INCOMPLETE configuration — flair-mcp refuses to start
  // without one, and the client-integration path treats the entry as not wired.
  // The catalog must not report it "configured". Keep the structural entry for
  // pin findings (the checks above); say the identity is missing, with a remedy.
  const identityless = visitable.filter((clientId) => !readClientMcpBlock(clientId, ctx.homeDir).present);
  if (identityless.length > 0) {
    return result(id, label, "warn", {
      detail:
        `MCP server (${identityless.join(", ")}): a Flair entry is present but carries no FLAIR_AGENT_ID — ` +
        `set FLAIR_AGENT_ID in the entry, or run flair init / flair doctor --fix to wire it`,
      remedy: "flair doctor --fix",
    });
  }
  return result(id, label, "pass", { detail: `configured for ${visitable.join(", ")}` });
}

function runFlairUrl(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "flair-url";
  const label = "FLAIR_URL";
  const mcp = ctx.detectedClientIds.filter((c): c is (typeof MCP_CLIENT_IDS)[number] =>
    (MCP_CLIENT_IDS as readonly string[]).includes(c),
  );
  if (mcp.length === 0) {
    return result(id, label, "skip", { detail: "no MCP client detected" });
  }
  // Presence of a working URL (explicit or client-defaulted) is the check.
  // Unreachable is a doctor warn, not an install-health failure — the
  // instance probe already covered liveness on the upgrade path.
  const present = mcp.filter((clientId) => readClientMcpBlock(clientId, ctx.homeDir).present);
  if (present.length === 0) {
    return result(id, label, "skip", { detail: "no MCP block present to take a URL from" });
  }
  const urls = present.map((clientId) => {
    const block = readClientMcpBlock(clientId, ctx.homeDir);
    const eff = effectiveFlairUrl(block);
    return `${clientId}=${eff.url}${eff.defaulted ? " (client default)" : ""}`;
  });
  return result(id, label, "pass", { detail: urls.join(", ") });
}

function runClaudeMd(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "claude-md";
  const label = "CLAUDE.md bootstrap";
  // flair#989: only relevant once Claude Code is actually WIRED. A Claude Code
  // binary merely present on the box (never `flair init`-ed) does not owe a
  // CLAUDE.md bootstrap line — same opt-in rule as runMcpBlock/runSessionStartHook.
  if (!ctx.detectedClientIds.includes("claude-code") || !readClientMcpBlock("claude-code", ctx.homeDir).present) {
    return result(id, label, "skip", { detail: "Claude Code not wired" });
  }
  const check = checkClaudeMdBootstrap(ctx.cwd, ctx.homeDir);
  if (!check.present) {
    return result(id, label, "fail", {
      detail: "bootstrap instruction not found",
      remedy: "flair doctor --fix",
    });
  }
  return result(id, label, "pass", { detail: check.path ?? undefined });
}

function runSessionStartHook(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "session-start-hook";
  const label = "SessionStart hook";
  // flair#989: only a harness the user actually WIRED (its MCP block is
  // present) owes a SessionStart hook. A merely-detected harness — Codex on
  // PATH that was never `flair init`-ed — is not an install failure for
  // lacking a hook it was never asked to have. This mirrors runMcpBlock's
  // opt-in rule so a detected-but-unwired client can't fail either check.
  const harnesses = SUPPORTED_HARNESSES.filter(
    (h) => ctx.detectedClientIds.includes(h) && readClientMcpBlock(h, ctx.homeDir).present,
  );
  if (harnesses.length === 0) {
    return result(id, label, "skip", { detail: "no wired hook-capable client detected" });
  }
  const missing: Harness[] = [];
  const loud: Harness[] = [];
  for (const harness of harnesses) {
    const path = hookSettingsPath(ctx.homeDir, harness);
    const hook = checkSessionStartHook(ctx.homeDir, path);
    if (!hook.present) {
      missing.push(harness);
      continue;
    }
    if (hook.command && isFlairHookCommand(hook.command) && !hookCommandIsSilenced(hook.command)) {
      loud.push(harness);
    }
  }
  if (missing.length > 0) {
    const harness = missing[0]!;
    const path = hookSettingsPath(ctx.homeDir, harness);
    const detail = missing.length === 1
      ? `SessionStart hook (${harness}): not found in ${path}`
      : `SessionStart hook: not found for ${missing.join(", ")} (${missing.map((h) => hookSettingsPath(ctx.homeDir, h)).join("; ")})`;
    return result(id, label, "fail", {
      detail,
      remedy: missing.map((h) => hookInstallHint(h)).join(" ; "),
      missingHarnesses: missing,
    });
  }
  if (loud.length > 0) {
    const harness = loud[0]!;
    return result(id, label, "fail", {
      detail: `SessionStart hook (${harness}): a failure would print an error on every session`,
      remedy: hookInstallHint(harness),
    });
  }
  // flair#1485: "it runs" is not "it is current". A hook whose pin is not
  // the installed CLI version still launches the old adapter on every
  // session. Compare against flairCliVersion() — not the MCP client pin —
  // so two equally-stale pins cannot hide each other. Same owned-pin
  // catalogue `flair upgrade` refreshes.
  const unsafeHook = findUnsafeWiredPins(ctx.homeDir).filter((p) =>
    p.source === "session-start-hook" && harnesses.includes(p.id as Harness),
  );
  if (unsafeHook.length > 0) {
    const first = unsafeHook[0]!;
    return result(id, label, "fail", {
      detail: unsafeAdapterPinDetail(first.surface, first.id, first.version, first.package),
      remedy: "flair upgrade",
    });
  }
  const expected = flairCliVersion();
  const findings = sessionStartHookPinFindings(ctx.homeDir, expected)
    .filter((f) => harnesses.includes(f.reading.target.id as Harness));
  const heldFindings = findings.filter((f) => f.reading.held);
  if (isResolvedVersion(expected) && findings.length > 0) {
    const behind = findings.filter((f) => f.direction === "behind");
    if (behind.length > 0) {
      const readings = behind.map((f) => f.reading);
      const first = readings[0]!;
      const detail = behind.length === 1
        ? `SessionStart hook (${first.target.id}): pinned to flair-mcp@${first.pin} (installed CLI is ${expected})`
        : `SessionStart hook: stale pins ${readings.map((r) => `${r.target.id}@${r.pin}`).join(", ")} (installed CLI is ${expected})`;
      return result(id, label, "fail", {
        detail,
        remedy: staleHookRemedy(readings),
      });
    }
  }
  if (heldFindings.length > 0) {
    return result(id, label, "warn", {
      detail: heldFindings.map((f) => `SessionStart hook (${f.reading.target.id}): ${f.reading.held}`).join("; "),
    });
  }
  if (isResolvedVersion(expected) && findings.length > 0) {
    const unknownFindings = findings.filter((f) => f.direction === "unknown" && !f.reading.held);
    const aheadFindings = findings.filter((f) => f.direction === "ahead");
    if (unknownFindings.length > 0) {
      const detail = unknownFindings.length === 1
        ? `SessionStart hook (${unknownFindings[0]!.reading.target.id}): pin is not a version I can compare: ${unknownFindings[0]!.reading.pin} — not re-pinned; re-run flair init or edit the hook if this is unintended`
        : `SessionStart hook: pins I cannot compare: ${unknownFindings.map((f) => `${f.reading.target.id}@${f.reading.pin}`).join(", ")} — not re-pinned; re-run flair init or edit the hook if this is unintended`;
      return result(id, label, "warn", { detail });
    }
    const aheadDetail = aheadFindings.length === 1
      ? `SessionStart hook (${aheadFindings[0]!.reading.target.id}): pinned to flair-mcp@${aheadFindings[0]!.reading.pin}, ahead of the installed CLI ${expected} — held`
      : `SessionStart hook: pins ahead of the installed CLI ${expected} — held (${aheadFindings.map((f) => `${f.reading.target.id}@${f.reading.pin}`).join(", ")})`;
    return result(id, label, "pass", { detail: aheadDetail });
  }
  return result(id, label, "pass", {
    detail: `wired for ${harnesses.join(", ")}`,
  });
}

function runVerifiedRead(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "verified-read";
  const label = "per-agent verified-read";
  if (ctx.keyAgentIds === undefined) {
    return result(id, label, "skip", { detail: "no keys enumeration in context" });
  }
  const plan = planAgentIterations(ctx.keyAgentIds, ctx.agentFlag);
  if (plan.length === 0) {
    return result(id, label, "skip", { detail: "no agents to iterate" });
  }
  return result(id, label, "pass", { detail: `iterate ${plan.join(", ")}` });
}

function runKeysPrune(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "keys-prune";
  const label = "keys prune classification";
  if (!ctx.keysDir) {
    return result(id, label, "skip", { detail: "no keys dir in context" });
  }
  if (!existsSync(ctx.keysDir)) {
    return result(id, label, "skip", { detail: "keys dir absent" });
  }
  const ids = readdirSync(ctx.keysDir)
    .filter((f) => f.endsWith(".key"))
    .map((f) => f.replace(/\.key$/, ""));
  const { agentKeyIds, nodeKeyIds } = partitionKeyIds(ids, ctx.keysDir);
  return result(id, label, "pass", {
    detail: `classified ${agentKeyIds.length} agent / ${nodeKeyIds.length} node key(s)`,
  });
}

export type WorkerThreadsObservation =
  | { kind: "serving" }
  | { kind: "refused"; state: "refused" | "unsafe-opt-in"; workerCount: number | null }
  | { kind: "unknown" };

export function readWorkerThreadsObservation(raw: unknown): WorkerThreadsObservation {
  if (raw === undefined) return { kind: "serving" };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { kind: "unknown" };
  const rec = raw as { state?: unknown; workerCount?: unknown };
  if (rec.state !== "refused" && rec.state !== "unsafe-opt-in") return { kind: "unknown" };
  const workerCount = rec.workerCount;
  return {
    kind: "refused",
    state: rec.state,
    workerCount: typeof workerCount === "number" && Number.isFinite(workerCount) ? workerCount : null,
  };
}

export interface FlairHealthProbe {
  reaching: boolean;
  status: number;
  body: unknown;
  observation: WorkerThreadsObservation | null;
  /** The body doctor may read Flair's fields from (see readFlairHealthBody), or null. */
  healthBody: Record<string, unknown> | null;
  /** A readiness 503 (searchReady false) whose body has Flair's /Health
   *  fields: the server answers but does not serve search. Never healthy;
   *  `reaching` stays false unless the 503 is also a multi-worker refusal. */
  notReady: boolean;
  /** The 503's bounded searchReadyReason, when it has a printable one. */
  notReadyReason: string | null;
}

export function interpretFlairHealth(status: number, body: unknown): { reaching: boolean; observation: WorkerThreadsObservation | null } {
  const observation = readWorkerThreadsObservation((body as { multiWorker?: unknown })?.multiWorker);
  if (status >= 200 && status < 300) return { reaching: true, observation };
  if (status === 503 && observation.kind === "refused") return { reaching: true, observation };
  return { reaching: false, observation: null };
}

/**
 * flair#2530 — the /Health body doctor may read fields from (version, embedding,
 * embeddingSpace). A 2xx object body is read as before. A 503 is read only when
 * its body has the fields Health.get builds (ok:false, a version string, a
 * boolean searchReady, a capabilities array), so a 503 without them (a typical
 * proxy or other-service error) is not read. The check is on shape only; it
 * cannot prove the response came from Flair. Reading a 503 never makes the
 * instance healthy: `notReady` marks a readiness refusal.
 */
export function readFlairHealthBody(
  status: number,
  body: unknown,
): { body: Record<string, unknown>; notReady: boolean; notReadyReason: string | null } | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const rec = body as Record<string, unknown>;
  if (status >= 200 && status < 300) return { body: rec, notReady: false, notReadyReason: null };
  if (status !== 503) return null;
  if (
    rec.ok !== false ||
    typeof rec.version !== "string" ||
    typeof rec.searchReady !== "boolean" ||
    !Array.isArray(rec.capabilities)
  ) {
    return null;
  }
  const reason = rec.searchReadyReason;
  // /Health is unauthenticated: print the reason only when it is short and has
  // no control characters.
  const printable =
    typeof reason === "string" && reason.trim().length > 0 && reason.length <= 200 && !/[\u0000-\u001f\u007f]/.test(reason)
      ? reason.trim()
      : null;
  return { body: rec, notReady: rec.searchReady === false, notReadyReason: rec.searchReady === false ? printable : null };
}

export async function probeFlairHealth(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 3000,
): Promise<FlairHealthProbe> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const verdict = interpretFlairHealth(res.status, body);
    const read = readFlairHealthBody(res.status, body);
    return {
      ...verdict,
      status: res.status,
      body,
      healthBody: read?.body ?? null,
      notReady: read?.notReady ?? false,
      notReadyReason: read?.notReadyReason ?? null,
    };
  } catch {
    return { reaching: false, status: 0, body: null, observation: null, healthBody: null, notReady: false, notReadyReason: null };
  }
}

function runWorkerThreads(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "worker-threads";
  const label = "worker threads";
  const observed = ctx.workerThreads;
  if (!observed) {
    return result(id, label, "skip", { detail: "no /Health response observed at the configured URL" });
  }
  if (observed.kind === "unknown") {
    return result(id, label, "fail", {
      detail: "the /Health response carried a worker-thread state this doctor does not recognize",
      remedy: "Inspect /Health and re-run doctor",
    });
  }
  if (observed.kind === "serving") {
    return result(id, label, "pass", { detail: "the configured /Health response has no multi-worker refusal field" });
  }
  const count =
    observed.workerCount === null ? "an unreadable worker count" : `${observed.workerCount} Harper worker threads`;
  const detail =
    observed.state === "refused"
      ? `the configured /Health response reports refusal with ${count}; multi-worker is unsupported until the readiness work lands`
      : `the configured /Health response reports ${count} and an explicit unsafe opt-in`;
  return result(id, label, "fail", {
    detail,
    remedy: "Set THREADS_COUNT=1 and restart flair",
  });
}

function runLaunchdManagement(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "launchd-management";
  const label = "launchd management";
  if (!ctx.launchd) {
    return result(id, label, "skip", { detail: "launchd not observed" });
  }
  const m = ctx.launchd;
  if (isDetached(m)) {
    return result(id, label, "fail", {
      detail: m.detail,
      remedy: m.remedy?.join(" && "),
      launchd: m,
    });
  }
  if (m.state === "not-applicable" || m.state === "no-service") {
    return result(id, label, "skip", { detail: m.detail, launchd: m });
  }
  // flair#2040: launchd runs the job but the serving process is unidentified —
  // not an alarm (nothing shows it is detached), and never a pass.
  if (m.state === "unverified") {
    return result(id, label, "warn", { detail: m.detail, remedy: m.remedy?.join(" && "), launchd: m });
  }
  // flair#1693: a registered plist that carries the admin password INLINE is a
  // downgrade from the flair#1573 pass-file shape — the secret lives in a
  // world-readable config file. The running job may be unaffected (launchd
  // keeps the loaded definition), so `state === "managed"` is exactly the
  // masked condition here: report the plist shape as a failure, not a pass.
  if (m.label) {
    const plistPath = join(ctx.homeDir, "Library", "LaunchAgents", `${m.label}.plist`);
    try {
      const raw = readFileSync(plistPath, "utf-8");
      if (plistCarriesInlineAdminPassword(raw)) {
        return result(id, label, "fail", {
          detail:
            `the launchd plist ${plistPath} embeds HDB_ADMIN_PASSWORD inline instead of using the ` +
            "pass-file launcher, so the admin password is stored in a config file",
          remedy: "flair doctor --fix",
          launchd: m,
        });
      }
    } catch {
      // Plist unreadable — the management verdict above already covers a
      // plist that should exist; this check adds no failure of its own.
    }
  }
  return result(id, label, "pass", { detail: m.detail, launchd: m });
}

function runHttpListenerOwner(ctx: DoctorRunContext): DoctorCheckResult {
  const id = "http-listener-owner";
  const label = "HTTP listener owner";
  const observed = ctx.httpListenerOwner;
  if (!observed) {
    return result(id, label, "skip", { detail: "the HTTP-port listener was not checked in this run" });
  }
  switch (observed.kind) {
    case "own":
      if (observed.proven === false) {
        const foreign = (observed.foreign ?? []).map(describeListenerSocket);
        return result(id, label, "warn", {
          detail: `a Harper-shaped listener (pid ${observed.pid}) holds the HTTP port`
            + (foreign.length > 0 ? `, and so does ${foreign.join(", ")}` : "")
            + ", but no admin credential proves it belongs to this instance",
          remedy: "Run flair doctor with an admin credential (FLAIR_ADMIN_PASS or ~/.flair/admin-pass).",
        });
      }
      if ((observed.foreign ?? []).length > 0) {
        return result(id, label, "warn", {
          detail: `this instance's Harper (pid ${observed.pid}) holds the HTTP port, and so does ${(observed.foreign ?? []).map(describeListenerSocket).join(", ")}`,
          remedy: "Stop the other listener if it is not expected.",
        });
      }
      return result(id, label, "pass", { detail: `HTTP port is held by this instance's Harper (pid ${observed.pid}).` });
    case "foreign": {
      const commands = observed.holderCommands ?? {};
      return result(id, label, "fail", {
        detail: formatHttpListenerHolder(observed.port, observed.holderPids, observed.ownPid, (pid) => commands[pid] ?? null),
        remedy: "Stop that process or choose another port, then restart Flair.",
      });
    }
    case "no-listener":
      return result(id, label, "fail", {
        detail: `nothing is listening on HTTP port ${observed.port}`,
        remedy: "Check the instance's hdb.log, then restart it.",
      });
    case "unavailable":
      return result(id, label, "warn", {
        detail: `could not verify which process holds the HTTP port: ${observed.reason}`,
        remedy: observed.remedy,
      });
  }
}

/** Default implementations. An id in DOCTOR_CHECK_IDS missing from this
 *  list is emitted as `unrun` — that is a reachable incomplete state. */
export const DOCTOR_CHECKS: readonly DoctorCheckDef[] = [
  { id: "mcp-block", label: "MCP server block", run: runMcpBlock },
  { id: "flair-url", label: "FLAIR_URL", run: runFlairUrl },
  { id: "claude-md", label: "CLAUDE.md bootstrap", run: runClaudeMd },
  { id: "session-start-hook", label: "SessionStart hook", run: runSessionStartHook },
  { id: "verified-read", label: "per-agent verified-read", run: runVerifiedRead },
  { id: "keys-prune", label: "keys prune classification", run: runKeysPrune },
  { id: "launchd-management", label: "launchd management", run: runLaunchdManagement },
  { id: "worker-threads", label: "worker threads", run: runWorkerThreads },
  { id: "http-listener-owner", label: "HTTP listener owner", run: runHttpListenerOwner },
];

export interface DoctorRun {
  results: DoctorCheckResult[];
  /** True only when the catalog is non-empty, every member ran, and none failed. */
  healthy: boolean;
  /** True when any member is still `unrun`. */
  incomplete: boolean;
}

export interface RunDoctorChecksOptions {
  /** Override the catalog id list (tests). Defaults to DOCTOR_CHECK_IDS. */
  catalogIds?: readonly string[];
  /** Override implementations. Defaults to DOCTOR_CHECKS. */
  checks?: readonly DoctorCheckDef[];
  /**
   * Per-id replacement runners. A stub that returns `unrun` is the
   * shape-test seam: upgrade's success marker must not appear.
   */
  stubs?: Record<string, DoctorCheckFn>;
}

/**
 * Run every catalog id. Missing implementations and thrown runners become
 * `unrun`, never `pass`.
 */
export function runDoctorChecks(ctx: DoctorRunContext, opts: RunDoctorChecksOptions = {}): DoctorRun {
  const catalogIds = opts.catalogIds ?? DOCTOR_CHECK_IDS;
  const defs = new Map((opts.checks ?? DOCTOR_CHECKS).map((c) => [c.id, c]));
  const results: DoctorCheckResult[] = [];
  for (const id of catalogIds) {
    const stub = opts.stubs?.[id];
    const def = defs.get(id);
    if (stub) {
      try {
        results.push(normalizeResult(id, def?.label ?? id, stub(ctx)));
      } catch {
        results.push(unrunResult(id, def?.label ?? id, "check threw before returning"));
      }
      continue;
    }
    if (!def) {
      results.push(unrunResult(id, id, "check was not executed — no runner registered"));
      continue;
    }
    try {
      results.push(normalizeResult(id, def.label, def.run(ctx)));
    } catch {
      results.push(unrunResult(id, def.label, "check threw before returning"));
    }
  }
  return summarizeDoctorRunResults(results, catalogIds);
}

function normalizeResult(id: string, label: string, r: DoctorCheckResult): DoctorCheckResult {
  return { ...r, id, label: r.label || label };
}

function unrunResult(id: string, label: string, detail: string): DoctorCheckResult {
  return { id, label, status: "unrun", detail };
}

/**
 * Positive assertion over an already-collected result list. Any catalog id
 * absent from `results` is filled in as `unrun` so a partial list cannot
 * look complete.
 */
export function summarizeDoctorRunResults(
  results: DoctorCheckResult[],
  catalogIds: readonly string[] = DOCTOR_CHECK_IDS,
): DoctorRun {
  const byId = new Map(results.map((r) => [r.id, r]));
  const complete = catalogIds.map(
    (id) => byId.get(id) ?? unrunResult(id, id, "check was not executed"),
  );
  const incomplete = complete.some((r) => r.status === "unrun");
  const failed = complete.some((r) => r.status === "fail");
  return {
    results: complete,
    healthy: catalogIds.length > 0 && !incomplete && !failed,
    incomplete,
  };
}

/** What `flair upgrade` prints once its post-restart probe has PASSED
 *  and the doctor runner has returned a verdict. */
export interface VerifiedSummary {
  /** True when the run is not doctor-healthy — no unqualified success marker. */
  degraded: boolean;
  /** Exactly what to print. Written to stderr when degraded, stdout otherwise. */
  lines: string[];
}

/**
 * The final status line of a successful `flair upgrade`.
 *
 * Success is asserted from the enumerated doctor run — never from "facts I
 * gathered, minus known-bad cases." The unqualified `✅ verified: healthy`
 * marker is emitted only when `run.healthy` is true. An unrun member, a
 * failed member, or an empty catalog all withhold it.
 */
export function renderVerifiedSummary(
  version: string | null,
  run: DoctorRun,
  opts?: { authenticated?: boolean },
): VerifiedSummary {
  // `authenticated` is a probe fact, not a doctor-check special case. The
  // healthy-unverified upgrade branch could not read /HealthDetail; claiming
  // "authenticated" there contradicts the next line. Default stays true so
  // the ok path is unchanged.
  const authed = opts?.authenticated !== false;
  const facts = `healthy${authed ? ", authenticated" : ""}${version ? `, running ${version}` : ""}`;
  if (run.healthy) {
    return { degraded: false, lines: [`✅ verified: ${facts}`] };
  }

  const lines: string[] = [];
  const launchdFail = run.results.find((r) => r.id === "launchd-management" && r.status === "fail");
  if (launchdFail?.launchd && isDetached(launchdFail.launchd)) {
    lines.push(
      ...renderDetachedWarning(
        launchdFail.launchd,
        `upgrade landed (${facts}) but the instance is NOT running under launchd.`,
      ),
    );
  } else if (run.incomplete) {
    const unrun = run.results.filter((r) => r.status === "unrun");
    lines.push(
      `⚠️  upgrade landed (${facts}) but install checks are incomplete — ${unrun.length} check(s) were not run.`,
    );
  } else {
    const failed = run.results.filter((r) => r.status === "fail");
    lines.push(
      `⚠️  upgrade landed (${facts}) but doctor found ${failed.length} issue${failed.length === 1 ? "" : "s"}.`,
    );
  }

  for (const r of run.results) {
    if (r.status === "unrun") {
      lines.push(`   UNRUN: ${r.label} — not yet checked (cannot treat as passing)`);
    } else if (r.status === "fail" && r.id !== "launchd-management") {
      lines.push(`   ✗ ${r.detail ?? r.label}`);
      if (r.remedy) lines.push(`   Fix: ${r.remedy}`);
    }
  }
  return { degraded: true, lines };
}

export type HookInstallConsent = "install" | "prompt" | "skip-noninteractive" | "skip-declined";

/**
 * Whether upgrade may write a SessionStart hook. Installing something that
 * executes at every session start is consent-bearing — the flag is the
 * documented non-interactive consent; a TTY prompt is the interactive one.
 * Silence (no flag, no TTY) never writes.
 */
export function resolveHookInstallConsent(opts: {
  installHooksFlag: boolean;
  interactive: boolean;
  promptAccepted?: boolean;
}): HookInstallConsent {
  if (opts.installHooksFlag) return "install";
  if (opts.interactive && opts.promptAccepted === undefined) return "prompt";
  if (opts.interactive && opts.promptAccepted) return "install";
  if (opts.interactive) return "skip-declined";
  return "skip-noninteractive";
}

/**
 * Interactive upgrade prompt for missing SessionStart hooks.
 *
 * Names EVERY missing harness (and its path) before asking. A yes after
 * this prompt is consent to write each named hook — not an unnamed extra.
 * Codex-only rationale is attached only when Codex is in the set.
 */
export function missingHookPromptLines(
  missing: readonly Harness[],
  homeDir: string,
): { preamble: string[]; question: string } {
  const named = missing.length > 0 ? [...missing] : (["codex"] as Harness[]);
  const preamble: string[] = [];
  for (const h of named) {
    preamble.push(`SessionStart hook (${h}) is not installed at ${hookSettingsPath(homeDir, h)}.`);
  }
  if (named.includes("codex")) {
    preamble.push("Without the Codex hook, memory never bootstraps (no CLAUDE.md alternative on Codex).");
  }
  if (named.length > 1) {
    preamble.push(`A yes installs the hook for ${named.join(" and ")} — each executes at session start.`);
  }
  const question = named.length === 1
    ? "  Install the flair-session-start hook now? [y/N] "
    : `  Install the flair-session-start hook for ${named.join(" and ")} now? [y/N] `;
  return { preamble, question };
}

/** Plain-language lines when upgrade will not write the hook. */
export function missingHookWithoutConsentLines(harness: Harness, path: string): string[] {
  return [
    `SessionStart hook (${harness}) is not installed at ${path}.`,
    "This hook runs at every session start — a consent-bearing write, so upgrade will not install it unprompted.",
    `Install with: flair upgrade --install-hooks`,
    `           or: ${hookInstallHint(harness)}`,
  ];
}

/** True when the SessionStart-hook check failed because a hook file is missing. */
export function sessionStartHookMissing(run: DoctorRun): boolean {
  const hook = run.results.find((r) => r.id === "session-start-hook");
  return hook?.status === "fail" && (hook.missingHarnesses?.length ?? 0) > 0;
}

/**
 * Inputs for a consented `installHook` after upgrade. Prefers the missing
 * harness's own MCP block, then env, then the provided fallbacks.
 */
export function resolveUpgradeHookInstall(
  homeDir: string,
  harness: Harness,
  fallbacks: { agentId?: string; flairUrl?: string; port?: number },
): { agentId: string; flairUrl: string } | { error: string } {
  const clientId = harness === "codex" ? "codex" : "claude-code";
  const block = readClientMcpBlock(clientId, homeDir);
  const agentId =
    (typeof process.env.FLAIR_AGENT_ID === "string" && process.env.FLAIR_AGENT_ID) ||
    block.agentId ||
    fallbacks.agentId;
  const flairUrl =
    (typeof process.env.FLAIR_URL === "string" && process.env.FLAIR_URL) ||
    block.flairUrl ||
    fallbacks.flairUrl ||
    (fallbacks.port ? `http://127.0.0.1:${fallbacks.port}` : "http://127.0.0.1:9926");
  if (!agentId) {
    return { error: "no agent id known — pass --agent or set FLAIR_AGENT_ID so the hook can be wired" };
  }
  return { agentId, flairUrl };
}

/**
 * How many catalog members block doctor / withhold upgrade's ✅.
 * `fail` and `unrun` both count — an unrun member is never a pass.
 */
export function catalogBlockingCount(run: DoctorRun): number {
  return run.results.filter((r) => r.status === "fail" || r.status === "unrun").length;
}

/**
 * Found/fixed delta for `flair doctor --fix`. `found` is the pre-fix
 * catalog blocking count; `fixed` is how many of those cleared after.
 */
export function catalogIssueDelta(before: DoctorRun, after: DoctorRun): { found: number; fixed: number } {
  const found = catalogBlockingCount(before);
  const remaining = catalogBlockingCount(after);
  return { found, fixed: Math.max(0, found - remaining) };
}

/** Compact catalog lines for doctor's Install health section. */
export function renderCatalogDoctorLines(
  run: DoctorRun,
): { icon: "ok" | "error" | "warn"; line: string }[] {
  return run.results.map((r) => {
    const icon = r.status === "pass" || r.status === "skip" ? "ok" : r.status === "fail" ? "error" : "warn";
    const word = r.status === "skip" ? "n/a" : r.status;
    const detail = r.detail ? ` — ${r.detail}` : "";
    return { icon, line: `${r.label}: ${word}${detail}` };
  });
}

export type HookWriteFn = (opts: {
  homeDir: string;
  harness: Harness;
  agentId: string;
  flairUrl: string;
}) => Pick<HookMutationResult, "ok" | "message">;

export interface ApplyUpgradeHookConsentOpts {
  /** Injectable home — tests pass a temp dir; production passes homedir(). */
  homeDir: string;
  ctx: DoctorRunContext;
  run: DoctorRun;
  installHooksFlag: boolean;
  /** Injectable TTY/non-TTY. Production passes `!!process.stdin.isTTY`. */
  interactive: boolean;
  promptAccepted?: boolean;
  port?: number;
  agentId?: string;
  flairUrl?: string;
  /** Defaults to `installHook` — the real write. Tests cover that path. */
  writeHook?: HookWriteFn;
}

export interface ApplyUpgradeHookConsentResult {
  run: DoctorRun;
  consent: HookInstallConsent;
  missing: Harness[];
  written: Harness[];
  writes: { harness: Harness; ok: boolean; message: string }[];
  messages: string[];
  prompt?: { preamble: string[]; question: string };
}

/**
 * Consent → write composition for missing SessionStart hooks after a
 * catalog run. Silence (no flag, not interactive) never creates a hook
 * file. `--install-hooks` or an accepted prompt writes every named
 * missing harness via `installHook` (or `writeHook`).
 *
 * This is the path `flair upgrade` actually uses. Testing
 * `resolveHookInstallConsent` alone would stay green if the caller
 * always wrote anyway.
 */
export function applyUpgradeHookConsent(opts: ApplyUpgradeHookConsentOpts): ApplyUpgradeHookConsentResult {
  const homeDir = opts.homeDir;
  const empty: ApplyUpgradeHookConsentResult = {
    run: opts.run,
    consent: "skip-declined",
    missing: [],
    written: [],
    writes: [],
    messages: [],
  };
  if (!sessionStartHookMissing(opts.run)) {
    return { ...empty, consent: "install" };
  }
  const missing = opts.run.results.find((r) => r.id === "session-start-hook")?.missingHarnesses ?? [];
  const consent = resolveHookInstallConsent({
    installHooksFlag: opts.installHooksFlag,
    interactive: opts.interactive,
    promptAccepted: opts.promptAccepted,
  });
  const prompt = missingHookPromptLines(missing, homeDir);

  if (consent === "prompt") {
    return { ...empty, consent, missing, prompt };
  }

  if (consent === "install") {
    const write = opts.writeHook ?? installHook;
    const writes: { harness: Harness; ok: boolean; message: string }[] = [];
    const written: Harness[] = [];
    const messages: string[] = [];
    for (const harness of missing) {
      const inputs = resolveUpgradeHookInstall(homeDir, harness, {
        port: opts.port,
        agentId: opts.agentId,
        flairUrl: opts.flairUrl,
      });
      if ("error" in inputs) {
        messages.push(inputs.error);
        writes.push({ harness, ok: false, message: inputs.error });
        continue;
      }
      const installed = write({
        homeDir,
        harness,
        agentId: inputs.agentId,
        flairUrl: inputs.flairUrl,
      });
      writes.push({ harness, ok: installed.ok, message: installed.message });
      messages.push(installed.message);
      if (installed.ok) written.push(harness);
    }
    return {
      run: runDoctorChecks(opts.ctx),
      consent,
      missing,
      written,
      writes,
      messages,
    };
  }

  const messages: string[] = [];
  if (consent === "skip-noninteractive") {
    for (const harness of missing) {
      messages.push(...missingHookWithoutConsentLines(harness, hookSettingsPath(homeDir, harness)));
    }
  }
  return { ...empty, consent, missing, messages };
}
