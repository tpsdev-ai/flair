// ─── Doctor: client integration checks (flair#588) ──────────────────────────────
//
// `flair doctor` diagnosed the SERVER side only (Harper port, keys, config,
// embeddings, data dir). It had zero visibility into whether the CLIENT
// integration — the MCP wiring an agent like Claude Code actually uses — is
// working. A real incident found users with partial setups (MCP block wired
// but no CLAUDE.md line; or no SessionStart hook) that silently no-op, with
// no way to tell "is Flair working for my agent?" short of an incident.
//
// This module is filesystem logic (no network, no crypto) so it's fast and
// fully unit-testable in isolation — mirrors test/unit/client-wiring.test.ts's
// technique of overriding process.env.HOME to a temp dir. The two
// network-dependent checks (reachability + agent registration) live in
// src/cli.ts alongside authFetch/resolveKeyPath, which they reuse. The one
// exception to "filesystem only" is probeSessionStartHookCommand (flair#1007),
// which spawns a bounded subprocess — it takes an injectable runner so every
// caller in the test suite stays hermetic.
//
// Every read here is try/catch-wrapped: a missing or malformed config file is
// "not present", never a thrown error — doctor must never crash or hang on a
// broken client config.

import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withHome } from "./lib/home.js";
import { AGENT_ID_RULE, isValidAgentId } from "./lib/agent-id-rule.js";
import { AGENT_HOME_STAMP_REMEDY, planAgentHomeStamps, type TargetInstanceIdentity } from "./lib/agent-home.js";
import { INSTANCE_ROW_PRUNE_REMEDY } from "./lib/instance-identity-row.js";
import type { SeedOwnerRead } from "./keystore.js";
import {
  ALL_CLIENTS,
  clientConfigPath,
  piSettingsPath,
  resolvePiExtensionPath,
  scanPiSettings,
  type ClientId,
  type PiSettingsScan,
} from "./install/clients.js";
import { parseInstallerHookForm } from "./lib/session-start-hook-form.js";
import { FLAIR_MCP_PACKAGE, flairCliVersion, mcpServerSpec } from "./lib/mcp-spec.js";
import { decidePinWrite, type PinWriteDecision } from "./lib/pin-write-guard.js";
import { withConfigCriticalSection } from "./lib/config-critical-section.js";
import {
  backupBytesTo,
  encodeConfig,
  parseSettingsBytes,
} from "./lib/settings-bytes.js";
import {
  decodeWiringSpec,
  decodeWiringSpecs,
  isComparableWiringPin,
  wiringPinString,
  type WiringSpec,
} from "./lib/wiring-spec.js";
import { isNodeKeyId, partitionKeyIds } from "./lib/key-dir.js";

export { isNodeKeyId, partitionKeyIds };

// The exact substring `flair init` writes into CLAUDE.md (src/cli.ts, the
// `init` action) and that the doctor check + fix both key off of.
export const CLAUDE_MD_BOOTSTRAP_MARKER = "mcp__flair__bootstrap";
const CLAUDE_MD_BOOTSTRAP_LINE = "At the start of every session, run mcp__flair__bootstrap before responding.";

// The exact substring identifying a Flair SessionStart hook command (see
// docs/mcp-clients.md "Auto-recall on session start").
export const SESSION_START_HOOK_MARKER = "flair-session-start";

// ── the canonical SessionStart hook command (flair#1007) ───────────────────
//
// ONE builder, three call sites: `flair doctor --fix` (fixSessionStartHook),
// `flair init`'s copy-paste hint (sessionStartHookHint), and `flair hook
// install` (src/hook-install.ts's buildHookCommand, which delegates here).
// Before #1007 each of those carried its own literal copy of the string, so a
// change to the invocation's failure behaviour had to be made in three places
// and could be tested in none of them.
//
// WHY THE INVOCATION IS WRAPPED
// -----------------------------
// The hook runs `npx -y -p @tpsdev-ai/flair-mcp@<version> flair-session-start`
// (same mcpServerSpec() pin as `flair init`'s user-local MCP client configs —
// flair#1143). It resolves a package binary through whatever Node runtime the
// user's shell happens to expose. Under a Node version manager, globally installed packages are
// per-runtime-version, so a routine and entirely unrelated runtime upgrade
// orphans that binary. The command then stops resolving and the harness
// reports a hook error on EVERY session, indefinitely, in wording that names
// neither Flair nor a remedy. It also outlives Flair itself: uninstalling the
// CLI does not remove the hook, so the error survives the tool it exists to
// serve (flair#1007).
//
// packages/flair-mcp/src/session-start-hook.ts already guarantees
// no-op-on-any-failure — but that guarantee lives INSIDE the binary which, in
// this failure, never runs. The guard is behind the door it is meant to guard.
// The only layer that still exists when the binary does not is the command
// string itself, so that is where the silence has to be enforced.
//
// WHY `sh -c '...'` RATHER THAN A BARE FRAGMENT
// ---------------------------------------------
// Claude Code runs a `type: "command"` hook as `/bin/sh -c "<command>"` — it
// spawns with `shell: true` and never consults $SHELL (verified against the
// 2.1.220 bundle; the settings schema's claim that `"shell": "bash"` uses your
// $SHELL is not what the code does on POSIX). So a bare POSIX fragment would
// in fact be enough for the JSON-command harnesses we support today.
//
// It is still wrapped, because this string is not private to that harness:
// SUPPORTED_HARNESSES (src/hook-install.ts) is a registry meant to grow, and
// docs/mcp-clients.md publishes this exact command for hand-wiring. Measured
// across sh, bash, zsh, dash, ksh, fish and tcsh:
//   - the wrapped form is uniform — stdout passed through byte-for-byte on
//     success; empty stdout, empty stderr and exit 0 on every failure;
//   - a bare `out=$(...) && ... || true` fragment is a SYNTAX ERROR in fish and
//     csh/tcsh — silent on some shells, LOUDER than before on others, which is
//     not a fix;
//   - the unwrapped pre-#1007 command is already broken outright in csh/tcsh
//     ("FLAIR_AGENT_ID=me: Command not found."), which the wrapper fixes.
// The cost is one extra process at session start; the benefit is that the
// silence is a property of the string rather than of who runs it.
//
// WHY STDOUT IS CAPTURED, NOT JUST STDERR DISCARDED
// -------------------------------------------------
// Exit code alone is not the whole surface. In the same bundle, a SessionStart
// hook's stdout is consumed two ways EVEN AT EXIT 0:
//   - stdout that does not start with `{` is injected into the model's context
//     verbatim, as a `<hook> hook success: <stdout>` meta message;
//   - stdout that starts with `{` but fails to parse/validate is reported as a
//     hook error — at exit 0, presented as exit 1.
// So a failing resolver that happens to print on stdout would either become
// silently injected context or produce the exact error class this issue is
// about, no matter what the exit code says. Capturing stdout and emitting it
// only on success closes both; discarding stderr alone would close neither.

/**
 * Values interpolated into the hook command are constrained by a strict
 * allow-list rather than escaped. The command is a single-quoted `sh -c`
 * argument and correct single-quote escaping is NOT uniform across the shells
 * above (fish and csh disagree with POSIX), so "cannot contain a quote" is
 * enforced by shape instead of handled by quoting. This is also strictly
 * safer than the pre-#1007 command, where an agent id containing a space or a
 * `;` was a command injection into the user's settings file.
 */
const HOOK_VALUE_SAFE_RE = /^[A-Za-z0-9._:/-]+$/;

export function isHookCommandValueSafe(value: string): boolean {
  return typeof value === "string" && HOOK_VALUE_SAFE_RE.test(value);
}

export function unsafeAgentIdMessage(agentId: string): string {
  return `agent id '${agentId}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`;
}

export function unsafeFlairUrlMessage(flairUrl: string): string {
  return `Flair URL '${flairUrl}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`;
}

/**
 * Build the exact `command` string to register as a SessionStart hook.
 * Throws (rather than emitting a quoted approximation) when a value cannot be
 * represented safely — see HOOK_VALUE_SAFE_RE.
 */
export type SessionStartHookBuildOptions = {
  /** Codex writes FLAIR_HOOK_HARNESS and keeps stderr visible (flair#1734).
   *  Claude Code keeps the #1007 silent wrapper. Default claude-code. */
  harness?: "claude-code" | "codex";
  /** flair#2067 slice 2 — also enable the action-recall cache refresh on this
   *  SessionStart entry (Claude Code only). */
  actionRecall?: boolean;
};

export function buildSessionStartHookCommand(
  agentId: string,
  flairUrl?: string,
  opts?: SessionStartHookBuildOptions,
): string {
  if (!isHookCommandValueSafe(agentId)) {
    throw new Error(
      `agent id '${agentId}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    );
  }
  if (flairUrl != null && flairUrl !== "" && !isHookCommandValueSafe(flairUrl)) {
    throw new Error(
      `Flair URL '${flairUrl}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    );
  }
  const harness = opts?.harness ?? "claude-code";
  const envParts = harness === "codex" ? [`FLAIR_HOOK_HARNESS=${harness}`] : [];
  if (opts?.actionRecall) envParts.push("FLAIR_ACTION_RECALL=1");
  envParts.push(`FLAIR_AGENT_ID=${agentId}`);
  if (flairUrl) envParts.push(`FLAIR_URL=${flairUrl}`);
  const env = envParts.join(" ");
  // Same pin as user-local MCP client configs (mcpServerSpec / flair#907).
  // Public plugin mcp.json stays unpinned (flair#1308) — that is a scraped
  // listing, not a machine we just wired.
  const invocation = `${env} npx -y -p ${mcpServerSpec()} ${SESSION_START_HOOK_MARKER}`;
  // Codex: keep `|| true` so a missing binary cannot brick session start
  // (#1007) but do not swallow stderr — an auth_error must be visible (#1734).
  if (harness === "codex") {
    return `sh -c 'out=$(${invocation}) && printf %s "$out" || true'`;
  }
  return `sh -c 'out=$(${invocation} 2>/dev/null) && printf %s "$out" || true'`;
}

/** Infer harness from the settings path `flair hook install` / doctor write. */
export function hookHarnessFromSettingsPath(settingsPath: string): "claude-code" | "codex" {
  const normalized = settingsPath.replace(/\\/g, "/");
  return normalized.includes("/.codex/hooks.json") ? "codex" : "claude-code";
}

/**
 * The `npx -y -p` invocation that runs `flair-session-start` — pinned
 * (`@tpsdev-ai/flair-mcp@<ver>`) or the pre-#1143 unpinned form. Used by
 * `flair hook status` so a freshly-pinned hook is not reported as
 * hand-edited, and an older unpinned hook is not reported as broken.
 * Rejects the pre-#1166 form (no `-p`), which runs the MCP shim.
 */
export const SESSION_START_HOOK_INVOCATION_RE =
  /npx -y -p @tpsdev-ai\/flair-mcp(?:@[^\s"']+)? flair-session-start/;

export function isSessionStartHookInvocation(command: string): boolean {
  return typeof command === "string" && SESSION_START_HOOK_INVOCATION_RE.test(command);
}

/** Does this SessionStart command enable the action-recall refresh? */
export function sessionStartEnablesActionRecall(command: string): boolean {
  return typeof command === "string" && command.includes("FLAIR_ACTION_RECALL=1");
}

// ── the action-recall PreToolUse hook (flair#2067 slice 2) ──────────────────
//
// Runs the absolute runtime and artifact paths selected at installation.

/** The exact substring identifying a Flair action-recall hook command. */
export const ACTION_RECALL_HOOK_MARKER = "action-recall-hook.js";

/** The Claude-only PreToolUse matcher written alongside our hook entry. */
export const ACTION_RECALL_PRE_TOOL_USE_MATCHER = "Bash";

/**
 * Build the exact `command` string registered for the PreToolUse action-recall
 * hook. Throws rather than emitting a quoted approximation when a value is
 * unsafe. Artefact paths also allow `@`.
 */
export function buildActionRecallHookCommand(
  bunPath: string,
  artifactPath: string,
  agentId: string,
  flairUrl?: string,
): string {
  for (const [label, value] of [
    ["agent id", agentId],
    ["bun path", bunPath],
    ["artefact path", artifactPath],
  ] as const) {
    if (!(label === "artefact path" ? /^[A-Za-z0-9._:@/-]+$/.test(value) : isHookCommandValueSafe(value))) {
      throw new Error(
        `${label} '${value}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -; artefact paths also allow @)`,
      );
    }
  }
  if (flairUrl != null && flairUrl !== "" && !isHookCommandValueSafe(flairUrl)) {
    throw new Error(
      `Flair URL '${flairUrl}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    );
  }
  const env = flairUrl ? `FLAIR_AGENT_ID=${agentId} FLAIR_URL=${flairUrl}` : `FLAIR_AGENT_ID=${agentId}`;
  const invocation = `${env} ${bunPath} ${artifactPath}`;
  return String.raw`sh -c 'out=$(${invocation} 2>/dev/null) && [ -n "$out" ] && [ "${"$"}{#out}" -le 4096 ] && printf %s "$out" || true'`;
}

const recognizeActionRecallCommand = installerCommandRecognizer(buildActionRecallHookCommand, ACTION_RECALL_HOOK_MARKER);

export function isFlairActionRecallCommand(command: string): boolean {
  return recognizeActionRecallCommand(command) !== null;
}

export function parseActionRecallCommand(command: string): CaptureCommandParts | null {
  return recognizeActionRecallCommand(command);
}

/**
 * Does this command absorb a failure so the harness session still starts?
 * flair#1734: "silenced" means `|| true` (won't brick the session), not
 * "stderr discarded". Codex's installer keeps stderr visible on purpose.
 */
export function hookCommandIsSilenced(command: string): boolean {
  if (typeof command !== "string") return false;
  return /\|\|\s*(?:true|:)(?:\s|'|$)/.test(command) || /;\s*(?:true|:)\s*'?\s*$/.test(command);
}

/** Does the command discard stderr? Codex's installer must not (flair#1734). */
export function hookCommandDiscardsStderr(command: string): boolean {
  if (typeof command !== "string") return false;
  return command.includes("2>/dev/null") || command.includes("2>&-");
}

/** Match the bare legacy structure before a repair validates its values.
 *  The marker alone cannot show that a command is safe to rebuild. */
const LEGACY_SESSION_START_HOOK_RE =
  /^FLAIR_AGENT_ID=([^\s'"]+)(?: FLAIR_URL=([^\s'"]+))? npx -y @tpsdev-ai\/flair-mcp flair-session-start$/;

export function parseLegacySessionStartHookCommand(command: string): { agentId: string; flairUrl?: string } | null {
  if (typeof command !== "string") return null;
  const trimmed = command.trim();
  // flair#3050 round 5: a chained or extended command (`&&`, `;`, `|`, a
  // substitution or redirection) is not the bare legacy shape, even when
  // the chain is attached to a value (`FLAIR_AGENT_ID=agent-a&& npx ...`).
  if (/[;&|`$()<>]/.test(trimmed)) return null;
  const m = trimmed.match(LEGACY_SESSION_START_HOOK_RE);
  if (!m) return null;
  return { agentId: m[1]!, flairUrl: m[2] };
}

/** Does this command invoke the Flair adapter at all (pinned or not)? Only
 *  such a command is ever probed or rewritten. */
export function isFlairHookCommand(command: string): boolean {
  return typeof command === "string" && command.includes("@tpsdev-ai/flair-mcp") && command.includes(SESSION_START_HOOK_MARKER);
}

// ── the continuity capture hooks (flair#1257 slice 2) ──────────────────────
//
// Continuity's write side is a pair of Claude Code hook entries — PostToolUse
// (mutating tools only, via the matcher below) and Stop — both running the
// SAME `flair-continuity-capture` binary shipped by @tpsdev-ai/flair-mcp.
// Same ONE-builder discipline as the SessionStart command above (#1007):
// every path that writes these entries (`flair doctor --fix`, `flair hook
// install --continuity` in src/hook-install.ts) goes through
// buildContinuityCaptureHookCommand, so the invocation's failure behaviour is
// defined and tested in one place.
//
// Unlike the SessionStart command, this one captures NOTHING to re-emit: a
// PostToolUse/Stop hook's stdout is harness-interpreted surface and the
// capture binary never has anything to say to it, so the wrapper discards
// BOTH streams and absorbs failure (`>/dev/null 2>/dev/null || true`). The
// same #1007 reasoning applies: if the npx resolution breaks, the silence has
// to be a property of the command string, because the binary's own fail-open
// guarantee is behind the door that stopped opening. hookCommandIsSilenced()
// recognizes this shape unchanged.
//
// INSTALLING THESE HOOKS IS THE OPT-IN. There is no env flag: an agent whose
// settings.json carries the pair journals; one that doesn't, doesn't. Doctor
// therefore reports "absent" as "not enabled" — informational, never a pass,
// never a failure (see checkContinuityCaptureHooks / cli.ts's rendering).

/** The exact substring identifying a Flair continuity-capture hook command. */
export const CONTINUITY_CAPTURE_HOOK_MARKER = "flair-continuity-capture";

/**
 * The npx invocation of the continuity marker — pinned (`@tpsdev-ai/flair-mcp@<v>`)
 * or the unpinned form. Used by the continuity report so BOTH the pinned form
 * (a fresh provision, flair#1778 2c-i-a3) and the older unpinned form read as
 * the current shape, while an unsilenced / non-`-p` hand-edit still reads stale.
 */
const CONTINUITY_INVOCATION_RE =
  /npx -y -p @tpsdev-ai\/flair-mcp(?:@[^\s"']+)? flair-continuity-capture/;

// Share whole-command recognition with the writer. A matching invocation
// substring alone cannot establish the current form; pin direction is separate.
const CONTINUITY_PACKAGE_COMMAND_RE =
  /^FLAIR_AGENT_ID=([^\s'"]+)(?: FLAIR_URL=([^\s'"]+))? npx -y (?:-p )?(@tpsdev-ai\/flair-mcp(?:@[^\s"']+)?) flair-continuity-capture$/;

/** The report and writer must decode the same package argument. */
function continuityPackageArgument(command: string | null): string | null {
  if (command === null || !command.includes(FLAIR_MCP_PACKAGE)) return null;
  const prefix = "sh -c '";
  const suffix = " >/dev/null 2>/dev/null || true'";
  const invocation = command.startsWith(prefix) && command.endsWith(suffix)
    ? command.slice(prefix.length, -suffix.length)
    : command;
  const match = invocation.match(CONTINUITY_PACKAGE_COMMAND_RE);
  if (!match || !isHookCommandValueSafe(match[1]!) || (match[2] !== undefined && !isHookCommandValueSafe(match[2]))) {
    return `${FLAIR_MCP_PACKAGE}@unknown`;
  }
  return match[3]!;
}

/**
 * The PostToolUse matcher written alongside our hook entry — the EXACT
 * mutating-tool allowlist the capture binary enforces internally
 * (packages/flair-mcp/src/continuity.ts's MUTATING_TOOLS: Write/Edit/
 * NotebookEdit mutate file/cell state, Bash can mutate anything; read-only
 * tools are world-recoverable and journal nothing). The matcher is an
 * EFFICIENCY (no process spawn for a Read), not the control — the binary's
 * own allowlist is the control and fires regardless of who spawns it.
 */
export const CONTINUITY_POST_TOOL_USE_MATCHER = "Write|Edit|NotebookEdit|Bash";

/**
 * Build the exact `command` string registered for BOTH continuity hook events
 * (PostToolUse and Stop run the same binary; the payload's hook_event_name
 * tells it which fired). Same strict value allow-list as the SessionStart
 * builder — throws rather than emitting a quoted approximation.
 *
 * `pin` is the version the entry's OWN pin state calls for (flair#1778 2c-i-a3,
 * continuity-preserve): a concrete version re-emits it verbatim so a repair
 * never UNPINS a pinned entry, and `null`/omitted keeps the pre-#1143 unpinned
 * form an unpinned entry already has. A fresh (absent) entry is provisioned
 * pinned to the running CLI by the caller, matching today's MCP policy.
 */
export function buildContinuityCaptureHookCommand(
  agentId: string,
  flairUrl?: string,
  pin?: string | null,
): string {
  if (!isHookCommandValueSafe(agentId)) {
    throw new Error(
      `agent id '${agentId}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    );
  }
  if (flairUrl != null && flairUrl !== "" && !isHookCommandValueSafe(flairUrl)) {
    throw new Error(
      `Flair URL '${flairUrl}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    );
  }
  const env = flairUrl ? `FLAIR_AGENT_ID=${agentId} FLAIR_URL=${flairUrl}` : `FLAIR_AGENT_ID=${agentId}`;
  const spec = pin ? `@tpsdev-ai/flair-mcp@${pin}` : "@tpsdev-ai/flair-mcp";
  const invocation = `${env} npx -y -p ${spec} ${CONTINUITY_CAPTURE_HOOK_MARKER}`;
  return `sh -c '${invocation} >/dev/null 2>/dev/null || true'`;
}

/** Does this command invoke the Flair continuity-capture binary at all? */
export function isFlairContinuityCommand(command: string): boolean {
  return (
    typeof command === "string" &&
    command.includes("@tpsdev-ai/flair-mcp") &&
    command.includes(CONTINUITY_CAPTURE_HOOK_MARKER)
  );
}

// ── the capture PostToolUseFailure/PostToolUse/Stop hook (flair#2068) ──────
//
// Runs the provisioned absolute runtime + artifact paths (same Flair-owned
// provisioning as the action-recall hook). One binary serves all three events; the
// payload's hook_event_name tells it which fired.

/** Matches this substring unless npx is bounded by whitespace or string edges; a match does not prove ownership. */
export const CAPTURE_HOOK_MARKER = "capture-hook.js";

/** Tools considered for a possible matching follow-up. */
export const CAPTURE_POST_TOOL_USE_MATCHER = "Write|Edit|NotebookEdit|Bash";

export const CAPTURE_POST_TOOL_USE_FAILURE_MATCHER = "Bash";

/** The hook events the capture hook registers under. */
export const CAPTURE_HOOK_EVENTS = ["PostToolUseFailure", "PostToolUse", "Stop"] as const;
export type CaptureHookEvent = (typeof CAPTURE_HOOK_EVENTS)[number];

/** The matcher each capture event's group carries (Stop has none). */
export const CAPTURE_HOOK_MATCHERS: Record<CaptureHookEvent, string | null> = {
  PostToolUseFailure: CAPTURE_POST_TOOL_USE_FAILURE_MATCHER,
  PostToolUse: CAPTURE_POST_TOOL_USE_MATCHER,
  Stop: null,
};

/** The pinned spec the background flush resolves through npx, so the flush
 *  runs the published package and its flair-client dependency rather than the
 *  dependency-free hot-path copy. */
export function captureFlushSpec(): string {
  return `${FLAIR_MCP_PACKAGE}@${flairCliVersion()}`;
}

/**
 * Build the exact `command` string registered for every capture hook event.
 */
export function buildCaptureHookCommand(
  bunPath: string,
  artifactPath: string,
  agentId: string,
  flairUrl?: string,
  flushSpec?: string | null,
): string {
  for (const [label, value] of [
    ["agent id", agentId],
    ["bun path", bunPath],
    ["artefact path", artifactPath],
  ] as const) {
    if (!(label === "artefact path" ? /^[A-Za-z0-9._:@/-]+$/.test(value) : isHookCommandValueSafe(value))) {
      throw new Error(
        `${label} '${value}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -; artefact paths also allow @)`,
      );
    }
  }
  if (flairUrl != null && flairUrl !== "" && !isHookCommandValueSafe(flairUrl)) {
    throw new Error(
      `Flair URL '${flairUrl}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    );
  }
  if (flushSpec != null && flushSpec !== "" && !/^@[A-Za-z0-9._/-]+@[A-Za-z0-9._-]+$/.test(flushSpec)) {
    throw new Error(`flush spec '${flushSpec}' is not a safe pinned package spec`);
  }
  const parts = [`FLAIR_AGENT_ID=${agentId}`];
  if (flairUrl) parts.push(`FLAIR_URL=${flairUrl}`);
  if (flushSpec) parts.push(`FLAIR_CAPTURE_FLUSH_SPEC=${flushSpec}`);
  return `sh -c '${parts.join(" ")} ${bunPath} ${artifactPath} >/dev/null || true'`;
}

const recognizeCurrentCaptureCommand = installerCommandRecognizer(buildCaptureHookCommand, CAPTURE_HOOK_MARKER, true);
const recognizeLegacyCaptureCommand = installerCommandRecognizer(
  (...args) => buildCaptureHookCommand(...args).replace(" >/dev/null || true'", " >/dev/null 2>/dev/null || true'"),
  CAPTURE_HOOK_MARKER,
  true,
);
const recognizeCaptureCommand = (command: unknown) => recognizeCurrentCaptureCommand(command) ?? recognizeLegacyCaptureCommand(command);

export function isFlairCaptureCommand(command: string): boolean {
  return recognizeCaptureCommand(command) !== null;
}

/** The bun/artifact/agent/url/spec a wired capture command carries, or null. */
export interface CaptureCommandParts {
  bunPath: string;
  artifactPath: string;
  agentId: string;
  flairUrl?: string;
  flushSpec?: string;
}

export function parseCaptureCommand(command: string): CaptureCommandParts | null {
  return recognizeCaptureCommand(command);
}

function installerCommandRecognizer(
  builder: (bunPath: string, artifactPath: string, agentId: string, flairUrl?: string, flushSpec?: string) => string,
  marker: string,
  withFlushSpec = false,
): (command: unknown) => CaptureCommandParts | null {
  const tokens = {
    bunPath: "MATCH_BUN_PATH",
    artifactPath: "MATCH_ARTIFACT_PATH",
    agentId: "MATCH_AGENT_ID",
    flairUrl: "MATCH_FLAIR_URL",
    flushSpec: "@MATCH_FLUSH_PACKAGE@MATCH_FLUSH_VERSION",
  };
  const forms: Array<Array<{ literal: string } | { name: keyof CaptureCommandParts; prefix: string; suffix: string }>> = [];
  for (const url of [undefined, tokens.flairUrl]) {
    for (const spec of withFlushSpec ? [undefined, tokens.flushSpec] : [undefined]) {
      forms.push(builder(tokens.bunPath, tokens.artifactPath, tokens.agentId, url, spec).split(" ").map((part) => {
        for (const name of Object.keys(tokens) as Array<keyof typeof tokens>) {
          const token = tokens[name];
          const offset = part.indexOf(token);
          if (offset !== -1) return { name, prefix: part.slice(0, offset), suffix: part.slice(offset + token.length) };
        }
        return { literal: part };
      }));
    }
  }
  return (command) => {
    if (typeof command !== "string") return null;
    const commandTokens = command.split(" ");
    for (const form of forms) {
      if (commandTokens.length !== form.length) continue;
      const parts: Partial<CaptureCommandParts> = {};
      const matches = form.every((part, index) => {
        const value = commandTokens[index]!;
        if ("literal" in part) return value === part.literal;
        if (!value.startsWith(part.prefix) || !value.endsWith(part.suffix)) return false;
        const captured = value.slice(part.prefix.length, value.length - part.suffix.length);
        if (!captured) return false;
        parts[part.name] = captured;
        return true;
      });
      if (!matches || parts.artifactPath?.split("/").at(-1) !== marker) continue;
      const { bunPath, artifactPath, agentId, flairUrl, flushSpec } = parts;
      if (!bunPath || !artifactPath || !agentId) continue;
      try {
        if (command === builder(bunPath, artifactPath, agentId, flairUrl, flushSpec)) {
          return { bunPath, artifactPath, agentId, ...(flairUrl ? { flairUrl } : {}), ...(flushSpec ? { flushSpec } : {}) };
        }
      } catch {
        continue;
      }
    }
    return null;
  };
}

/** The two hook events continuity registers under. */
export const CONTINUITY_HOOK_EVENTS = ["PostToolUse", "Stop"] as const;
export type ContinuityHookEvent = (typeof CONTINUITY_HOOK_EVENTS)[number];

/**
 * installed  — both entries present, both in the current (silenced) form,
 *              PostToolUse carrying the expected matcher.
 * absent     — neither entry present. This is "not enabled": the feature is
 *              opt-in, so absence is informational — NEVER rendered as a pass
 *              (that would be an unrun check dressed as a green one) and never
 *              as a failure.
 * partial    — exactly one of the two entries present (a half-install: capture
 *              without Stop journals actions but never intent, and vice
 *              versa). A stale-form face; fixable.
 * stale      — both present but at least one is not the current form (unsilenced,
 *              hand-altered invocation, a drifted PostToolUse matcher, or a non-version pin).
 */
export type ContinuityHookState = "installed" | "absent" | "partial" | "stale";

export interface ContinuityHookEventReport {
  present: boolean;
  command?: string;
  /** PostToolUse only — the matcher on the group carrying our entry. */
  matcher?: string;
  /** Present with a silenced invocation, a bare or resolved version spec,
   *  and — for PostToolUse — the expected matcher. */
  currentForm: boolean;
  reason?: string;
}

export interface ContinuityCaptureHookReport {
  path: string;
  postToolUse: ContinuityHookEventReport;
  stop: ContinuityHookEventReport;
  state: ContinuityHookState;
}

function findContinuityEntry(config: any, event: ContinuityHookEvent): { group: any; hookIndex: number; groupIndex: number } | null {
  const groups = config?.hooks?.[event];
  if (!Array.isArray(groups)) return null;
  for (let gi = 0; gi < groups.length; gi++) {
    const hooks = groups[gi]?.hooks;
    if (!Array.isArray(hooks)) continue;
    for (let hi = 0; hi < hooks.length; hi++) {
      if (typeof hooks[hi]?.command === "string" && hooks[hi].command.includes(CONTINUITY_CAPTURE_HOOK_MARKER)) {
        return { group: groups[gi], hookIndex: hi, groupIndex: gi };
      }
    }
  }
  return null;
}

function continuityEventReport(config: any, event: ContinuityHookEvent): ContinuityHookEventReport {
  const found = findContinuityEntry(config, event);
  if (!found) return { present: false, currentForm: false };
  const hook = found.group.hooks[found.hookIndex];
  const command: string = typeof hook?.command === "string" ? hook.command : "";
  const matcher: string | undefined = typeof found.group?.matcher === "string" ? found.group.matcher : undefined;
  const pinText = continuityPackageArgument(command);
  const shapeOk =
    hook?.type === "command" &&
    CONTINUITY_INVOCATION_RE.test(command) &&
    hookCommandIsSilenced(command);
  const matcherOk = event !== "PostToolUse" || matcher === CONTINUITY_POST_TOOL_USE_MATCHER;
  const spec = decodeWiringSpec(pinText ?? "", FLAIR_MCP_PACKAGE);
  const pinOk = spec?.token.kind === "none" || spec?.token.kind === "version";
  const reason = !spec || pinOk ? undefined
    : "pin " + (spec?.token.kind ?? "malformed") + ": " + (spec?.token.value ?? "missing package");
  return { present: true, command, matcher, currentForm: shapeOk && matcherOk && pinOk, reason };
}

/**
 * Doctor's check-5 twin of checkSessionStartHook for the continuity pair —
 * pure fs read, no probe. A missing or unparseable settings.json reads as
 * "absent" (not enabled), matching checkSessionStartHook's tolerance.
 */
export function checkContinuityCaptureHooks(homeDir: string, settingsPath?: string): ContinuityCaptureHookReport {
  const path = settingsPath ?? join(homeDir, ".claude", "settings.json");
  let config: any = {};
  const raw = readTextFile(path);
  if (raw && raw.trim()) {
    try {
      config = JSON.parse(raw);
    } catch {
      config = {};
    }
  }
  const postToolUse = continuityEventReport(config, "PostToolUse");
  const stop = continuityEventReport(config, "Stop");
  let state: ContinuityHookState;
  if (!postToolUse.present && !stop.present) state = "absent";
  else if (!postToolUse.present || !stop.present) state = "partial";
  else if (postToolUse.currentForm && stop.currentForm) state = "installed";
  else state = "stale";
  return { path, postToolUse, stop, state };
}

/**
 * Advice uses the same decision as the continuity writer, for both events.
 * Include an absent sibling: an unreadable CLI version also refuses additions.
 * Only the execution banner becomes an advice label; the writer's reason stays.
 */
export function continuityWriteBlockers(report: ContinuityCaptureHookReport): string[] {
  const blockers: string[] = [];
  for (const [event, entry] of [
    ["PostToolUse", report.postToolUse],
    ["Stop", report.stop],
  ] as const) {
    const label = `${event} continuity capture hook`;
    const decision = decideContinuityWrite(entry.present ? entry.command ?? "" : null, label);
    if (decision.action !== "write") {
      blockers.push(
        (decision.line ?? `${label}: ${decision.action}`).replace(": holding — ", ": held — "),
      );
    }
  }
  return blockers;
}

export type ContinuityMutationAction = "add" | "update" | "noop";

export interface ContinuityHookInstall {
  changed: boolean;
  actions: Record<ContinuityHookEvent, ContinuityMutationAction>;
  newConfig: any;
  /** The never-lower guard's verdict for the entry(ies) about to be replaced.
   *  Non-null → NO write may occur; callers surface `line` and leave the bytes
   *  as read. null → every arm is a permitted write. */
  decision: PinWriteDecision | null;
}

/**
 * The never-lower decision for ONE continuity event's entry, in
 * continuity-preserve mode (flair#1778 2c-i-a3).
 *
 * `decidePinWrite` (the SAME a2 primitive — no second comparison idiom here) is
 * consulted for EVERY arm:
 *   • hold / refuse   → propagated verbatim (an AHEAD pin, a range/tag/
 *                       unsupported spec, or an unreadable running version);
 *   • write, absent   → the running CLI's version (provision pinned to it,
 *                       today's MCP policy);
 *   • write, existing → the ENTRY'S OWN pin state, preserved — a pinned entry
 *                       keeps its version (a repair never UNPINS it: Kern's
 *                       finding), an unpinned entry stays unpinned. Continuity
 *                       never repins a BEHIND entry UP; it repairs shape only.
 */
function decideContinuityWrite(existingCommand: string | null, entryLabel: string): PinWriteDecision {
  // No package reference means a shape repair, not an unreadable pin (#1819).
  // Keep the unknown sentinel for package-bearing commands whose argument we
  // cannot locate safely; never decode the whole command as a pin (#1848).
  const pinText = continuityPackageArgument(existingCommand);
  const decision = decidePinWrite({
    pkg: FLAIR_MCP_PACKAGE,
    entry: entryLabel,
    existingText: pinText,
    runningVersion: flairCliVersion(),
  });
  if (decision.action !== "write") return decision;
  if (existingCommand === null) return decision; // absent → provision at the running CLI
  const spec = decodeWiringSpec(pinText ?? "", FLAIR_MCP_PACKAGE);
  if (isComparableWiringPin(spec)) return { action: "write", pin: wiringPinString(spec), line: null };
  return { action: "write", pin: null, line: null }; // unpinned → repair, stay unpinned
}

/**
 * Pure merge of the continuity pair into a parsed settings object — the ONE
 * mutation core both write paths (`flair doctor --fix` via
 * fixContinuityCaptureHooks below, `flair hook install --continuity` via
 * src/hook-install.ts) share. Idempotent: re-running with unchanged inputs is
 * a structural no-op. Only OUR entries are ever touched — sibling hooks,
 * groups and keys are preserved byte-identical; a group we don't own keeps
 * its matcher (our binary's internal allowlist still filters — the matcher is
 * an efficiency, not the control).
 *
 * CONTINUITY-PRESERVE (flair#1778 2c-i-a3): the version written is the entry's
 * OWN pin state, so repairing a pinned entry never silently unpins it, and the
 * a2 never-lower guard is consulted on every entry the write would replace.
 * A hold/refuse on EITHER event yields `decision` set and the ORIGINAL config
 * returned, so both arrays stay byte-identical.
 */
export function computeContinuityHookInstall(
  config: any,
  agentId: string,
  flairUrl?: string,
): ContinuityHookInstall {
  const original = config ?? {};
  const newConfig = JSON.parse(JSON.stringify(original));
  const actions = { PostToolUse: "noop", Stop: "noop" } as Record<ContinuityHookEvent, ContinuityMutationAction>;
  let changed = false;
  let decision: PinWriteDecision | null = null;

  newConfig.hooks = newConfig.hooks && typeof newConfig.hooks === "object" && !Array.isArray(newConfig.hooks) ? newConfig.hooks : {};

  for (const event of CONTINUITY_HOOK_EVENTS) {
    const existing = findContinuityEntry(newConfig, event);
    const existingCommand =
      existing && typeof existing.group?.hooks?.[existing.hookIndex]?.command === "string"
        ? (existing.group.hooks[existing.hookIndex].command as string)
        : null;
    const eventDecision = decideContinuityWrite(existingCommand, `${event} continuity capture hook`);
    if (eventDecision.action !== "write") {
      if (decision === null || eventDecision.action === "refuse") decision = eventDecision;
      continue;
    }
    const command = buildContinuityCaptureHookCommand(agentId, flairUrl, eventDecision.pin);

    if (existing) {
      const hook = existing.group.hooks[existing.hookIndex];
      const soleOwner = existing.group.hooks.length === 1;
      const wantMatcher = event === "PostToolUse" && soleOwner;
      const matcherCurrent = !wantMatcher || existing.group.matcher === CONTINUITY_POST_TOOL_USE_MATCHER;
      if (hook.command === command && hook.type === "command" && matcherCurrent) continue;
      existing.group.hooks[existing.hookIndex] = { type: "command", command };
      if (wantMatcher) existing.group.matcher = CONTINUITY_POST_TOOL_USE_MATCHER;
      actions[event] = "update";
      changed = true;
      continue;
    }
    newConfig.hooks[event] = Array.isArray(newConfig.hooks[event]) ? newConfig.hooks[event] : [];
    const group: any = { hooks: [{ type: "command", command }] };
    if (event === "PostToolUse") group.matcher = CONTINUITY_POST_TOOL_USE_MATCHER;
    newConfig.hooks[event].push(group);
    actions[event] = "add";
    changed = true;
  }

  if (decision !== null) {
    return {
      changed: false,
      actions: { PostToolUse: "noop", Stop: "noop" },
      newConfig: original,
      decision,
    };
  }
  return { changed, actions, newConfig, decision: null };
}

/**
 * Pure removal of the continuity pair — deletes ONLY our entries (marker
 * substring match, exactly how install finds them), then prunes any group /
 * event array / `hooks` key left empty by that removal. Never touches
 * anything else.
 */
export function computeContinuityHookRemoval(config: any): {
  changed: boolean;
  actions: Record<ContinuityHookEvent, "remove" | "noop">;
  newConfig: any;
} {
  const newConfig = JSON.parse(JSON.stringify(config ?? {}));
  const actions = { PostToolUse: "noop", Stop: "noop" } as Record<ContinuityHookEvent, "remove" | "noop">;
  let changed = false;

  for (const event of CONTINUITY_HOOK_EVENTS) {
    const existing = findContinuityEntry(newConfig, event);
    if (!existing) continue;
    existing.group.hooks.splice(existing.hookIndex, 1);
    if (existing.group.hooks.length === 0) {
      newConfig.hooks[event].splice(existing.groupIndex, 1);
    }
    if (newConfig.hooks[event].length === 0) {
      delete newConfig.hooks[event];
    }
    actions[event] = "remove";
    changed = true;
  }
  if (changed && newConfig.hooks && typeof newConfig.hooks === "object" && Object.keys(newConfig.hooks).length === 0) {
    delete newConfig.hooks;
  }
  return { changed, actions, newConfig };
}

/**
 * The four doctor hook writers printed `could not write/update <path>:
 * <reason>` before the flair#1778 2c-i-c migration, where <reason> was the
 * JSON.parse failure message. The shared parser (./lib/settings-bytes.js)
 * reports the SAME failure as `malformed JSON in <path> (<reason>)`. Peeling
 * that wrapper lets each migrated writer keep its exact pre-migration line
 * (the brief's "keep the existing line wherever one exists"). Falls back to
 * the parser's text unchanged if the shape ever differs.
 */
function jsonFailureReason(path: string, parseError: string): string {
  const prefix = `malformed JSON in ${path} (`;
  return parseError.startsWith(prefix) && parseError.endsWith(")")
    ? parseError.slice(prefix.length, parseError.length - 1)
    : parseError;
}

/**
 * `flair doctor --fix` write path: register (or repair to current form) the
 * continuity pair in ~/.claude/settings.json. Merge-safe read-parse-write,
 * mirroring fixSessionStartHook — creates the file if absent, refuses on a
 * file it cannot parse. The write is CONTINUITY-PRESERVE (flair#1778 2c-i-a3):
 * it keeps each entry's own pin state and consults the never-lower guard, so a
 * repair never unpins a pinned entry; a hold/refuse writes nothing.
 */
export function fixContinuityCaptureHooks(
  homeDir: string,
  agentId: string | undefined,
  flairUrl?: string,
): { ok: boolean; path: string; message: string; changed: boolean } {
  const path = join(homeDir, ".claude", "settings.json");
  if (!agentId) {
    return {
      ok: false,
      path,
      changed: false,
      message: "no agent id known — pass --agent <id> (or set FLAIR_AGENT_ID) so doctor knows which agent to wire the continuity hooks to",
    };
  }
  if (!isHookCommandValueSafe(agentId)) {
    return {
      ok: false,
      path,
      changed: false,
      message: `agent id '${agentId}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    };
  }
  if (flairUrl != null && flairUrl !== "" && !isHookCommandValueSafe(flairUrl)) {
    return {
      ok: false,
      path,
      changed: false,
      message: `Flair URL '${flairUrl}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    };
  }
  // Parent creation stays OUTSIDE the primitive: it needs the resolved parent
  // to exist before it can observe an absent destination (flair#1778 2c-i-b).
  // Everything from here (observe → decide → write) is ONE critical section.
  try {
    mkdirSync(dirname(path), { recursive: true });
    let outcome: { ok: boolean; path: string; message: string; changed: boolean } | null = null;
    const result = withConfigCriticalSection(
      path,
      (bytes) => {
        const read = parseSettingsBytes(bytes, path);
        if (read.parseError) {
          outcome = { ok: false, path, changed: false, message: `could not write ${path}: ${jsonFailureReason(path, read.parseError)}` };
          return { hold: outcome.message };
        }
        const { changed, newConfig, decision } = computeContinuityHookInstall(read.parsed ?? {}, agentId, flairUrl);
        if (decision) {
          outcome = { ok: true, path, changed: false, message: decision.line! };
          return { hold: decision.line! };
        }
        if (!changed) {
          outcome = { ok: true, path, changed: false, message: `continuity capture hooks already current in ${path}` };
          return { noop: outcome.message };
        }
        return { write: encodeConfig(newConfig) };
      },
      { backup: (bytes) => backupBytesTo(path, bytes) },
    );
    if (result.status === "written") {
      return { ok: true, path, changed: true, message: `wired the continuity capture hooks (PostToolUse + Stop) in ${path} (agent '${agentId}')` };
    }
    const settled = outcome as { ok: boolean; path: string; message: string; changed: boolean } | null;
    if (settled) return settled;
    return { ok: false, path, changed: false, message: result.message };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, path, changed: false, message: `could not write ${path}: ${reason}` };
  }
}

/**
 * Symmetric removal path (`flair doctor --fix` when disabling / `flair hook
 * uninstall --continuity`). A no-op when nothing is wired — never creates a
 * file that didn't exist, refuses on a file it cannot parse.
 *
 * NOT a version writer (flair#1778 2c-i-a3): it only DELETES our entries and
 * preserves every other byte (see the merge-safe removal test) — it never
 * writes a version-carrying spec, so it cannot lower a pin and needs no guard.
 */
export function removeContinuityCaptureHooks(homeDir: string): { ok: boolean; path: string; message: string; changed: boolean } {
  const path = join(homeDir, ".claude", "settings.json");
  // A pre-lock existence/emptiness probe: this removal writer must keep its
  // exact "not enabled" line and take no lock (and no backup) where there is
  // nothing to remove at all.
  const raw = readTextFile(path);
  if (!raw || !raw.trim()) {
    return { ok: true, path, changed: false, message: `no ${path} — continuity capture hooks are not enabled` };
  }
  try {
    let outcome: { ok: boolean; path: string; message: string; changed: boolean } | null = null;
    const result = withConfigCriticalSection(
      path,
      (bytes) => {
        const read = parseSettingsBytes(bytes, path);
        if (read.parseError) {
          outcome = { ok: false, path, changed: false, message: `could not update ${path}: ${jsonFailureReason(path, read.parseError)}` };
          return { hold: outcome.message };
        }
        const { changed, newConfig } = computeContinuityHookRemoval(read.parsed ?? {});
        if (!changed) {
          outcome = { ok: true, path, changed: false, message: `no continuity capture hooks found in ${path} — nothing to remove` };
          return { noop: outcome.message };
        }
        return { write: encodeConfig(newConfig) };
      },
      { backup: (bytes) => backupBytesTo(path, bytes) },
    );
    if (result.status === "written") {
      return { ok: true, path, changed: true, message: `removed the continuity capture hooks (PostToolUse + Stop) from ${path}` };
    }
    const settled = outcome as { ok: boolean; path: string; message: string; changed: boolean } | null;
    if (settled) return settled;
    return { ok: false, path, changed: false, message: result.message };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, path, changed: false, message: `could not update ${path}: ${reason}` };
  }
}

// ── shared helpers ──────────────────────────────────────────────────────────

// `withHome()` (src/lib/home.ts) points HOME and USERPROFILE at an explicit
// homeDir for a synchronous callback; clientConfigPath() (src/install/clients.ts)
// resolves the home at call time, so doctor-client's explicit-homeDir functions
// reuse that single source of truth and no test touches the real ~/.claude.json.

function readTextFile(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

// ── check 1: MCP server block present + configured ─────────────────────────

/**
 * flair-client's own DEFAULT_URL (packages/flair-client/src/client.ts:
 * `this.url = config.url ?? readEnvOrUnset("FLAIR_URL") ?? DEFAULT_URL`).
 * Duplicated here as a value rather than imported — flair-client does not
 * export it, and this module stays dependency-light by the same convention as
 * the AgentGateState type duplication below. A unit test
 * (doctor-client-native-shapes.test.ts) asserts this literal matches
 * flair-client's source, so the two cannot drift silently.
 */
export const FLAIR_CLIENT_DEFAULT_URL = "http://localhost:19926";

export interface ClientMcpBlockResult {
  present: boolean;
  /** STRUCTURAL presence, separate from identity (flair#1834 A1): true when
   *  the config carries a Flair MCP entry at all, whether or not it names a
   *  FLAIR_AGENT_ID. `present` stays `!!agentId` ("wired AND identified") so
   *  doctor's wiring offer can tell "entry without identity" from "no entry"
   *  (flair#1834 design item 1); a pin refresh/pin finding keys off this one,
   *  because a refresh preserves whatever identity the entry already carries
   *  rather than inventing one. */
  entryExists: boolean;
  configPath: string;
  agentId?: string;
  flairUrl?: string;
  /** True when the block is present and working but carries no FLAIR_URL —
   *  flair-client falls back to FLAIR_CLIENT_DEFAULT_URL internally, so this
   *  is a WORKING configuration, never a missing one (flair#1287). Callers
   *  must render it as "present (URL defaulted)", not as unconfigured. */
  urlDefaulted?: boolean;
}

/**
 * The URL the wired flair-mcp process will actually connect to: the block's
 * FLAIR_URL when set, else flair-client's built-in default. `defaulted` tells
 * the caller which of the two it got, so doctor's output can say so
 * (flair#1287 — a defaulted URL is still a probe-able, working URL).
 */
export function effectiveFlairUrl(block: Pick<ClientMcpBlockResult, "flairUrl">): { url: string; defaulted: boolean } {
  return block.flairUrl ? { url: block.flairUrl, defaulted: false } : { url: FLAIR_CLIENT_DEFAULT_URL, defaulted: true };
}

/**
 * Read the Flair MCP server block from `clientId`'s config file. `present`
 * is true when the block exists AND FLAIR_AGENT_ID is set (non-empty).
 *
 * FLAIR_URL is deliberately NOT required (flair#1287): flair-client treats it
 * as optional and falls back to FLAIR_CLIENT_DEFAULT_URL, and the documented
 * `claude mcp add` command (docs/mcp-clients.md) sets only FLAIR_AGENT_ID —
 * so a URL-less block is a WORKING setup that doctor used to false-negative
 * as "no Flair MCP server configured". Doctor's requirement now matches
 * flair-client's actual contract: agent id required (flair-mcp refuses to
 * start without one — "(none — required)" in docs), URL optional
 * (`urlDefaulted` reports the fallback so the output can distinguish it).
 * agentId/flairUrl are still returned when partially found so callers can use
 * whatever is known.
 */
export function readClientMcpBlock(clientId: ClientId, homeDir: string): ClientMcpBlockResult {
  const configPath = withHome(homeDir, () => clientConfigPath(clientId));
  return clientId === "codex" ? readCodexFlairBlock(configPath) : readJsonFlairBlock(configPath);
}

function readJsonFlairBlock(configPath: string): ClientMcpBlockResult {
  const raw = readTextFile(configPath);
  if (!raw || !raw.trim()) return { present: false, entryExists: false, configPath };
  try {
    const config = JSON.parse(raw);
    const flair = config?.mcpServers?.flair;
    if (!flair || typeof flair !== "object") return { present: false, entryExists: false, configPath };
    const agentId: string | undefined = typeof flair.env?.FLAIR_AGENT_ID === "string" && flair.env.FLAIR_AGENT_ID ? flair.env.FLAIR_AGENT_ID : undefined;
    const flairUrl: string | undefined = typeof flair.env?.FLAIR_URL === "string" && flair.env.FLAIR_URL ? flair.env.FLAIR_URL : undefined;
    // FLAIR_URL optional — see readClientMcpBlock's doc (flair#1287). Any
    // extra fields the client's own tooling writes (e.g. `claude mcp add`'s
    // `type: "stdio"`) are irrelevant to presence and deliberately ignored.
    const present = !!agentId;
    // entryExists is true here: the flair key was found and is an object.
    return { present, entryExists: true, configPath, agentId, flairUrl, urlDefaulted: present && !flairUrl };
  } catch {
    // Malformed JSON — treat as "not present", never throw.
    return { present: false, entryExists: false, configPath };
  }
}

/**
 * Codex's config is TOML, and this repo carries no TOML parser (see the
 * comment on _wireCodex in src/install/clients.ts) — so this is a lightweight
 * string scan, matching the exact shape _wireCodex/tomlSnippet() produce:
 *
 *   [mcp_servers.flair]
 *   command = "npx"
 *   args = ["-y", "@tpsdev-ai/flair-mcp"]
 *
 *   [mcp_servers.flair.env]
 *   FLAIR_AGENT_ID = "..."
 *   FLAIR_URL = "..."
 *
 * We locate the `[mcp_servers.flair]` header, then collect lines until a
 * header that is NOT part of this table (i.e. doesn't start with
 * "[mcp_servers.flair") — deliberately does NOT stop at the nested
 * `[mcp_servers.flair.env]` sub-table, since that's where the two env keys
 * actually live.
 */
function readCodexFlairBlock(configPath: string): ClientMcpBlockResult {
  const raw = readTextFile(configPath);
  if (!raw) return { present: false, entryExists: false, configPath };
  const scanned = scanCodexFlairBlock(raw);
  return { present: scanned.present, entryExists: scanned.entryExists, configPath, agentId: scanned.agentId, flairUrl: scanned.flairUrl, urlDefaulted: scanned.urlDefaulted };
}

/**
 * The two env keys the codex scanner ever looks for, each with LITERAL
 * regexes for both TOML shapes a real Codex config carries:
 *
 *   `line`   — the `[mcp_servers.flair.env]` sub-table form (`FLAIR_AGENT_ID
 *              = "..."` on its own line): what `codex mcp add` serializes
 *              (toml_edit Table via table_from_pairs, openai/codex
 *              codex-rs config/edit/document_helpers.rs), what Codex's own
 *              config docs show, and what our tomlSnippet() writes;
 *   `inline` — the inline table (`env = { "FLAIR_AGENT_ID" = "..." }`, bare
 *              or quoted keys): valid Codex TOML that `codex mcp add` itself
 *              PRESERVES when merging into a hand-written inline entry
 *              (merge_inline_table, same file). The old line-anchored regex
 *              silently missed this shape — the flair#1287 defect class (a
 *              client-accepted config our detector rejects) in TOML form.
 *
 * Spelled out as regex LITERALS per key rather than built via `new RegExp`
 * with the key interpolated: the key set is closed (these two), and literal
 * patterns keep the scanner off the non-literal-regexp SAST surface entirely
 * — there is nothing dynamic for an injected pattern to ride in on. The
 * `keyof` parameter type makes a third key a compile error here, not a
 * silently unmatched scan.
 */
const CODEX_ENV_PATTERNS = {
  FLAIR_AGENT_ID: {
    line: /^\s*FLAIR_AGENT_ID\s*=\s*"([^"]*)"/m,
    inline: /"?FLAIR_AGENT_ID"?\s*=\s*"([^"]*)"/,
  },
  FLAIR_URL: {
    line: /^\s*FLAIR_URL\s*=\s*"([^"]*)"/m,
    inline: /"?FLAIR_URL"?\s*=\s*"([^"]*)"/,
  },
} as const;

/** Pull one env value out of the `[mcp_servers.flair]` block text — see
 *  CODEX_ENV_PATTERNS for the two shapes each key is matched against. */
function scanCodexEnvValue(block: string, key: keyof typeof CODEX_ENV_PATTERNS): string | undefined {
  const patterns = CODEX_ENV_PATTERNS[key];
  const lineMatch = block.match(patterns.line);
  if (lineMatch?.[1]) return lineMatch[1];
  const inlineEnv = block.match(/^\s*env\s*=\s*\{([^}]*)\}/m);
  if (inlineEnv) {
    const inlineMatch = inlineEnv[1].match(patterns.inline);
    if (inlineMatch?.[1]) return inlineMatch[1];
  }
  return undefined;
}

function scanCodexFlairBlock(raw: string): { present: boolean; entryExists: boolean; agentId?: string; flairUrl?: string; urlDefaulted?: boolean } {
  const startMatch = raw.match(/^\[mcp_servers\.flair\]\s*$/m);
  if (!startMatch || startMatch.index === undefined) return { present: false, entryExists: false };

  const rest = raw.slice(startMatch.index);
  const lines = rest.split("\n");
  const blockLines: string[] = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("[") && !trimmed.startsWith("[mcp_servers.flair")) break;
    blockLines.push(lines[i]);
  }
  const block = blockLines.join("\n");

  const agentId = scanCodexEnvValue(block, "FLAIR_AGENT_ID");
  const flairUrl = scanCodexEnvValue(block, "FLAIR_URL");
  // FLAIR_URL optional — same contract as readJsonFlairBlock (flair#1287);
  // docs/mcp-clients.md's own Codex snippet sets only FLAIR_AGENT_ID.
  const present = !!agentId;
  return { present, entryExists: true, agentId, flairUrl, urlDefaulted: present && !flairUrl };
}

// ── check 1b: pi native-extension wiring (flair#1342) ───────────────────────
//
// pi is in the client registry but is NOT an MCP client (kind:
// "native-extension") — it loads @tpsdev-ai/pi-flair through its own
// settings.json, so the mcpServers machinery above cannot see its wiring.
// This is the pi twin of readClientMcpBlock: pure fs, never throws, malformed
// input reads as "not present".
//
// WHAT DOCTOR CAN AND CANNOT CHECK FOR PI — stated here once, because the
// rendering in cli.ts leans on it:
//
//   CAN  — pi presence (registry detection: `pi` on PATH or the settings file);
//          whether pi-flair is referenced, WHERE (packages vs extensions), and
//          the pinned version when the packages source carries one;
//          the flair#1346 trap: an `npm:` spec under `extensions`, which pi
//          silently ignores — reported as its own finding with the exact fix
//          (move to `packages`), never folded into a generic "not wired";
//          whether a file-path extensions entry resolves to a real file.
//   CANNOT — the environment pi actually launches with. pi settings carry no
//          per-package env, so FLAIR_AGENT_ID/FLAIR_URL/FLAIR_KEY_PATH come
//          from whatever shell/IDE starts pi. Doctor sees only ITS OWN env and
//          must say so when reporting env sanity — a green "FLAIR_AGENT_ID
//          set" line proves this shell, not pi's.

export interface PiFlairWiringReport {
  /** User-scope settings path (~/.pi/agent/settings.json or the
   *  PI_CODING_AGENT_DIR override) — reported even when absent. */
  settingsPath: string;
  /** Every settings file consulted that could be read (or is absent), with
   *  existence — user scope always, project scope (<cwd>/.pi/settings.json)
   *  when a cwd was given. A file that failed to read appears only in
   *  `unreadable`, never here as missing. */
  checked: Array<{ path: string; exists: boolean }>;
  wired: boolean;
  /** How it is wired: a `packages` npm source (canonical) or a file-path
   *  `extensions` entry (the documented pre-0.49 workaround). */
  wiredVia: "packages" | "extension-path" | null;
  /** The settings file the wiring was found in. */
  wiredIn?: string;
  /** The verbatim source/path entry that wires it. */
  spec?: string;
  pinnedVersion: string | null;
  /** extension-path wiring only: does the resolved file exist? A dangling
   *  path is a broken wiring pi skips silently. */
  extensionPathExists?: boolean;
  /** extension-path wiring only: the entry does not resolve to a file path
   *  (e.g. a file URL with an encoded `/`); extensionPathExists
   *  is then false. */
  extensionPathInvalid?: boolean;
  /** flair#1346 trap instances: npm: pi-flair specs under `extensions`,
   *  by file. Reported independently of `wired` — a correct packages entry
   *  does not launder a decoy that will mislead the next editor. */
  misconfigured: Array<{ path: string; entry: string }>;
  /** Settings files that EXIST but cannot be read or parsed as a JSON
   *  object, or failed to read with a non-ENOENT error (e.g. EACCES / EPERM).
   *  The wiring was not checked for these — reported, never silently
   *  treated as "not wired". */
  unreadable: Array<{ path: string; code?: string }>;
}

export function checkPiFlairWiring(homeDir: string, cwd?: string): PiFlairWiringReport {
  const userPath = withHome(homeDir, () => piSettingsPath());
  const files: Array<{ path: string; baseDir: string }> = [
    // pi resolves user-scope relative paths against the agent dir (the
    // settings file's own directory), project-scope against the project dir.
    { path: userPath, baseDir: dirname(userPath) },
  ];
  if (cwd) files.push({ path: join(cwd, ".pi", "settings.json"), baseDir: cwd });

  const report: PiFlairWiringReport = {
    settingsPath: userPath,
    checked: [],
    wired: false,
    wiredVia: null,
    pinnedVersion: null,
    misconfigured: [],
    unreadable: [],
  };

  for (const file of files) {
    let raw: string | null = null;
    try {
      raw = readFileSync(file.path, "utf-8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "UNKNOWN";
      if (code !== "ENOENT") {
        report.unreadable.push({ path: file.path, code });
        continue;
      }
    }
    const exists = raw !== null;
    report.checked.push({ path: file.path, exists });
    const scan: PiSettingsScan = scanPiSettings(raw);
    if (exists && (raw === null || !scan.parsed)) {
      report.unreadable.push({ path: file.path });
    }
    for (const entry of scan.misconfiguredNpmUnderExtensions) {
      report.misconfigured.push({ path: file.path, entry });
    }
    if (report.wired) continue; // first wiring found wins; keep collecting traps
    if (scan.packagesSpec) {
      report.wired = true;
      report.wiredVia = "packages";
      report.wiredIn = file.path;
      report.spec = scan.packagesSpec;
      report.pinnedVersion = scan.pinnedVersion;
      continue;
    }
    if (scan.extensionFilePaths.length > 0) {
      const entry = scan.extensionFilePaths[0]!;
      report.wired = true;
      report.wiredVia = "extension-path";
      report.wiredIn = file.path;
      report.spec = entry;
      try {
        report.extensionPathExists = existsSync(resolvePiExtensionPath(entry, homeDir, file.baseDir));
      } catch {
        // An entry that does not resolve to a file path names no file.
        report.extensionPathExists = false;
        report.extensionPathInvalid = true;
      }
    }
  }

  return report;
}

/**
 * Count the npm: pi-flair specs still under `extensions` in a raw pi settings
 * file read again after a fix. `readable: false` for null or unparseable text.
 * Pure — the caller does the fs.
 */
export function countMisplacedPiFlairSpecs(raw: string | null): { readable: boolean; remaining: number } {
  const scan = scanPiSettings(raw);
  if (!scan.parsed) return { readable: false, remaining: 0 };
  return { readable: true, remaining: scan.misconfiguredNpmUnderExtensions.length };
}

/**
 * The reduction in the count of misplaced specs under `extensions`, computed from the re-read of the
 * USER file. Pure — the caller does the fs. `fixed` is 0 when the text is
 * null or unparseable (the caller cannot see the result), otherwise
 * `before - remaining` (never below 0).
 */
export function piFixedFromReread(before: number, afterRaw: string | null): { readable: boolean; fixed: number } {
  const after = countMisplacedPiFlairSpecs(afterRaw);
  if (!after.readable) return { readable: false, fixed: 0 };
  return { readable: true, fixed: Math.max(0, before - after.remaining) };
}

// ── check 2: FLAIR_URL to use when (re-)wiring a client (flair#727) ────────

/**
 * Pick the FLAIR_URL to feed a wire() call when `doctor --fix` re-wires a
 * client whose block was judged "not present" (readClientMcpBlock — missing
 * FLAIR_AGENT_ID and/or FLAIR_URL). A pre-existing config can still carry a
 * `flairUrl` fragment (e.g. `present:false` because FLAIR_AGENT_ID is empty,
 * but FLAIR_URL scanned fine) — and that fragment can itself be malformed: a
 * bare host with no scheme/port (`"127.0.0.1"`), left over from an older
 * Flair version or a hand-edited config. Blindly reusing it perpetuates the
 * corruption into the freshly suggested block (flair#727 — a real dogfood
 * run printed exactly `FLAIR_URL = "127.0.0.1"`, unusable if pasted).
 *
 * Only trust `existingFlairUrl` when it parses as an absolute http(s) URL;
 * otherwise fall back to `baseUrl` — the live, authoritative URL `doctor`
 * already computed from the same port source as its "Config: ... (port:
 * NNNNN)" line (resolveHttpPort / readPortFromConfig, with live-port
 * discovery layered on top).
 */
export function resolveWireFlairUrl(existingFlairUrl: string | undefined, baseUrl: string): string {
  if (existingFlairUrl) {
    try {
      const parsed = new URL(existingFlairUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return existingFlairUrl;
    } catch {
      // Not an absolute URL (e.g. a bare host like "127.0.0.1") — fall through.
    }
  }
  return baseUrl;
}

// ── check 3: CLAUDE.md bootstrap instruction (claude-code only) ────────────

export interface ClaudeMdCheckResult {
  present: boolean;
  path: string | null;
}

/**
 * Pass when EITHER the project-scoped `${cwd}/CLAUDE.md` or the user-level
 * `~/.claude/CLAUDE.md` contains the bootstrap marker — Claude Code loads
 * both. Checks cwd first (the convention docs/claude-code.md documents and
 * what `flair init` tells users to edit).
 */
export function checkClaudeMdBootstrap(cwd: string, homeDir: string): ClaudeMdCheckResult {
  const cwdPath = join(cwd, "CLAUDE.md");
  const cwdContent = readTextFile(cwdPath);
  if (cwdContent && cwdContent.includes(CLAUDE_MD_BOOTSTRAP_MARKER)) {
    return { present: true, path: cwdPath };
  }

  const homePath = join(homeDir, ".claude", "CLAUDE.md");
  const homeContent = readTextFile(homePath);
  if (homeContent && homeContent.includes(CLAUDE_MD_BOOTSTRAP_MARKER)) {
    return { present: true, path: homePath };
  }

  return { present: false, path: null };
}

/**
 * Append the bootstrap instruction to `${cwd}/CLAUDE.md` (creating it if
 * absent). Idempotent — safe to call twice; a second call is a no-op that
 * still reports ok:true.
 *
 * NOT a version writer (flair#1778 2c-i-a3): it writes a CLAUDE.md prose line,
 * not a wiring entry — the block carries no `<pkg>@<spec>`, so there is no pin
 * to lower and nothing for the guard to decide.
 */
export function fixClaudeMdBootstrap(cwd: string): { ok: boolean; path: string; message: string } {
  const path = join(cwd, "CLAUDE.md");
  try {
    const existing = readTextFile(path) ?? "";
    if (existing.includes(CLAUDE_MD_BOOTSTRAP_MARKER)) {
      return { ok: true, path, message: `already present in ${path}` };
    }
    const separator = existing.length === 0 ? "" : existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    const block = `${separator}## Flair memory\n\n${CLAUDE_MD_BOOTSTRAP_LINE}\n`;
    writeFileSync(path, existing + block);
    return { ok: true, path, message: `added bootstrap instruction to ${path}` };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, path, message: `could not write ${path}: ${reason}` };
  }
}

// ── check 4: SessionStart hook (claude-code settings.json; Codex hooks.json)

export interface SessionStartHookCheckResult {
  present: boolean;
  path: string;
  /** The registered command, when one was found. Additive since #1007 — the
   *  hook's PRESENCE was never the problem; whether the command it names can
   *  still execute is, and answering that needs the command itself. */
  command?: string;
  /** How many hook commands carry the marker; `command` is the first
   *  (flair#2291). Set when `present`. */
  matches?: number;
}

/**
 * Pass when the harness settings file exists, parses as JSON, and ANY hook
 * command anywhere under hooks.SessionStart[*].hooks[*].command contains the
 * flair-session-start marker (see docs/mcp-clients.md for the exact shape).
 * `settingsPath` defaults to ~/.claude/settings.json; pass the Codex
 * `~/.codex/hooks.json` path (or any other hookSettingsPath) for that harness.
 */
export function checkSessionStartHook(homeDir: string, settingsPath?: string): SessionStartHookCheckResult {
  const path = settingsPath ?? join(homeDir, ".claude", "settings.json");
  const raw = readTextFile(path);
  if (!raw || !raw.trim()) return { present: false, path };
  try {
    const config = JSON.parse(raw);
    const groups = config?.hooks?.SessionStart;
    if (!Array.isArray(groups)) return { present: false, path };
    let command: string | undefined;
    let matches = 0;
    for (const group of groups) {
      const hooks = group?.hooks;
      if (!Array.isArray(hooks)) continue;
      for (const hook of hooks) {
        if (typeof hook?.command === "string" && hook.command.includes(SESSION_START_HOOK_MARKER)) {
          matches++;
          command ??= hook.command;
        }
      }
    }
    return command === undefined ? { present: false, path } : { present: true, path, command, matches };
  } catch {
    return { present: false, path };
  }
}

// ── flair-mcp presence by WIRING, not global install (flair#1208) ───────────
//
// flair-mcp is zero-install via npx by design (#1168): a correctly-wired
// machine invokes it as `npx -y -p @tpsdev-ai/flair-mcp` and NEVER installs it
// globally, so `flair upgrade`'s global bin/lib probe finds nothing and
// mis-reports it "not detected." Its real "installed version" is the pin its
// wiring carries — the mcpServerSpec() written into a client's MCP config
// (pinned since #1135). Detect it there instead.

export type FlairAdapterPackage = "flair-mcp" | "flair-client";

export interface FlairPackagePin {
  package: FlairAdapterPackage;
  /** Declared version with range prefixes stripped (`^0.17.0` → `0.17.0`). */
  version: string;
}

/**
 * Every `@tpsdev-ai/flair-mcp` / `@tpsdev-ai/flair-client` pin in a wiring
 * string or package.json.
 *
 * flair#1778 slice 2c-i-a1: a THIN ADAPTER over the interim `WiringSpec` model
 * (`./lib/wiring-spec.js`). For a concrete `version` token the result is
 * byte-identical to before; for `range-or-tag` / `unsupported` / `malformed`
 * the spec is now returned as its RAW token (PRESENT, not comparable) instead
 * of being dropped as `null`/absent. `none` (unpinned) still contributes
 * nothing. Callers that have migrated read `WiringSpec` directly.
 *
 * flair#1383: doctor must read the actual installed pins, not infer age
 * from "pin !== CLI version".
 */
export function extractFlairPackagePins(text: string): FlairPackagePin[] {
  if (typeof text !== "string") return [];
  const found: Array<{ at: number; pin: FlairPackagePin }> = [];
  const seen = new Set<string>();
  for (const pkg of ["flair-mcp", "flair-client"] as const) {
    for (const spec of decodeWiringSpecs(text, `@tpsdev-ai/${pkg}`)) {
      const version = wiringPinString(spec);
      if (version === null) continue;
      const key = `${pkg}@${version}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Preserve the ORDER pins appear in the text (the old extractor's
      // match-position order), not the order packages are enumerated.
      const at = text.indexOf(spec.raw);
      found.push({ at: at < 0 ? Number.MAX_SAFE_INTEGER : at, pin: { package: pkg, version } });
    }
  }
  found.sort((a, b) => a.at - b.at);
  return found.map((f) => f.pin);
}

/**
 * Extract the `@tpsdev-ai/flair-mcp` spec from any wiring string — a client MCP
 * `args` array, a Codex TOML args line, or a SessionStart hook command. A
 * concrete version returns its version; a range/tag/unsupported/malformed spec
 * returns its RAW token (present-not-comparable); a bare/unpinned spec returns
 * null.
 */
export function extractFlairMcpPin(text: string): string | null {
  return extractFlairPackagePins(text).find((p) => p.package === "flair-mcp")?.version ?? null;
}

/**
 * flair-mcp's presence resolved from its actual wiring rather than a global
 * install probe (flair#1208).
 *
 * `wired` is true when a Flair SessionStart hook OR any known client's MCP
 * config references the flair-mcp package. `pinnedVersion` is the concrete
 * version pinned in that wiring, or null when the only wiring found is unpinned
 * (a bare npx spec / a pre-#1143 SessionStart hook).
 *
 * Client MCP pins win over the SessionStart hook pin. `flair upgrade`
 * refreshes both (flair#1485); a stale hook pin must still not shadow a
 * just-refreshed client pin and keep flair-mcp marked outdated (flair#1143).
 * The hook still establishes `wired` and contributes a pin only when no
 * client config carries one.
 *
 * Iterates the SAME client registry (ALL_CLIENTS) and per-client config paths
 * (clientConfigPath) that wiring uses, so a client added to the registry is
 * scanned here automatically — no second list to keep in step.
 */
export interface FlairMcpWiring {
  wired: boolean;
  pinnedVersion: string | null;
}

export function detectWiredFlairMcp(homeDir: string): FlairMcpWiring {
  let wired = false;
  // flair#1778 slice 2c-i-a1: decode EVERY wired entry into its own WiringSpec
  // — one per entry, never collapsing to the first. A bare/unpinned entry still
  // establishes `wired` (today's outcome) but contributes no spec.
  const specs: WiringSpec[] = [];

  // The package name only ever appears in a Flair MCP wiring block, so its
  // presence in a config's text is a reliable "flair-mcp is wired here" signal.
  const note = (text: string | null | undefined): void => {
    if (!text || !text.includes(FLAIR_MCP_PACKAGE)) return;
    wired = true;
    for (const spec of decodeWiringSpecs(text, FLAIR_MCP_PACKAGE)) {
      if (spec.token.kind !== "none") specs.push(spec);
    }
  };

  // 1. Every known client's MCP config — a wired flair block carries the spec.
  //    Scanned first so a client pin wins (see module note above).
  for (const client of ALL_CLIENTS) {
    const configPath = withHome(homeDir, () => clientConfigPath(client.id));
    note(readTextFile(configPath));
  }

  // 2. SessionStart hooks (claude-code settings.json + Codex hooks.json).
  //    Establish wiring; may carry a pin, but NEVER override a client pin
  //    already taken above — `note()` only sets pinnedVersion when it is still
  //    unset, so THIS ORDERING IS THE PRECEDENCE RULE, not decoration. The
  //    Codex path is additive (flair#1148); it must not reorder these two steps.
  //    Paths match hookSettingsPath in src/hook-install.ts — listed here to
  //    avoid a cycle (hook-install already imports this module).
  for (const hookPath of [
    join(homeDir, ".claude", "settings.json"),
    join(homeDir, ".codex", "hooks.json"),
  ]) {
    const hook = checkSessionStartHook(homeDir, hookPath);
    if (hook.present && isFlairHookCommand(hook.command ?? "")) note(hook.command);
  }

  // A concrete version wins (today's precedence, over the SAME ordered entry
  // list); otherwise a present-not-comparable spec is reported as its raw token
  // rather than dropped as absent. A bare entry alone leaves `pinnedVersion`
  // null — unchanged.
  const firstVersion = specs.find((s) => s.token.kind === "version");
  const pinnedVersion: string | null = firstVersion
    ? firstVersion.token.value
    : specs.length > 0
      ? wiringPinString(specs[0]!)
      : null;

  return { wired, pinnedVersion };
}

/** The `@tpsdev-ai/flair-mcp` version pinned in a client's MCP config, or null
 *  when the client is unwired or wired unpinned. */
export function readClientMcpPin(clientId: ClientId, homeDir: string): string | null {
  const configPath = withHome(homeDir, () => clientConfigPath(clientId));
  return extractFlairMcpPin(readTextFile(configPath) ?? "");
}

export interface SessionStartHookPinSkew {
  /** A Flair SessionStart hook is present for this harness. */
  hookWired: boolean;
  /** Version pinned in the hook command (null if unpinned / absent). */
  hookPin: string | null;
  /** Version pinned in this harness's own MCP client block (null if unwired
   *  / unpinned). */
  clientPin: string | null;
  /** Both pins are concrete AND differ — the hook launches a different
   *  flair-mcp than the MCP client does (flair#1516). */
  skewed: boolean;
}

/**
 * Compare a harness's SessionStart hook pin against its MCP client pin.
 *
 * `flair init`/`flair upgrade`/`flair hook install` keep both on the same
 * @version. A skew means an upgrade moved the client block forward but left
 * the hook behind (flair#1516) — so every session silently launches the OLD
 * adapter while the client block advertises the new one. `flair doctor` used
 * to report such a hook as wired "and still runs" without ever comparing the
 * two pins.
 *
 * Only a concrete-vs-concrete difference is a skew: an unpinned hook (pre-
 * #1143) or a missing pin on either side is "nothing to compare", never a
 * false skew.
 */
export function checkSessionStartHookPinSkew(homeDir: string, harness: "claude-code" | "codex"): SessionStartHookPinSkew {
  const hookPath = harness === "codex"
    ? join(homeDir, ".codex", "hooks.json")
    : join(homeDir, ".claude", "settings.json");
  const hook = checkSessionStartHook(homeDir, hookPath);
  const hookWired = hook.present && isFlairHookCommand(hook.command ?? "");
  const hookPin = hookWired ? extractFlairMcpPin(hook.command ?? "") : null;
  const clientPin = readClientMcpPin(harness, homeDir);
  return {
    hookWired,
    hookPin,
    clientPin,
    skewed: !!hookPin && !!clientPin && hookPin !== clientPin,
  };
}

/**
 * Merge-safe insert of a Flair SessionStart hook group into the harness
 * settings file (default ~/.claude/settings.json) — creates the file/array
 * if absent, preserves any other existing hooks/keys (read-parse-merge-write,
 * mirroring wireJsonMcp's merge safety in src/install/clients.ts; never a
 * blind overwrite). Dedupes: a no-op (ok:true) if a matching hook is already
 * present, so it's safe to call twice.
 */
export function fixSessionStartHook(homeDir: string, agentId: string | undefined, settingsPath?: string): { ok: boolean; path: string; message: string } {
  const path = settingsPath ?? join(homeDir, ".claude", "settings.json");
  if (!agentId) {
    return {
      ok: false,
      path,
      message: "no agent id known — pass --agent <id> (or set FLAIR_AGENT_ID) so doctor knows which agent to wire the hook to",
    };
  }
  if (!isHookCommandValueSafe(agentId)) {
    return {
      ok: false,
      path,
      message: `agent id '${agentId}' contains characters that cannot be safely written into a shell hook command (allowed: letters, digits, . _ : / -)`,
    };
  }
  // Parent creation stays OUTSIDE the primitive (flair#1778 2c-i-b): the
  // primitive needs the resolved parent to exist to observe an absent
  // destination. Everything from here is ONE critical section.
  try {
    mkdirSync(dirname(path), { recursive: true });
    let outcome: { ok: boolean; message: string } | null = null;
    const result = withConfigCriticalSection(
      path,
      (bytes) => {
        const read = parseSettingsBytes(bytes, path);
        if (read.parseError) {
          outcome = { ok: false, message: `could not write ${path}: ${jsonFailureReason(path, read.parseError)}` };
          return { hold: outcome.message };
        }
        const config: any = read.parsed ?? {};

        config.hooks = config.hooks && typeof config.hooks === "object" ? config.hooks : {};
        config.hooks.SessionStart = Array.isArray(config.hooks.SessionStart) ? config.hooks.SessionStart : [];

        const alreadyPresent = config.hooks.SessionStart.some(
          (group: any) =>
            Array.isArray(group?.hooks) &&
            group.hooks.some((h: any) => typeof h?.command === "string" && h.command.includes(SESSION_START_HOOK_MARKER)),
        );
        if (alreadyPresent) {
          outcome = { ok: true, message: `already present in ${path}` };
          return { noop: outcome.message };
        }

        // flair#1778 2c-i-a3: the ADD arm is a version-carrying write (the
        // command pins @tpsdev-ai/flair-mcp). Consult the ONE never-lower guard
        // with an ABSENT entry — on the IN-LOCK bytes, inside the critical
        // section — a healthy version still writes (pinned up to the running
        // CLI), an unreadable one refuses by name and creates nothing.
        const decision = decidePinWrite({
          pkg: FLAIR_MCP_PACKAGE,
          entry: `SessionStart hook in ${path}`,
          existingText: null,
          runningVersion: flairCliVersion(),
        });
        if (decision.action !== "write") {
          outcome = { ok: false, message: decision.line! };
          return { hold: outcome.message };
        }

        config.hooks.SessionStart.push({
          hooks: [
            {
              type: "command",
              command: buildSessionStartHookCommand(agentId, undefined, { harness: hookHarnessFromSettingsPath(path) }),
            },
          ],
        });

        return { write: encodeConfig(config) };
      },
      { backup: (bytes) => backupBytesTo(path, bytes) },
    );
    if (result.status === "written") {
      return { ok: true, path, message: `added SessionStart hook to ${path} (agent '${agentId}')` };
    }
    const settled = outcome as { ok: boolean; message: string } | null;
    if (settled) return { ok: settled.ok, path, message: settled.message };
    return { ok: false, path, message: result.message };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, path, message: `could not write ${path}: ${reason}` };
  }
}

// ── check 4b: does the registered hook command still execute? (flair#1007) ──
//
// Presence was never the problem. In the reported failure the settings entry
// was perfectly well-formed — what changed was the environment around it, and
// nothing checked that the command it names can still run. These three
// functions are that check, split so the decision logic stays hermetic:
//
//   probeSessionStartHookCommand — spawns the command (injectable runner)
//   classifyHookProbe            — pure: probe outcome -> verdict
//   upgradeSessionStartHookCommand — the ONE repair doctor is willing to make
//
// The probe runs the command with FLAIR_HOOK_PROBE=1, which
// packages/flair-mcp/src/session-start-hook.ts honours by printing its inert
// output and exiting immediately — no network, no presence write, no memory
// read. An adapter too old to know that variable still answers the only
// question being asked (it prints SOMETHING and exits 0), it just does a real
// bootstrap first, so the two short timeouts below bound that case too.
//
// The verdict keys off a property the adapter guarantees and a broken
// resolution cannot fake: the adapter ALWAYS writes a non-empty payload (at
// minimum its inert `{}`) and always exits 0. So "exit 0 with empty stdout" is
// precisely the signature of the silenced wrapper swallowing a command that
// never ran — which is why the wrapper does not make this failure less
// diagnosable, it makes it MORE so.

/** Bounded outcome of running a registered hook command once. */
export interface HookProbeOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the probe process could not be started at all. */
  spawnError: string | null;
  cleanupError?: string | null;
  outputOverflow?: boolean;
}

export type HookExecutionState = "runs" | "broken" | "unknown";

export interface HookProbeVerdict {
  execution: HookExecutionState;
  detail?: string;
}

/** Injectable so unit tests never spawn a shell. */
export type HookProbeRunner = (command: string, timeoutMs: number) => HookProbeOutcome;

/** Default probe budget. Generous: a cold `npx` may have to reach the registry
 *  before it can answer, and a slow answer must never be reported as a broken
 *  hook — that is what the "unknown" verdict is for. */
export const HOOK_PROBE_TIMEOUT_MS = 20_000;

/** Package-manager chatter that is never the reason a hook failed. The harness
 *  itself reports the FIRST stderr line, which on a modern npm is one of these
 *  — so doctor deliberately does better than repeating the symptom back. */
const NOISE_LINE_RE = /^(?:npm|yarn|pnpm|bun)\s+(?:notice|warn|info|http|verb)\b/i;

/** The most informative single line of a failed probe's output. */
export function evidenceLine(s: string, max = 200): string {
  const lines = (s || "").split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  const line = lines.find((l) => !NOISE_LINE_RE.test(l)) ?? lines[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const PROBE_GROUP_TERM_GRACE_MS = 200;
const PROBE_GROUP_KILL_GRACE_MS = 2_000;

const PROBE_PIN_MARGIN_S = 60;

export const HOOK_PROBE_MAX_OUTPUT_BYTES = 1024 * 1024;

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

function sleepUntil(deadline: number): void {
  for (let now = performance.now(); now < deadline; now = performance.now()) sleepMs(Math.min(5, deadline - now));
}

export type ProbeSignalSender = (pid: number, signal: NodeJS.Signals | 0) => void;
const sendSignal: ProbeSignalSender = (pid, signal) => {
  process.kill(pid, signal);
};

function signalTargetPresent(target: number, kill: ProbeSignalSender): boolean {
  try {
    kill(target, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function endProbeProcessGroup(
  pgid: number,
  pinPid: number | null,
  kill: ProbeSignalSender = sendSignal,
): string | null {
  const groupGone = (): boolean => !signalTargetPresent(-pgid, kill);
  const pinned = (): boolean => pinPid !== null && signalTargetPresent(pinPid, kill);
  const unconfirmed = (reason: string): string | null => (groupGone() ? null : reason);
  let signalError = "";
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      kill(-pgid, signal);
    } catch (err) {
      signalError = `; ${signal} failed: ${(err as NodeJS.ErrnoException).code ?? String(err)}`;
    }
  };
  if (!pinned()) return unconfirmed("its pin process was not present, so the group was not signalled");
  signalGroup("SIGTERM");
  sleepUntil(performance.now() + PROBE_GROUP_TERM_GRACE_MS);
  if (!pinned()) return unconfirmed(`its pin process exited before SIGKILL, so SIGKILL was not sent${signalError}`);
  signalGroup("SIGKILL");
  const deadline = performance.now() + PROBE_GROUP_KILL_GRACE_MS;
  while (!groupGone() && performance.now() < deadline) sleepMs(5);
  return unconfirmed(`the group was still present ${PROBE_GROUP_KILL_GRACE_MS} ms after SIGKILL${signalError}`);
}

function readPinPid(path: string): number | null {
  let fd = -1;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(32);
    const text = buf.toString("utf-8", 0, readSync(fd, buf, 0, buf.length, 0));
    if (!/^[1-9][0-9]{0,9}$/.test(text)) return null;
    const pid = Number(text);
    return pid > 1 && pid <= 0x7fffffff ? pid : null;
  } catch {
    return null;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

function readCappedOutput(fd: number): { text: string; overflow: boolean } {
  const buf = Buffer.alloc(HOOK_PROBE_MAX_OUTPUT_BYTES + 1);
  let total = 0;
  while (total < buf.length) {
    const n = readSync(fd, buf, total, buf.length - total, total);
    if (n === 0) break;
    total += n;
  }
  return {
    text: buf.toString("utf-8", 0, Math.min(total, HOOK_PROBE_MAX_OUTPUT_BYTES)),
    overflow: total > HOOK_PROBE_MAX_OUTPUT_BYTES,
  };
}

interface BunSyncSubprocess {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  exitedDueToTimeout: boolean;
}
interface BunRuntime {
  spawnSync(
    command: string[],
    options: {
      detached: boolean;
      stdin: Uint8Array;
      stdout: number;
      stderr: number;
      timeout: number;
      killSignal: string;
      env: NodeJS.ProcessEnv;
    },
  ): BunSyncSubprocess;
}
const bunRuntime = (globalThis as { Bun?: BunRuntime }).Bun;

interface ProbeSpawn {
  pid: number | null;
  exitCode: number | null;
  timedOut: boolean;
  spawnError: string | null;
}

// The pin must never sit at SIGTERM's default disposition: cleanup sends SIGKILL
// only while the pin answers signal 0, so a pin killed by the probe's own
// SIGTERM skips that SIGKILL. Ignoring the signals here, before the fork, lets
// the pin inherit them across fork and exec instead of racing to run its own
// `trap`; the command's shell gets the defaults back via `trap -` before its exec.
const PROBE_WRAPPER =
  `trap '' HUP INT QUIT TERM; ` +
  `( ( PATH="$PATH:/bin:/usr/bin"; exec sleep "$2" ) </dev/null >/dev/null 2>&1 & ` +
  `printf '%s' "$!" >"$1" ); ` +
  `trap - HUP INT QUIT TERM; exec /bin/sh -c "$3"`;

function spawnProbeBounded(
  command: string,
  timeoutMs: number,
  input: string,
  env: NodeJS.ProcessEnv,
  outFd: number,
  errFd: number,
  pinPath: string,
): ProbeSpawn {
  const pinSeconds = String(Math.ceil(timeoutMs / 1000) + PROBE_PIN_MARGIN_S);
  const wrapperPath = join(dirname(pinPath), "wrapper.sh");
  writeFileSync(wrapperPath, PROBE_WRAPPER, { mode: 0o600 });
  const args = [wrapperPath, pinPath, pinSeconds, command];
  if (bunRuntime) {
    try {
      const r = bunRuntime.spawnSync(["/bin/sh", ...args], {
        detached: true,
        stdin: Buffer.from(input),
        stdout: outFd,
        stderr: errFd,
        timeout: timeoutMs,
        killSignal: "SIGTERM",
        env,
      });
      return { pid: r.pid, exitCode: r.exitCode, timedOut: r.exitedDueToTimeout === true, spawnError: null };
    } catch (err: unknown) {
      return { pid: null, exitCode: null, timedOut: false, spawnError: err instanceof Error ? err.message : String(err) };
    }
  }
  const res = spawnSync("/bin/sh", args, {
    detached: true,
    stdio: ["pipe", outFd, errFd],
    input,
    timeout: timeoutMs,
    env,
  } as SpawnSyncOptions);
  const timedOut = (res as { signal?: string | null }).signal === "SIGTERM" && res.status === null;
  return {
    pid: typeof res.pid === "number" && res.pid > 1 ? res.pid : null,
    exitCode: res.status,
    timedOut,
    spawnError: res.error && !timedOut ? res.error.message : null,
  };
}

export interface ProbeRunOptions {
  input: string;
  env: NodeJS.ProcessEnv;
  kill?: ProbeSignalSender;
  tmpRoot?: string;
  openOutput?: (path: string) => number;
}

export function runProbeInOwnGroup(command: string, timeoutMs: number, opts: ProbeRunOptions): HookProbeOutcome {
  const { input, env } = opts;
  if (process.platform === "win32") {
    const res = spawnSync("/bin/sh", ["-c", command], { input, encoding: "utf-8", timeout: timeoutMs, env });
    const timedOut = (res as { signal?: string | null }).signal === "SIGTERM" && res.status === null;
    return { exitCode: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", timedOut, spawnError: res.error && !timedOut ? res.error.message : null };
  }
  const openOutput = opts.openOutput ?? ((path: string) => openSync(path, "w+"));
  const dir = mkdtempSync(join(opts.tmpRoot ?? tmpdir(), "flair-hook-probe-"));
  const fds: number[] = [];
  try {
    const outFd = openOutput(join(dir, "stdout"));
    fds.push(outFd);
    const errFd = openOutput(join(dir, "stderr"));
    fds.push(errFd);
    const pinPath = join(dir, "pin");
    const spawned = spawnProbeBounded(command, timeoutMs, input, env, outFd, errFd, pinPath);
    const cleanupError = spawned.pid === null ? null : endProbeProcessGroup(spawned.pid, readPinPid(pinPath), opts.kill);
    const out = readCappedOutput(outFd);
    const err = readCappedOutput(errFd);
    return {
      exitCode: spawned.exitCode,
      stdout: out.text,
      stderr: err.text,
      timedOut: spawned.timedOut,
      spawnError: spawned.spawnError,
      cleanupError,
      outputOverflow: out.overflow || err.overflow,
    };
  } finally {
    for (const fd of fds) {
      try {
        closeSync(fd);
      } catch {
      }
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
    }
  }
}

const defaultProbeRunner: HookProbeRunner = (command, timeoutMs) =>
  runProbeInOwnGroup(command, timeoutMs, {
    input: "",
    env: {
      ...process.env,
      // Tell a #1007-or-later adapter to answer without side effects.
      FLAIR_HOOK_PROBE: "1",
      // Bound an OLDER adapter, which will do a real bootstrap + presence
      // heartbeat because it has never heard of FLAIR_HOOK_PROBE.
      FLAIR_HOOK_TIMEOUT_MS: "1500",
      FLAIR_PRESENCE_TIMEOUT_MS: "500",
    },
  });

/**
 * Delivery probe (flair#1734): run the registered command so we can classify
 * SessionStart additionalContext. Must NOT set FLAIR_HOOK_PROBE — that path
 * prints inert `{}` and would make every status look undelivered.
 */
export function probeSessionStartHookDelivery(
  command: string,
  opts: { timeoutMs?: number; runner?: HookProbeRunner } = {},
): HookProbeOutcome {
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const runner = opts.runner ?? ((cmd, ms) =>
    runProbeInOwnGroup(cmd, ms, {
      input: "{}",
      env: {
        ...process.env,
        FLAIR_HOOK_PROBE: "0",
        FLAIR_HOOK_DELIVERY_PROBE: "1",
        FLAIR_HOOK_TIMEOUT_MS: "4000",
        FLAIR_PRESENCE_TIMEOUT_MS: "1",
      },
    }));
  try {
    return runner(command, timeoutMs);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, spawnError: reason };
  }
}

/**
 * Run a registered hook command once, bounded, with probe-mode env set.
 * Only ever called for commands isFlairHookCommand() recognises — doctor does
 * not execute a stranger's hook to find out what it does.
 */
export function probeSessionStartHookCommand(
  command: string,
  opts: { timeoutMs?: number; runner?: HookProbeRunner } = {},
): HookProbeOutcome {
  const timeoutMs = opts.timeoutMs ?? HOOK_PROBE_TIMEOUT_MS;
  const runner = opts.runner ?? defaultProbeRunner;
  try {
    return runner(command, timeoutMs);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, spawnError: reason };
  }
}

/** Pure: probe outcome -> verdict. See the section doc for why "exit 0, no
 *  output" is a definite failure rather than an ambiguous one. */
export function classifyHookProbe(outcome: HookProbeOutcome): HookProbeVerdict {
  if (outcome.cleanupError) {
    return { execution: "unknown", detail: `could not confirm the command's process group ended (${outcome.cleanupError})` };
  }
  if (outcome.outputOverflow) {
    return { execution: "unknown", detail: `the command's output exceeded the probe's ${HOOK_PROBE_MAX_OUTPUT_BYTES}-byte limit` };
  }
  if (outcome.timedOut) {
    return { execution: "unknown", detail: "the command did not answer in time" };
  }
  if (outcome.spawnError) {
    return { execution: "unknown", detail: `could not run the command (${outcome.spawnError})` };
  }
  if (outcome.exitCode !== 0) {
    const evidence = evidenceLine(outcome.stderr) || evidenceLine(outcome.stdout);
    return {
      execution: "broken",
      detail: evidence ? `exited ${outcome.exitCode}: ${evidence}` : `exited ${outcome.exitCode}`,
    };
  }
  if (!outcome.stdout.trim()) {
    return {
      execution: "broken",
      detail: "the command produced no output — the flair-session-start binary never ran",
    };
  }
  return { execution: "runs" };
}

/** What doctor knows about the registered hook, beyond "is it there". */
export interface SessionStartHookCommandReport {
  path: string;
  present: boolean;
  command?: string;
  /** Does this command invoke the Flair adapter (so probing/repair applies)? */
  ours: boolean;
  /** Does it absorb its own failures? */
  silenced: boolean;
  /** Is it the exact unwrapped shape Flair itself wrote before #1007, and so
   *  safe for `--fix` to rewrite in place? */
  upgradable: boolean;
  execution: HookExecutionState | null;
  detail?: string;
}

/**
 * Full report for the registered hook: presence (as before), plus whether its
 * command still executes and whether it would fail quietly if it stopped.
 * `probe` is injectable and defaults to the real bounded spawn; pass a stub
 * (or null via `{ probe: false }`) to keep a caller hermetic.
 */
export function inspectSessionStartHook(
  homeDir: string,
  opts: { probe?: HookProbeRunner | false; timeoutMs?: number; settingsPath?: string } = {},
): SessionStartHookCommandReport {
  const found = checkSessionStartHook(homeDir, opts.settingsPath);
  if (!found.present || !found.command) {
    return { path: found.path, present: false, ours: false, silenced: false, upgradable: false, execution: null };
  }
  const command = found.command;
  const ours = isFlairHookCommand(command);
  const silenced = hookCommandIsSilenced(command);
  const legacy = parseLegacySessionStartHookCommand(command);
  const upgradable = legacy !== null && isHookCommandValueSafe(legacy.agentId) &&
    (legacy.flairUrl === undefined || isHookCommandValueSafe(legacy.flairUrl));

  if (!ours || opts.probe === false) {
    return { path: found.path, present: true, command, ours, silenced, upgradable, execution: null };
  }

  const outcome = probeSessionStartHookCommand(command, {
    timeoutMs: opts.timeoutMs,
    runner: opts.probe || undefined,
  });
  const verdict = classifyHookProbe(outcome);
  return { path: found.path, present: true, command, ours, silenced, upgradable, execution: verdict.execution, detail: verdict.detail };
}

/**
 * Classify what a broken probe means for the operator, now that the shipped
 * config.yaml declares the @harperfast/oauth block (flair#1136).
 *
 * Two states share the same "broken" probe outcome:
 *
 *   not-yet-exercised — the hook is wired in its current (silenced) form
 *     but the adapter hasn't been fetched yet.  On a fresh install this is
 *     NORMAL: the npx cache is cold and no Claude Code session has run.
 *     Report as informational, never a warning, and never suggest reinstall.
 *
 *   genuinely-broken — the hook is in its legacy (unsilenced) form AND the
 *     probe failed.  The hook has been in place long enough that a cold cache
 *     is not the explanation.  This IS a failure: warn and name the actual
 *     state with a fitting remedy.
 *
 * Pure — no fs, no network, no spawn.  The caller (cli.ts) decides how to
 * render each readiness level.
 */
export type HookReadiness = "runs" | "not-yet-exercised" | "genuinely-broken" | "unverified" | "absent" | "custom";

export function classifyHookReadiness(report: SessionStartHookCommandReport): HookReadiness {
  if (!report.present) return "absent";
  if (!report.ours) return "custom";
  if (report.execution === "runs") return "runs";
  if (report.execution === "broken") {
    return report.silenced ? "not-yet-exercised" : "genuinely-broken";
  }
  return "unverified";
}

/**
 * Rewrite an existing Flair-authored hook command to the current canonical
 * form, in place, preserving the agent id and URL the entry already carries —
 * so this never needs --agent and never re-points a hook at a different agent.
 *
 * Deliberately narrow: it refuses unless the registered command is the EXACT
 * unwrapped string Flair used to write. A hook the user hand-wrote or pinned
 * is theirs; doctor reports on it and leaves it alone. And it never REMOVES a
 * hook — an unresolvable command is an environment that changed, not a
 * decision to un-wire ambient memory, and `flair hook uninstall` is the
 * command for that when the user does decide.
 */
export function upgradeSessionStartHookCommand(homeDir: string, settingsPath?: string): { ok: boolean; path: string; message: string; changed: boolean } {
  const path = settingsPath ?? join(homeDir, ".claude", "settings.json");
  // A pre-lock existence/emptiness probe: this repair writer never creates the
  // file or its parent, and must keep its exact "no <path> to update" line and
  // take no lock (and no backup) where there is no destination at all.
  const raw = readTextFile(path);
  if (!raw || !raw.trim()) return { ok: false, path, changed: false, message: `no ${path} to update` };
  try {
    let outcome: { ok: boolean; path: string; message: string; changed: boolean } | null = null;
    const result = withConfigCriticalSection(
      path,
      (bytes) => {
        const read = parseSettingsBytes(bytes, path);
        if (read.parseError) {
          outcome = { ok: false, path, changed: false, message: `could not update ${path}: ${jsonFailureReason(path, read.parseError)}` };
          return { hold: outcome.message };
        }
        const config: any = read.parsed ?? {};
        const groups = config?.hooks?.SessionStart;
        if (!Array.isArray(groups)) {
          outcome = { ok: false, path, changed: false, message: `no SessionStart hooks in ${path}` };
          return { hold: outcome.message };
        }

        for (const group of groups) {
          const hooks = group?.hooks;
          if (!Array.isArray(hooks)) continue;
          for (const hook of hooks) {
            if (typeof hook?.command !== "string" || !hook.command.includes(SESSION_START_HOOK_MARKER)) continue;
            const installer = parseInstallerHookForm(hook.command);
            const legacy = parseLegacySessionStartHookCommand(hook.command);
            const source = installer ?? legacy;
            if (!source) {
              outcome = { ok: false, path, changed: false, message: `the SessionStart hook in ${path} is not a command form doctor can rewrite (the installer form or the pre-#1007 bare form) — leaving it untouched` };
              return { hold: outcome.message };
            }
            if (!isHookCommandValueSafe(source.agentId)) {
              outcome = { ok: false, path, changed: false, message: unsafeAgentIdMessage(source.agentId) };
              return { hold: outcome.message };
            }
            if (source.flairUrl !== undefined && !isHookCommandValueSafe(source.flairUrl)) {
              outcome = { ok: false, path, changed: false, message: unsafeFlairUrlMessage(source.flairUrl) };
              return { hold: outcome.message };
            }
            // Validate the source before the idempotent return.
            if (installer && hookCommandIsSilenced(hook.command)) {
              outcome = { ok: true, path, changed: false, message: `SessionStart hook in ${path} is already current` };
              return { noop: outcome.message };
            }
            if (!legacy) {
              outcome = { ok: false, path, changed: false, message: `the SessionStart hook in ${path} is not in the bare legacy command form — leaving it untouched` };
              return { hold: outcome.message };
            }
            // flair#1778 2c-i-a3: the repair rewrites the entry to a version-
            // carrying command, so it consults the never-lower guard first — on
            // the IN-LOCK bytes, inside the critical section. A hold (AHEAD /
            // not comparable) or a refuse (unreadable running version) writes
            // nothing.
            const decision = decidePinWrite({
              pkg: FLAIR_MCP_PACKAGE,
              entry: `SessionStart hook in ${path}`,
              existingText: FLAIR_MCP_PACKAGE, // The matched legacy form is unpinned.
              runningVersion: flairCliVersion(),
            });
            if (decision.action !== "write") {
              outcome = { ok: false, path, changed: false, message: decision.line! };
              return { hold: outcome.message };
            }
            const next = buildSessionStartHookCommand(legacy.agentId, legacy.flairUrl, {
              harness: hookHarnessFromSettingsPath(path),
            });
            if (next === hook.command) {
              outcome = { ok: true, path, changed: false, message: `SessionStart hook in ${path} is already current` };
              return { noop: outcome.message };
            }
            hook.command = next;
            return { write: encodeConfig(config) };
          }
        }
        outcome = { ok: false, path, changed: false, message: `no Flair SessionStart hook found in ${path}` };
        return { hold: outcome.message };
      },
      { backupOnWrite: (bytes) => backupBytesTo(path, bytes) },
    );
    if (result.status === "written") {
      return { ok: true, path, changed: true, message: `rewrote the SessionStart hook in ${path} so a failure to resolve stays silent` };
    }
    const settled = outcome as { ok: boolean; path: string; message: string; changed: boolean } | null;
    if (settled) return settled;
    return { ok: false, path, changed: false, message: result.message };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, path, changed: false, message: `could not update ${path}: ${reason}` };
  }
}

// ── init integration: apply-or-report (flair#597) ──────────────────────────
//
// `flair init`'s claude-code wiring wrote the MCP server block into the
// client config but left the other two legs manual: the CLAUDE.md bootstrap
// line was only ever printed as a copy-paste hint, and the SessionStart hook
// wasn't mentioned by init at all. A field incident (2026-07-02 adopter
// retro) found real users with exactly those partial setups — MCP wired but
// no CLAUDE.md line, or no SessionStart hook — discovered only during an
// incident retrospective.
//
// These two functions are the shared "apply the fix, or (if skipped/failed)
// report exactly what's missing" logic `flair init` (src/cli.ts) calls for
// each leg, one call per leg, right after it wires the MCP block. Pure fs
// logic, parameterized by cwd/homeDir so it's unit-testable the same way as
// the rest of this module — no test ever touches the real environment.
//
// This mirrors init's existing MCP-block wiring shape: apply automatically
// by default (init already writes ~/.claude.json unprompted), with a
// --skip-<leg> flag as the opt-out — not doctor's TTY-gated confirmFix
// prompt, which is a different, appropriately heavier flow for "you already
// have a broken/partial setup, want me to fix it now" run after the fact.

export interface ApplyOrReportResult {
  /** True only when this call actually wrote a file (not "already present"). */
  applied: boolean;
  /** True when the leg ends in a good state — already present, or freshly fixed. */
  ok: boolean;
  /** Human-readable status line, e.g. for console.log. */
  message: string;
  /** Present only when skipped or the fix failed — exact copy-paste instructions. */
  hint?: string;
}

function indentLines(s: string): string {
  return s
    .split("\n")
    .map((l) => `     ${l}`)
    .join("\n");
}

/**
 * Apply-or-report for the CLAUDE.md bootstrap leg. Idempotent: a second call
 * after the line is present (whether from a prior call or already there)
 * reports ok:true, applied:false — safe to call on every `flair init`.
 */
export function applyOrReportClaudeMdBootstrap(cwd: string, homeDir: string, skip: boolean): ApplyOrReportResult {
  const existing = checkClaudeMdBootstrap(cwd, homeDir);
  if (existing.present) {
    return { applied: false, ok: true, message: `CLAUDE.md already has the bootstrap instruction (${existing.path})` };
  }

  const hint = `Add to your CLAUDE.md:\n${indentLines(CLAUDE_MD_BOOTSTRAP_LINE)}`;
  if (skip) {
    return { applied: false, ok: false, message: "CLAUDE.md bootstrap instruction skipped (--skip-claude-md)", hint };
  }

  const fix = fixClaudeMdBootstrap(cwd);
  return { applied: fix.ok, ok: fix.ok, message: fix.message, hint: fix.ok ? undefined : hint };
}

export function sessionStartHookHint(agentId: string, path: string): string {
  const snippet = {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: isHookCommandValueSafe(agentId)
                ? buildSessionStartHookCommand(agentId, undefined, { harness: hookHarnessFromSettingsPath(path) })
                : buildSessionStartHookCommand("me", undefined, { harness: hookHarnessFromSettingsPath(path) }),
            },
          ],
        },
      ],
    },
  };
  return `Add this to ${path}:\n${indentLines(JSON.stringify(snippet, null, 2))}`;
}

/**
 * Apply-or-report for the SessionStart hook leg. Idempotent: a second call
 * after the hook is present (whether from a prior call or already there)
 * reports ok:true, applied:false — safe to call on every `flair init`.
 */
export function applyOrReportSessionStartHook(
  homeDir: string,
  agentId: string,
  skip: boolean,
  settingsPath?: string,
): ApplyOrReportResult {
  const existing = checkSessionStartHook(homeDir, settingsPath);
  if (existing.present) {
    return { applied: false, ok: true, message: `SessionStart hook already wired in ${existing.path}` };
  }

  const hint = sessionStartHookHint(agentId, existing.path);
  if (skip) {
    return { applied: false, ok: false, message: "SessionStart hook skipped (--skip-hook)", hint };
  }

  const fix = fixSessionStartHook(homeDir, agentId, settingsPath ?? existing.path);
  return { applied: fix.ok, ok: fix.ok, message: fix.message, hint: fix.ok ? undefined : hint };
}

// ── check 5: per-agent iteration for verified-read sections (flair#722) ────
//
// `doctor`'s Fleet presence and Migrations sections need a signed (Ed25519)
// request to reveal server-verified fields (flairVersion/harperVersion,
// migration state) — previously that meant passing --agent explicitly, even
// though doctor already enumerates every key in ~/.flair/keys (the "Keys
// found: N agent(s)" line above). A real dogfood run found the #720
// halted-migration warning visible via `flair status --agent local` but
// invisible in the default `doctor` run the same user ran minutes later.
//
// These two functions are the pure decision logic for iterating and
// rendering per agent — no fs, no network, no crypto — so they're
// unit-testable the same way as the rest of this module. The actual signed
// fetches (which reuse authFetch/checkAgentRegistered, private to cli.ts)
// stay in src/cli.ts and call these to decide who to iterate and how a given
// agent's registration-gate outcome should render.

/**
 * Decide which agent ids the verified-read sections should iterate over.
 *   - `agentFlag` given -> exactly that one id (a plain filter — unchanged
 *     pre-#722 semantics: doctor still tries a single signed identity, it
 *     just doesn't widen to "every key"). Doesn't require the id to already
 *     have a key on disk; the registration gate reports "no local key" for
 *     that case rather than silently expanding the search.
 *   - no `agentFlag` -> every id in `keyAgentIds` (the ~/.flair/keys
 *     enumeration doctor's own "Keys found" check already did), sorted for
 *     deterministic, reproducible output across runs.
 */
export function planAgentIterations(keyAgentIds: string[], agentFlag: string | undefined): string[] {
  if (agentFlag) return [agentFlag];
  return [...keyAgentIds].sort();
}

// ── `doctor --fix` agent-id inference (flair#802b) ─────────────────────────
//
// `doctor` suggested `flair doctor --fix` to auto-wire an unconfigured MCP
// client, but running that exact command failed — "no agent id known — pass
// --agent <id>" — whenever the client had never been wired before (so there
// was no existing block to read an agent id from) and neither --agent nor
// FLAIR_AGENT_ID was set. The suggested fix didn't work as suggested. Two
// pure decisions fix that without adding any new network/crypto surface:
//
//   1. inferSoleAgentId — when exactly one locally-keyed agent exists (the
//      same keyAgentIds pool planAgentIterations already draws from, i.e.
//      doctor's own "Keys found" enumeration), --fix can use it without
//      being told: there's no other candidate it could mean. Two or more
//      keys, or zero, are genuinely ambiguous/unanswerable and still require
//      an explicit --agent (or registering one first) — this never guesses
//      in either of those cases.
//   2. fixCommandAgentHint — the *printed suggestion* (before --fix ever
//      runs) splices in a concrete `--agent <id>` so the command a user
//      copy-pastes actually works, using the first (sorted) known key id as
//      the example. Only relevant when the id isn't already resolvable some
//      other way (explicit --agent, FLAIR_AGENT_ID, or an id read off an
//      already-wired client) — the caller checks that before calling this.

/**
 * The one case `doctor --fix` can safely infer an agent id without being
 * told: exactly one locally-keyed agent. Zero keys (nothing to infer) or two
 * or more (genuinely ambiguous — which one?) both return undefined; the
 * caller must fall back to an explicit error telling the user what to do
 * (register one, or pass --agent).
 */
export function inferSoleAgentId(keyAgentIds: string[]): string | undefined {
  return keyAgentIds.length === 1 ? keyAgentIds[0] : undefined;
}

/**
 * Build the ` --agent <id>` fragment to splice into a suggested
 * `flair doctor --fix ...` command so the printed suggestion is actually
 * copy-pasteable rather than guaranteed to fail the moment nothing else
 * (explicit --agent, FLAIR_AGENT_ID, an already-wired client's agent id) can
 * supply one. Uses the first (sorted) known local key id as a concrete
 * example. Returns "" when no agent id is known at all — the caller should
 * tell the user to register one first rather than print a `--fix` suggestion
 * that has nothing to work with either way.
 */
export function fixCommandAgentHint(keyAgentIds: string[]): string {
  if (keyAgentIds.length === 0) return "";
  return ` --agent ${[...keyAgentIds].sort()[0]}`;
}

/** checkAgentRegistered's (src/cli.ts) result states — duplicated here as a
 *  type only (no import) to keep this module network/crypto-free.
 *
 *  "key-unreadable" (flair#1023) is deliberately its own member rather than a
 *  flavour of "unreachable": the two have opposite locations (their disk vs
 *  the network), opposite remedies, and — because signing precedes the
 *  request — are never ambiguous at the point they are raised. */
export type AgentGateState = "registered" | "not-registered" | "unreachable" | "no-key" | "key-unreadable";

/** Why verifySemanticSearch (src/cli.ts) returned `skipped` — duplicated here
 *  as a type only (no import), same convention as AgentGateState. */
export type SemanticSkipReason = "no-agent" | "no-key" | "key-load" | "probe-failed";

/**
 * The remedy line to print under doctor's "Embeddings: not verified" warning,
 * or null when no remedy applies (flair#1023 requirement 4).
 *
 * doctor used to print "Pass --agent <id> ..." for EVERY skip reason. That
 * sentence only fixes the two cases where no agent identity was resolved. It
 * cannot fix a key that will not decode — following it produces the identical
 * error — and it cannot fix an HTTP failure from the probe itself. Printing a
 * remedy that provably will not change the outcome spends the operator's time
 * and is worse than printing nothing, so those cases now print nothing.
 */
export function embeddingsSkipRemedy(reason: SemanticSkipReason): string | null {
  switch (reason) {
    case "no-agent":
    case "no-key":
      return "Pass --agent <id> (or set FLAIR_AGENT_ID) so doctor can run a real semantic round-trip.";
    case "key-load":
    case "probe-failed":
      return null;
  }
}

/** AgentGateState minus "unreachable", for the parts of the surface (like
 *  classifyKeyFile below) that only ever see it once instance reachability
 *  is already settled — a caller that has confirmed the instance IS
 *  reachable never has "unreachable" left to hand back here. */
export type PruneRegistrationState = "registered" | "not-registered" | "no-key";

export interface AgentGateFinding {
  icon: "warn" | "error";
  message: string;
  fixHint?: string;
  /** Whether this finding counts toward doctor's found/fixed/remaining
   *  summary (flair#721). True only for the actionable "not-registered"
   *  state — fixable either by registering (`flair agent add <id>`) or, if
   *  the key is a stale/leftover test artifact instead, by removing it
   *  (`flair keys prune`, flair#734) — a transient or missing-key finding is
   *  surfaced but not counted, matching how doctor already treats "could not
   *  verify agent registration" elsewhere (Client integration section) — no
   *  --fix action exists for either non-issue case. */
  isIssue: boolean;
}

/**
 * What the run has already established about the instance, at the moment this
 * finding is rendered (flair#1023).
 *
 * `instanceReachable: true` means an earlier check in the SAME run got a
 * response — the state doctor is in whenever it reaches the agent gates at
 * all, since it only enumerates agents when Harper answered. Passing it makes
 * the contradiction in flair#1023 unrepresentable rather than merely fixed:
 * no arrangement of inputs can produce a message claiming the instance is
 * unreachable underneath a tick saying it responded.
 */
export interface RunReachability {
  instanceReachable?: boolean;
}

/**
 * Render decision for one agent's registration-gate outcome, ahead of a
 * verified-read section (Fleet presence / Migrations). Returns null when the
 * agent is registered — the caller should proceed with its actual signed
 * read for that agent. Otherwise returns the finding to print for THAT
 * agent's subsection; the caller must still move on to the next agent
 * (failure isolation, flair#722) rather than aborting the whole section.
 */
export function describeAgentGateFinding(
  agentId: string,
  state: AgentGateState,
  detail?: string,
  reachability?: RunReachability,
): AgentGateFinding | null {
  // Self-inconsistency guard. "unreachable" is a legitimate state — a bare
  // 500, a timeout — but it must never be ASSERTED after this run has already
  // watched the instance answer. When it is, report the honest thing: the
  // check failed, and we know it was not connectivity.
  if (state === "unreachable" && reachability?.instanceReachable === true) {
    // Strip the caller's own "instance unreachable:" prefix before quoting the
    // detail — that prefix IS the claim being disclaimed, and leaving it in
    // would reassert it in the same sentence that denies it.
    const raw = detail?.replace(/^instance unreachable:\s*/i, "").trim();
    return {
      icon: "warn",
      message:
        `could not verify agent '${agentId}' registration — the instance responded to this run, ` +
        `so this is not a connectivity problem${raw ? ` (${raw})` : ""}`,
      isIssue: false,
    };
  }
  switch (state) {
    case "registered":
      return null;
    case "key-unreadable":
      return {
        icon: "warn",
        // Names the file and the operation. No cause is invented and no fix
        // hint is offered: the failure classes that land here (a corrupt key,
        // a file that is not an agent key at all) have different remedies and
        // we cannot tell them apart from the bytes. A remedy we cannot stand
        // behind is the flair#1023 defect, not a fix for it.
        message: `could not verify agent '${agentId}' registration — ${detail ?? "its signing key could not be loaded"}`,
        isIssue: false,
      };
    case "no-key":
      return {
        icon: "warn",
        message: `no local key for '${agentId}' — skipping${detail ? ` (${detail})` : ""}`,
        isIssue: false,
      };
    case "not-registered":
      return {
        icon: "error",
        message: `agent '${agentId}' has a local key but is NOT registered on this Flair instance`,
        // Two ways out, both actionable — register it if it should exist, or
        // (flair#734) clean it up if it's a stale/leftover key. `flair keys
        // prune` never touches a key that IS registered, so it's always a
        // safe suggestion here even when the right fix is actually `agent add`.
        fixHint: `flair agent add ${agentId} (if it should be registered) — or flair keys prune (if it's a stale/leftover key)`,
        isIssue: true,
      };
    case "unreachable":
      return {
        icon: "warn",
        message: `could not verify agent '${agentId}' registration${detail ? ` (${detail})` : ""}`,
        isIssue: false,
      };
  }
}

// ── check 6: `flair keys prune` classification (flair#734) ─────────────────
//
// Follow-up to #731's doctor agent-iteration, which made previously-invisible
// stale keys visible (each renders as a "not registered" gate finding, check
// 5 above) but shipped no command to act on it — every doctor run just
// re-reported the same noise. `flair keys prune` (src/cli.ts) walks the key
// dir and moves anything it can positively classify as prunable into
// `<keysDir>/.pruned/<date>/` — never deletes. The network-dependent half
// (is this agentId actually registered?) reuses checkAgentRegistered
// (src/cli.ts), the exact same signed GET /Agent/:id check 5's gate uses.
// This module only owns the PURE decision — given a file's seed-validity and
// (if checked) registration state, what class is it and why — plus two
// path/naming helpers pure enough to live here (no crypto, no network).

/** Name of the archive subdirectory prune moves prunable files into —
 *  `<keysDir>/.pruned/<date>/`. Also the one directory name the scanner
 *  itself must skip when walking the key dir (never re-classify prune's own
 *  archive as a candidate). */
export const PRUNED_DIR_NAME = ".pruned";

/** `YYYY-MM-DD`, UTC — the `<date>` component of the archive path. UTC (not
 *  local time) so a single prune run always lands in exactly one date
 *  bucket regardless of the host's timezone. */
export function pruneDateStamp(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Pick a collision-free destination filename for a move into an archive
 * directory that may already hold a file of the same name (e.g. two prune
 * runs on the same UTC day). Preserves the original name whenever possible;
 * on collision appends `.2`, `.3`, ... until free. Pure — the caller supplies
 * the set of names already present (or about to be present, within the same
 * run) at the destination; no fs access happens here.
 */
export function resolveCollisionSafeName(existingNames: Iterable<string>, filename: string): string {
  const existing = existingNames instanceof Set ? existingNames : new Set(existingNames);
  if (!existing.has(filename)) return filename;
  let n = 2;
  while (existing.has(`${filename}.${n}`)) n++;
  return `${filename}.${n}`;
}

export type KeyPruneClass = "keep" | "stale" | "invalid" | "orphan-candidate" | "orphan-seed" | "unidentified" | "ignored";

/** An unparseable keystore blob may be a live federation key (flair#1026). */
const UNIDENTIFIED_SEED_REASON =
  "not a parseable Ed25519 private key seed — may be a keystore blob or another format; " +
  "left in place, inspect it before removing anything (flair#1026)";

export interface KeyPruneDecision {
  class: KeyPruneClass;
  /** Human-readable reason — rendered next to the filename in prune's report. */
  reason: string;
}

/**
 * Classify one `.key` file given whether its seed parsed (`seedValid`) and,
 * if it did, the registration-gate result checkAgentRegistered (src/cli.ts)
 * returned for it — the SAME check doctor's "not registered" finding above
 * is built from. Pure — no fs/crypto/network; the caller (classifyKeysDir,
 * src/cli.ts) does the actual file read, seed parse, and signed registration
 * check, and only calls this to decide what the result means.
 *
 * `registration` is ignored (pass null) when `seedValid` is false — an
 * unparseable seed can't be signed with, so it was never checked against the
 * instance, regardless of what agentId its filename implies.
 *
 * Deliberately has no case for "unreachable": classifyKeysDir aborts the
 * WHOLE run before classifying anything once the instance is confirmed
 * unreachable (never classify offline) — this function is only ever called
 * once that's already been ruled out.
 */
export function classifyKeyFile(
  agentId: string,
  seedValid: boolean,
  registration: { state: PruneRegistrationState; detail?: string } | null,
  baseUrl: string,
): KeyPruneDecision {
  if (!seedValid) {
    // NOT "invalid", and therefore NOT prunable — see UNIDENTIFIED_SEED_REASON.
    return { class: "unidentified", reason: UNIDENTIFIED_SEED_REASON };
  }
  if (registration?.state === "registered") {
    return { class: "keep", reason: `agent '${agentId}' is registered on ${baseUrl} — never pruned` };
  }
  // "not-registered", "no-key", or (defensively) no registration result at
  // all — every one of those means we could not confirm this agent is
  // registered, so it's prunable. "no-key" is not expected in practice here
  // (the file we just parsed a valid seed FROM is itself the key
  // checkAgentRegistered would sign with), but is handled the same way
  // rather than left as an unclassified gap.
  return {
    class: "stale",
    reason: `agent '${agentId}' is not registered on ${baseUrl}${registration?.detail ? ` (${registration.detail})` : ""}`,
  };
}

/** Report node-shaped seeds using rows bound by HTTP/ops Instance id; never authorize removal. */
export function classifyNodeKeySeed(
  id: string,
  instanceIds: readonly string[] | null,
  baseUrl: string,
  agentIds: readonly string[] | null = null,
  unreadableReason?: string,
): KeyPruneDecision {
  if (instanceIds === null || agentIds === null) {
    return {
      class: "unidentified",
      reason: `${instanceIds === null ? "Instance" : "Agent"} reference check unavailable${unreadableReason ? ` (${unreadableReason})` : ""}; node-shaped seed left in place`,
    };
  }
  if (agentIds.includes(id)) {
    return { class: "unidentified", reason: `id '${id}' is registered in the Agent table on ${baseUrl} (HTTP/ops Instance id matched); left in place` };
  }
  if (instanceIds.includes(id)) {
    return { class: "keep", reason: `id '${id}' is named by the Instance row on ${baseUrl} (HTTP/ops Instance id matched); kept` };
  }
  return {
    class: "orphan-candidate",
    reason: `id '${id}' is absent from the Instance and Agent tables on ${baseUrl} (HTTP/ops Instance id matched); ownership cannot be proven; not removed (see #2200)`,
  };
}

/** Unauthenticated sidecar metadata for reporting. */
export interface SeedOwnerProof {
  /** The seed's ownership sidecar, as read (absent / unreadable / malformed / ok). */
  owner: SeedOwnerRead;
  /** Absolute path of the seed file. */
  keyPath: string;
  /** Absolute path of the ownership sidecar. */
  ownerPath: string;
  /** The data directory of the TARGETED instance, or null when it could not be established. */
  targetDataDir: string | null;
}

/** Sidecars are unauthenticated metadata; node-shaped candidates stay unidentified. */
export function classifyOwnedNodeSeed(
  id: string,
  instanceIds: readonly string[] | null,
  baseUrl: string,
  agentIds: readonly string[] | null,
  proof: SeedOwnerProof,
  unreadableReason?: string,
): KeyPruneDecision {
  const decision = classifyNodeKeySeed(id, instanceIds, baseUrl, agentIds, unreadableReason);
  if (decision.class !== "orphan-candidate") return decision;

  const { owner, keyPath, ownerPath, targetDataDir } = proof;
  const base = `id '${id}' is absent from the Instance and Agent tables on ${baseUrl} (HTTP/ops Instance id matched)`;
  const leftInPlace = `${keyPath} is left in place`;

  if (owner.state === "absent") {
    return {
      class: "unidentified",
      reason: `${base}; no owner record at ${ownerPath} — ownership cannot be proven; ${leftInPlace}. `
        + `Remedy: if no instance uses it, remove the seed manually.`,
    };
  }
  if (owner.state === "unreadable") {
    return {
      class: "unidentified",
      reason: `${base}; the owner record at ${ownerPath} could not be read (${owner.reason}) — ownership cannot be proven; ${leftInPlace}. `
        + `Remedy: check all instances before manual cleanup.`,
    };
  }
  if (owner.state === "malformed") {
    return {
      class: "unidentified",
      reason: `${base}; the owner record at ${ownerPath} is malformed (${owner.reason}) — ownership cannot be proven; ${leftInPlace}. `
        + `Remedy: check all instances before manual cleanup.`,
    };
  }
  if (owner.instanceId !== id) {
    return {
      class: "unidentified",
      reason: `${base}; the owner record at ${ownerPath} names instance '${owner.instanceId}', not the seed '${id}' — the record does not belong to this seed; ${leftInPlace}.`,
    };
  }
  if (targetDataDir === null) {
    return {
      class: "unidentified",
      reason: `${base}; the owner record at ${ownerPath} names instance '${owner.instanceId}' (data directory ${owner.dataDir}), but the targeted instance's data directory could not be established, so ownership cannot be proven; ${leftInPlace}. `
        + `Remedy: check all instances before manual cleanup.`,
    };
  }
  if (owner.dataDir !== targetDataDir) {
    return {
      class: "unidentified",
      reason: `${base}; the owner record at ${ownerPath} names instance '${owner.instanceId}' (data directory ${owner.dataDir}), not the targeted instance (data directory ${targetDataDir}); ${leftInPlace}.`,
    };
  }
  return {
    class: "unidentified",
    reason: `${base}; the owner record at ${ownerPath} is unauthenticated; file type and ownership cannot be proven; ${leftInPlace}.`,
  };
}

export function orphanInstanceSeedAdvisory(input: {
  nodeKeyIds: readonly string[];
  instanceIds: readonly string[] | null;
  agentIds?: readonly string[] | null;
  unreadableReason?: string;
  keysDir: string;
  baseUrl: string;
}): string | null {
  const { nodeKeyIds, instanceIds, agentIds, keysDir, baseUrl } = input;
  if (nodeKeyIds.length === 0) return null;
  if (instanceIds === null || agentIds == null) {
    return `${instanceIds === null ? "Instance" : "Agent"} reference check unavailable (${input.unreadableReason ?? "read unavailable"}); node-shaped seeds in ${keysDir} remain unidentified`;
  }
  const candidates = nodeKeyIds.filter((id) => classifyNodeKeySeed(id, instanceIds, baseUrl, agentIds).class === "orphan-candidate").length;
  if (candidates === 0) return null;
  return `${candidates} orphan candidate(s) in ${keysDir}, absent from the Instance and Agent tables on ${baseUrl} (HTTP/ops Instance id matched); ownership cannot be proven; not removed (see #2200)`;
}

/**
 * Resolve the agent id `doctor --fix` should wire a connector as, or undefined
 * when none can be safely determined. A node-scoped federation id is NEVER
 * returned regardless of source (flair#1193): it cannot sign, so wiring it
 * yields a connector that authenticates as a phantom unregistered node and
 * fails every read/write. When this returns undefined the caller MUST refuse
 * and tell the user to create/register an agent — never fall back to a node id.
 *
 * `keyAgentIds` is expected to already be node-free (its producer partitions
 * node keys out at enumeration), so `inferSoleAgentId` never sees one; the
 * explicit `isNodeKeyId` guard additionally covers `optsAgent` / `envAgentId` /
 * `anyKnownAgentId`, since a prior buggy run may have poisoned a wired block
 * with a node id that would otherwise be read back and re-propagated.
 */
export function resolveFixAgentId(args: {
  optsAgent?: string;
  envAgentId?: string;
  anyKnownAgentId?: string;
  keyAgentIds: string[];
  keysDir: string;
}): string | undefined {
  const { optsAgent, envAgentId, anyKnownAgentId, keyAgentIds, keysDir } = args;
  const candidate = optsAgent || envAgentId || anyKnownAgentId || inferSoleAgentId(keyAgentIds);
  if (candidate && isNodeKeyId(candidate, keysDir)) return undefined;
  return candidate;
}

/** A stored agent id outside the shared rule, as reported by `flair doctor`. */
export interface AgentIdRuleFinding {
  invalidIds: string[];
  message: string;
  fixHint: string;
}

/**
 * Report a stored Agent id that is outside the shared agent-ID rule
 * (flair#2359). `rows` is the Agent roster read from the instance. Returns null
 * when the roster's ids conform. PURE — it reports; nothing is rewritten.
 */
export function describeAgentIdRuleFinding(rows: Array<{ id?: unknown }>): AgentIdRuleFinding | null {
  const invalidIds = (Array.isArray(rows) ? rows : [])
    .filter((row) => row == null || !isValidAgentId(row.id))
    .map((row) => String(row?.id))
    .sort();
  if (invalidIds.length === 0) return null;
  return {
    invalidIds,
    message:
      `${invalidIds.length} stored agent id(s) are outside the agent-ID rule (${AGENT_ID_RULE}): ` +
      invalidIds.join(", "),
    fixHint:
      "after any needed data migration and registration with `flair agent add <new-id>`, " +
      "remove the old row with `flair agent remove <id>`, or remove it alone if stale — " +
      "`flair agent remove` also deletes the agent's Memory and Soul rows, but not the key files of an id outside the rule, so clean those up manually; " +
      "to maintain that agent's rows, run its own authenticated non-admin maintenance when the stored id " +
      "can authenticate (the signed TPS-Ed25519 header cannot carry a colon or whitespace); that run deletes " +
      "the agent's expired ephemeral Memory rows. For an id the header cannot represent, run fleet-wide " +
      "maintenance, which reaches that agent's rows and also expires and archives other agents' eligible rows — an " +
      "admin-scoped run needs an id that matches the rule",
  };
}

/** A stored Agent row with no home instance, as reported by `flair doctor` (flair#2433). */
export interface AgentHomeFinding {
  /** Every Agent row whose `originatorInstanceId` is null/absent, sorted. */
  homeLessIds: string[];
  /**
   * The home-less rows that carry no federation-sync provenance; the remedy may stamp them.
   */
  stampableIds: string[];
  /** The home-less rows that arrived through a federation merge — listed, never stamped. */
  syncIds: string[];
  /**
   * `info`: the instance has no single canonical id, so a null home is the local-origin
   * state. `advisory`: an id exists and the rows can be stamped. Neither counts as a
   * doctor issue.
   */
  severity: "info" | "advisory";
  /** Whether doctor counts this toward its issue total / exit code. */
  isIssue: boolean;
  message: string;
  fixHint: string | null;
}

/**
 * Report every stored Agent row with no home (flair#2433). `rows` is the Agent
 * roster read from the instance (each row's full record).
 *
 * The split is the remedy's contract: a row that carries sync provenance
 * (`_syncedFrom`/`_originatorInstanceId`, resources/Federation.ts's receiver
 * stamps) arrived through federation and is LISTED ONLY — stamping it would
 * forge its origin. `flair agent stamp-home --apply` stamps the local id on a
 * home-less row that carries no federation-sync provenance.
 *
 * PURE — it reports; nothing is rewritten.
 */
export function describeAgentHomeFinding(
  rows: Array<Record<string, unknown>>,
  identity: TargetInstanceIdentity,
): AgentHomeFinding | null {
  const plan = planAgentHomeStamps(rows, identity.kind === "one" ? identity.id : null);
  if (plan.homeLess.length === 0) return null;
  const base = {
    homeLessIds: plan.homeLess,
    stampableIds: plan.stampable,
    syncIds: plan.sync,
  };
  const listed = `${plan.homeLess.length} stored agent row(s) have no home instance (originatorInstanceId): ${plan.homeLess.join(", ")}`;
  if (identity.kind === "one") {
    return {
      ...base,
      severity: "advisory",
      isIssue: false,
      message:
        `${listed}; ${plan.stampable.length} can be stamped with this instance's id (${identity.id})` +
        (plan.sync.length > 0 ? `, ${plan.sync.length} arrived through federation and are listed only` : ""),
      fixHint: AGENT_HOME_STAMP_REMEDY,
    };
  }
  if (identity.kind === "multiple") {
    return {
      ...base,
      severity: "info",
      isIssue: false,
      message:
        `${listed}; this instance has ${identity.count} Instance rows, so no single canonical id; ` +
        "homes stay unset (the local-origin state) until it has one",
      fixHint: `keep one Instance row and delete the rest with: ${INSTANCE_ROW_PRUNE_REMEDY}`,
    };
  }
  return {
    ...base,
    severity: "info",
    isIssue: false,
    message:
      `${listed}; ` +
      (identity.kind === "none"
        ? "this instance has no Instance row yet, so homes stay unset (the local-origin state) until it has an identity"
        : "the Instance row could not be read, so no id was resolved"),
    fixHint: null,
  };
}
