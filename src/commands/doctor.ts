/**
 * doctor.ts — extracted from src/cli.ts (flair#1636, epic #1618).
 *
 * Pure move, ZERO behavior change: `flair doctor` plus its pure summary/exit helper (flair#721).
 * Shared cli-locals stay in cli.ts and are injected via bindCli() before
 * register(); this module never imports src/cli.ts. Top-level imports only
 * (no require(), #1653). Compiled strictly via tsconfig.check.src.json.
 */
import { Command } from "commander";
import { makeReadInstanceIds } from "./keys.js";
import { COMPONENT_ENV_FILENAME, MCP_ISSUER_KEY, PUBLIC_URL_KEY, describePublicUrlFinding, readEnvValue } from "../component-env.js";
import { readTargetMcpRedirectFinding, mcpOAuthEnabledFromComponentEnv } from "../lib/mcp-oauth-env.js";
import { AgentGateState, checkClaudeMdBootstrap, checkPiFlairWiring, checkContinuityCaptureHooks, piFixedFromReread, continuityWriteBlockers, describeAgentGateFinding, describeAgentHomeFinding, describeAgentIdRuleFinding, effectiveFlairUrl, embeddingsSkipRemedy, fixClaudeMdBootstrap, fixCommandAgentHint, fixContinuityCaptureHooks, fixSessionStartHook, inspectSessionStartHook, orphanInstanceSeedAdvisory, partitionKeyIds, planAgentIterations, readClientMcpBlock, resolveFixAgentId, resolveWireFlairUrl, upgradeSessionStartHookCommand } from "../doctor-client.js";
import { FleetPresenceRow, markStale, sortOldestVersionFirst } from "../fleet-presence.js";
import { hookSettingsPath, resolveHookAgentId } from "../hook-install.js";
import { ALL_CLIENTS, decideCodexPinOnly, decideJsonPinOnly, detectClients, type ClientId, wireAntigravity, wireClaudeCode, wireCodex, wireCursor, wireGemini, wirePi } from "../install/clients.js";
import { checkGlobalBinOnPath, resolveNpmGlobalPrefix } from "../install/global-bin-path.js";
import { adminPassSource, buildEd25519Auth, defaultAdminPassPath, defaultKeysDir, requestTarget, requestUrl, resolveAdminUser, resolveKeyPath, resolveLocalAdminPass } from "../lib/auth-resolve.js";
import { instanceOpsFetcher } from "../lib/instance-credential-send.js";
import { proveLocalHarperListener, type LocalInstancePairProof } from "../lib/local-instance-pair.js";
import { decideHttpListenerOwner, formatHolderCommand, HTTP_READINESS_DIAL, type ExpectedHttpOwnerPid } from "../lib/http-listener-owner.js";
import { readProcessCommandLineAbsolute, type ListenerSocket } from "../lib/listener-table.js";
import { AGENT_ID_RULE, isValidAgentId } from "../lib/agent-id-rule.js";
import { agentHomeEndpoint, readAgentHomeRows, resolveTargetInstanceIdentity } from "../lib/agent-home.js";
import { describeInstructionEventImpostors, readInstructionEventTables } from "../lib/instruction-event-doctor.js";
import { describeLiveSkillTombstones, readSkillTombstoneTables } from "../lib/skill-tombstone-doctor.js";
import { MQTT_CONFIGURATION_NOTE, mqttListenerSection, readInstanceConfiguration } from "../lib/mqtt-listener-doctor.js";
import { runThreadsDebugFix } from "../lib/threads-debug-doctor.js";
import { readAgentRoster } from "../lib/agent-roster.js";
import { flairConfigYamlCandidates, readPortFromYamlFile, resolveFlairConfigYaml } from "../lib/doctor-config-path.js";
import { collectFederationEnv, describeFederationDriverFinding, federationPeersConfigured, loadYamlDoc } from "../lib/doctor-federation-driver.js";
import { formatPeerReadError } from "../lib/peer-read-error.js";
import { plistCarriesInlineAdminPassword } from "../lib/launchd-management.js";
import { DOCTOR_CHECK_IDS, catalogIssueDelta, mcpRepinIcon, probeFlairHealth, renderCatalogDoctorLines, runDoctorChecks, type WorkerThreadsObservation } from "../lib/doctor-run.js";
import { describeEmbedGpuDoctorFinding } from "../lib/embed-gpu-doctor.js";
import { describeEmbeddingSpaceDoctorFinding } from "../lib/embedding-space-doctor.js";
import { adminPassDesyncFinding, detectPersistedAdminUser } from "../lib/init-admin-pass.js";
import { opsApiBindFinding } from "../lib/ops-api-bind.js";
import { httpBindListenerProofFinding } from "../lib/http-bind-proof.js";
import { parsePidFileValue } from "../lib/pidfile-value.js";
import { agentKeyPath, formatKeyModeFinding, keyModesUnsupported, KEY_MODES_UNSUPPORTED_MESSAGE, scanAgentKeyModes, scanKeyDir, sameKeyDir } from "../lib/key-dir.js";
import {
  instanceIdentityLines,
  probeInstanceIdentity,
} from "../lib/instance-identity-row.js";
import {
  describeFlairAgentAccountProblems,
  flairAgentAccountRemedy,
  readFlairAgentAccountProblems,
  type FlairAgentAccountProblem,
  type RoleOperation,
} from "../lib/flair-agent-role.js";
import { FLAIR_MCP_PACKAGE, flairCliVersion, mcpServerSpec, unpinnedSpecWarning } from "../lib/mcp-spec.js";
import { discriminateMcpOAuthDiscovery, reportMcpOAuthDiscovery, type McpOAuthDiscoverySeverity } from "../lib/mcp-enable.js";
import { mcpClientPinFindings, refreshOwnedPins, repinSessionStartHookGuarded, sessionStartHookPinFindings } from "../lib/owned-pins.js";
import * as render from "../render.js";
import { escapeTerminalText } from "../lib/terminal-text.js";
import { checkVersion, formatVersionNudge, probeInstanceVersion, FLAIR_PKG_NAME } from "../version-check.js";
import { resolveRegistryNotice } from "../lib/npm-registry.js";
import { formatServingTreeLine, formatTreeAssessmentLines, type TreeAssessment } from "../lib/tree-divergence.js";
import { rewriteFederationSchedulerRuntime, type RewriteFederationRuntimeResult } from "../federation/scheduler.js";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";

import { dirname, join, resolve } from "node:path";
import { resolveHome } from "../lib/home.js";

export async function fetchAndRenderMigrations(healthDetailUrl: string | URL, headers: Record<string, string>, indent: string): Promise<number> {
  let issues = 0;
  try {
    const migRes = await fetch(healthDetailUrl, { headers, signal: AbortSignal.timeout(5000) });
    if (!migRes.ok) {
      console.log(`${indent}${render.icons.warn} Could not fetch migration state (HTTP ${migRes.status})`);
      return issues;
    }
    const detail = (await migRes.json()) as { migrations?: { cyclePhase?: string; lastCycleError?: string | null; migrations?: Array<{ id: string; state: string; rowsDone: number; rowsRemaining: number; reason?: string }> } };
    const migBlock = detail?.migrations;
    if (!migBlock || !Array.isArray(migBlock.migrations) || migBlock.migrations.length === 0) {
      console.log(`${indent}${render.icons.info} No migrations registered on this instance`);
      return issues;
    }
    if (migBlock.cyclePhase === "pre-hash") {
      console.log(`${indent}${render.icons.info} Pre-flight integrity check in progress — migrations deferred until it completes`);
    }
    // flair#812: the boot trigger sets `scheduled` synchronously at
    // module load, so `idle` means resources/migration-boot.js never
    // loaded in the serving process — NO migration will ever run on
    // this instance, which is precisely the failure that went unnoticed
    // because a skipped cycle looked identical to a clean one.
    if (migBlock.cyclePhase === "idle") {
      console.log(`${indent}${render.icons.error} Migration boot cycle never fired on this instance — no migration will run until this is resolved. Check the instance log for [flair-migrations] and confirm the running build ships dist/resources/migration-boot.js.`);
      issues++;
    }
    if (migBlock.lastCycleError) {
      console.log(`${indent}${render.icons.error} Last migration cycle did not complete: ${migBlock.lastCycleError}`);
      issues++;
    }
    for (const m of migBlock.migrations) {
      if (m.state === "completed") {
        // Print the state-file short-circuit qualification (flair#812).
        const note = m.reason ? ` ${render.wrap(render.c.dim, `(${m.reason})`)}` : "";
        console.log(`${indent}${render.icons.ok} ${m.id}: completed${note}`);
      } else if (m.state === "halted" || m.state === "failed") {
        console.log(`${indent}${render.icons.error} ${m.id}: ${m.state}${m.reason ? ` — ${m.reason}` : ""}`);
        issues++;
      } else if (m.state === "running") {
        console.log(`${indent}${render.icons.info} ${m.id}: in progress (${m.rowsDone} done, ${m.rowsRemaining} remaining)`);
      } else {
        console.log(`${indent}${render.icons.info} ${m.id}: ${m.state}`);
      }
    }
  } catch (err: any) {
    console.log(`${indent}${render.icons.warn} Migration state check failed: ${err?.message ?? err}`);
  }
  return issues;
}

export async function readNodeSeedAdvisory(
  input: Parameters<typeof makeReadInstanceIds>[0] & { nodeKeyIds: string[]; keysDir: string },
): Promise<string | null> {
  if (input.nodeKeyIds.length === 0) return null;
  const read = await makeReadInstanceIds(input)();
  return orphanInstanceSeedAdvisory({
    ...input,
    instanceIds: read.state === "read" ? read.ids : null,
    agentIds: read.state === "read" ? read.agentIds : null,
    unreadableReason: read.state === "read" ? read.agentReadReason : read.reason,
  });
}

export type DoctorCli = {
  api: (...args: any[]) => any;
  assessInstallTree: (...args: any[]) => any;
  checkAgentRegistered: (...args: any[]) => any;
  classifyOpsSocketPosture: (...args: any[]) => any;
  configPath: (...args: any[]) => any;
  defaultDataDir: (...args: any[]) => any;
  flairPackageDir: (...args: any[]) => any;
  listeningPidsOnPort: (...args: any[]) => any;
  persistDefaultInstallCoordinates: (...args: any[]) => any;
  planLaunchdRepairFor: (...args: any[]) => any;
  probeFlairReachable: (...args: any[]) => any;
  readHarperConfig: (...args: any[]) => any;
  readHttpBindFromConfig: (...args: any[]) => any;
  readPortFromConfig: (...args: any[]) => any;
  relativeTime: (...args: any[]) => any;
  repairLaunchdManagement: (...args: any[]) => any;
  repointMainServiceUnit: (...args: any[]) => any;
  resolveExpectedHttpOwnerPid: (dataDir: string, port: number) => ExpectedHttpOwnerPid;
  resolveHttpPort: (...args: any[]) => any;
  verifyDoctorRosterInstance: (...args: any[]) => any;
  restartFlair: (...args: any[]) => any;
  resolveOpsPort: (...args: any[]) => any;
  verifyAuditLog: (...args: any[]) => any;
  verifySemanticSearch: (...args: any[]) => any;
  __pkgVersion: any;
};

/**
 * The ops endpoint the four instance reads (audit-log, instance-identity, Agent
 * roster, Agent homes) may address, or the refusal (flair#2520), as
 * `verifyDoctorRosterInstance` returns it.
 */
type DoctorProbedRead =
  | { kind: "run"; opsPort: number }
  /** `credentialRefused`: the ops endpoint refused the admin credential, so the pair was never checked (flair#2526). */
  | { kind: "not-run"; reason: string; remedy: string; credentialRefused?: true };

/**
 * The admin credential doctor resolved for those four reads, and the target it
 * verified with that credential (flair#2520). `read` is null when there is no
 * usable credential.
 */
type DoctorProbedTarget = {
  adminPass: string | undefined;
  credIssue: string | null;
  read: DoctorProbedRead | null;
};

let cli: DoctorCli;
let pidLstatOverrideForTests: ((path: string) => import("node:fs").Stats) | null = null;

/** Test hook to override lstatSync when inspecting hdb.pid in doctor. */
export function setDoctorPidLstatForTests(fn: ((path: string) => import("node:fs").Stats) | null): void {
  pidLstatOverrideForTests = fn;
}

/** Bind the cli-locals this module depends on. */
export function bindCli(fns: DoctorCli): void {
  cli = fns;
}

/**
 * flair#2526: true while doctor's HTTP-port gate is `http-only` (the probed
 * port's listener is proven but the HTTP/ops pair is not). Every `api()` call
 * doctor makes then runs with the shared resolver's `signedOnly` transport:
 * no Authorization header or an Ed25519 signature; never a Basic or Bearer
 * header, from any source. Set by the doctor action each time it decides the
 * gate.
 */
let signedOnlyTransport = false;

function api(...args: any[]): any {
  if (signedOnlyTransport) {
    const options = args[3] && typeof args[3] === "object" ? args[3] : {};
    args[3] = { ...options, signedOnly: true };
  }
  return cli.api(...args);
}

function checkAgentRegistered(...args: any[]): any {
  return cli.checkAgentRegistered(...args);
}

function classifyOpsSocketPosture(...args: any[]): any {
  return cli.classifyOpsSocketPosture(...args);
}

function configPath(...args: any[]): any {
  return cli.configPath(...args);
}

function defaultDataDir(...args: any[]): any {
  return cli.defaultDataDir(...args);
}

function flairPackageDir(...args: any[]): any {
  return cli.flairPackageDir(...args);
}

function listeningPidsOnPort(...args: any[]): any {
  return cli.listeningPidsOnPort(...args);
}

function persistDefaultInstallCoordinates(...args: any[]): any {
  return cli.persistDefaultInstallCoordinates(...args);
}

function planLaunchdRepairFor(...args: any[]): any {
  return cli.planLaunchdRepairFor(...args);
}

function probeFlairReachable(...args: any[]): any {
  return cli.probeFlairReachable(...args);
}

function readHarperConfig(...args: any[]): any {
  return cli.readHarperConfig(...args);
}

function readPortFromConfig(...args: any[]): any {
  return cli.readPortFromConfig(...args);
}

function relativeTime(...args: any[]): any {
  return cli.relativeTime(...args);
}

function repairLaunchdManagement(...args: any[]): any {
  return cli.repairLaunchdManagement(...args);
}

function resolveHttpPort(...args: any[]): any {
  return cli.resolveHttpPort(...args);
}

function verifyDoctorRosterInstance(...args: any[]): any {
  return cli.verifyDoctorRosterInstance(...args);
}

/**
 * Whether `url` uses `httpPort`, the port the pair check proves, on ANY host,
 * so a credentialed request to it waits for that check. The host is not
 * compared: alternate host spellings and the wildcard address (`0.0.0.0`,
 * `localhost.`, an IPv4-mapped address) can reach the probed listener under
 * names no list can enumerate, so the gate conservatively holds any URL on
 * the probed port, whatever its host, without claiming that every spelling
 * reaches the listener. An unparseable URL is held too.
 */
export function targetsProbedHttpPort(url: string, httpPort: number): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  return port === httpPort;
}

/**
 * Whether doctor may send a credential to the probed HTTP port (flair#2526).
 *   - `run`: the HTTP/ops pair is proven; the gate permits every section
 *     (each section's own prerequisites still apply).
 *   - `http-only`: the pair could not be checked for want of a usable admin
 *     credential (none, unresolvable, or refused by the ops endpoint), but the
 *     probed HTTP port's own listener passes proveLocalHarperListener (a
 *     recognized Harper command line, stable across two reads; not an
 *     authentication of the program): requests to that port are permitted
 *     with no Authorization header or an Ed25519 signature, never a Basic or
 *     Bearer header
 *     (`signedOnlyTransport`); sections that join it with the ops endpoint
 *     are not. `reason` says why the pair is unproven.
 *   - `not-run`: the later credentialed requests to the HTTP port are held. (A
 *     `not-run` from an Instance-id mismatch comes after the pair proof passed
 *     and the Basic `/Instance/` identity read went to the probed port.)
 */
type DoctorPairGate =
  | { kind: "run"; opsPort: number }
  | { kind: "http-only"; reason: string; remedy: string }
  | { kind: "not-run"; reason: string; remedy: string };

/** What doctor prints when it has no admin credential to run the pair check with. */
const DOCTOR_PAIR_NO_CREDENTIAL_REMEDY =
  "Set FLAIR_ADMIN_PASS, or restore ~/.flair/admin-pass (`flair init` writes it), so doctor can read the ops "
  + "endpoint's configuration, then re-run flair doctor.";

/**
 * Derive the HTTP-port gate (flair#2526) from the probed target flair#2520
 * resolves (the admin credential and `verifyDoctorRosterInstance`'s answer for
 * it, which includes the live-process pair proof). A proven pair runs; a pair
 * check that ran and refused holds every credentialed request. When the pair
 * could not be checked for want of a usable admin credential, the probed
 * port's own listener is proven without any credential instead.
 */
function decideDoctorPairGate(
  probed: DoctorProbedTarget,
  probedHttpPort: number,
  proveListener: (httpPort: number) => LocalInstancePairProof = proveLocalHarperListener,
): DoctorPairGate {
  const read = probed.read;
  if (read?.kind === "run") return read;
  if (read?.kind === "not-run" && read.credentialRefused !== true) {
    return { kind: "not-run", reason: read.reason, remedy: read.remedy };
  }
  const unchecked = read !== null
    ? { reason: read.reason, remedy: read.remedy }
    : probed.credIssue !== null
      ? {
        reason: `the admin credential could not be resolved (${probed.credIssue}), so the HTTP/ops pair check could not run`,
        remedy: DOCTOR_PAIR_NO_CREDENTIAL_REMEDY,
      }
      : {
        reason: "no admin credential to read the ops endpoint's configuration with, so the HTTP/ops pair check could not run",
        remedy: DOCTOR_PAIR_NO_CREDENTIAL_REMEDY,
      };
  const listener = proveListener(probedHttpPort);
  if (listener.kind === "proven") return { kind: "http-only", ...unchecked };
  return {
    kind: "not-run",
    reason: `${unchecked.reason}; nor is the HTTP port's own listener proven (${listener.detail})`,
    remedy: listener.remedy ?? unchecked.remedy,
  };
}

function resolveOpsPort(...args: any[]): any {
  return cli.resolveOpsPort(...args);
}

function verifyAuditLog(...args: any[]): any {
  return cli.verifyAuditLog(...args);
}

function verifySemanticSearch(...args: any[]): any {
  return cli.verifySemanticSearch(...args);
}

/**
 * One operation on the probed instance's ops API, sent with the admin
 * credential through this command's credential guard
 * (src/lib/instance-credential-send.ts). A credential-guard refusal is thrown
 * before anything is sent; an error answer from the ops API is thrown after the
 * request was sent.
 */
function doctorOpsOperation(httpPort: number, opsPort: number, user: string, pass: string): RoleOperation {
  const endpoints = { httpUrl: `http://127.0.0.1:${httpPort}`, opsUrl: `http://127.0.0.1:${opsPort}` };
  const send = instanceOpsFetcher(endpoints, { scheme: "basic", user, secret: pass, source: adminPassSource(pass) });
  return async (body) => {
    const res = await send(`${endpoints.opsUrl}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200) || "no body"}`);
    return JSON.parse(text);
  };
}

export function summarizeDoctorRun(
  found: number,
  fixed: number,
  autoFix: boolean,
): { line: string; exitCode: number } {
  const plural = (n: number) => `issue${n === 1 ? "" : "s"}`;
  if (found === 0) {
    return { line: `  ${render.icons.ok} ${render.wrap(render.c.green, "No issues found")}`, exitCode: 0 };
  }
  if (!autoFix) {
    return {
      line: `  ${render.icons.error} ${render.wrap(render.c.red, `${found} ${plural(found)} found`)} ${render.wrap(render.c.dim, "— see fixes above")}`,
      exitCode: 1,
    };
  }
  if (fixed >= found) {
    return {
      line: `  ${render.icons.ok} ${render.wrap(render.c.green, `${found} ${plural(found)} found, ${fixed} fixed ✓`)}`,
      exitCode: 0,
    };
  }
  const remaining = found - fixed;
  return {
    line: `  ${render.icons.error} ${render.wrap(render.c.red, `${found} ${plural(found)} found, ${fixed} fixed, ${remaining} remaining`)}`,
    exitCode: 1,
  };
}

/**
 * flair#1761 — the single place a Health-derived Metal finding becomes doctor
 * output and exit-code weight. Extracted from the action callback so the
 * detected-vs-env-vs-unrecognized severity is exercised on the real
 * rendering/counting path (the action's Harper probe, console side effects
 * and process.exit cannot be driven directly — see doctor-summary.test.ts for
 * the same extraction convention).
 *
 * The finding carries its own icon and issue weight: a derived ("detected")
 * Metal default is rendered as a persistent warning and does NOT increment
 * the issue count, while an explicit request or an unrecognized source is a
 * blocking `✗` that does. `lines` is returned for tests; production passes a
 * writer (default: console.log).
 */
export function renderEmbedGpuDoctorFinding(
  embedding: unknown,
  write: (line: string) => void = (line) => console.log(line),
): { lines: string[]; issueDelta: number } {
  const finding = describeEmbedGpuDoctorFinding(embedding);
  if (!finding) return { lines: [], issueDelta: 0 };
  const icon = finding.icon === "warn" ? render.icons.warn : render.icons.error;
  const lines = [
    `  ${icon} ${finding.message}`,
    `     ${render.wrap(render.c.dim, "Fix:")} ${finding.fixHint}`,
  ];
  for (const line of lines) write(line);
  return { lines, issueDelta: finding.isIssue ? 1 : 0 };
}

/**
 * flair#2530 — the single place a /Health embedding-space verdict becomes doctor
 * output and exit-code weight, extracted like renderEmbedGpuDoctorFinding so the
 * four states are exercised on the real counting path. Only the `mixed` state is
 * a blocking finding; `uniform` prints an OK line and the two unverified states
 * print advisories.
 */
export function renderEmbeddingSpaceDoctorFinding(
  embeddingSpace: unknown,
  write: (line: string) => void = (line) => console.log(line),
): { lines: string[]; issueDelta: number } {
  const finding = describeEmbeddingSpaceDoctorFinding(embeddingSpace);
  if (!finding) return { lines: [], issueDelta: 0 };
  const icon =
    finding.icon === "ok" ? render.icons.ok : finding.icon === "warn" ? render.icons.warn : render.icons.error;
  const lines = [`  ${icon} ${finding.message}`];
  if (finding.fixHint) lines.push(`     ${render.wrap(render.c.dim, "Fix:")} ${finding.fixHint}`);
  for (const line of lines) write(line);
  return { lines, issueDelta: finding.isIssue ? 1 : 0 };
}

export interface InstallTreeDoctorDeps {
  /** This CLI's tree vs the tree proven to serve the instance. */
  assess: () => TreeAssessment;
  /** Re-point the instance's own service unit (see repointMainServiceUnit in src/cli.ts). */
  repoint: (dryRun: boolean) => { kind: string; detail: string };
  /** Restart the instance (the same restart `flair restart` runs). */
  restart: () => Promise<void>;
  /** Classify (dryRun) or re-point the federation-sync shim. */
  rewriteFederation: (dryRun: boolean) => Pick<RewriteFederationRuntimeResult, "status" | "detail">;
}

/**
 * flair#2034 §2 — the "Install tree" doctor section: is the instance served
 * from this CLI's install tree, and does the federation-sync shim run it?
 *
 * Runs in every `flair doctor` (it is not a catalog member, so it cannot be
 * filtered out the way the catalog's launchd check is). Counting rules:
 *
 *   - a PROVEN divergence is one issue; a deliberate runtime pin (a different
 *     node serving this CLI's own tree), a separately managed tree (a plain
 *     tree or checkout) and an unknown serving tree are reported, never counted;
 *   - `--fix` counts the divergence FIXED only after the unit was re-pointed,
 *     the instance restarted, and the serving tree re-proven to be this CLI's —
 *     "nothing to rewrite" or a failed restart is never a fix;
 *   - a federation-sync shim the dry run would re-point is one issue, fixed
 *     only when re-pointed AND re-read as current or as a node pin.
 *
 * Extracted from the action (like renderEmbedGpuDoctorFinding) so the counting
 * is exercised directly; the action passes the real adapters.
 */
export async function runInstallTreeDoctorSection(
  mode: { autoFix: boolean; dryRun: boolean },
  deps: InstallTreeDoctorDeps,
  write: (line: string) => void = (line) => console.log(line),
): Promise<{ issues: number; fixed: number }> {
  let issues = 0;
  let fixed = 0;
  const ok = render.icons.ok;
  const bad = render.icons.error;
  const info = render.icons.info;
  const warn = render.icons.warn;

  let a: TreeAssessment | null = null;
  try {
    a = deps.assess();
  } catch (err: any) {
    write(`  ${warn} install tree: could not check ${render.wrap(render.c.dim, `(${err?.message ?? err})`)}`);
  }
  if (a?.state === "same") {
    write(`  ${ok} ${formatServingTreeLine(a)}`);
    if (a.nodePin?.kind === "pinned") write(`  ${info} ${a.nodePin.message}`);
  } else if (a?.state === "unknown") {
    write(`  ${info} ${render.wrap(render.c.dim, formatServingTreeLine(a))}`);
  } else if (a?.state === "separate") {
    for (const line of formatTreeAssessmentLines(a, { context: "doctor" })) write(`  ${line}`);
  } else if (a?.state === "diverged") {
    issues++;
    write(`  ${bad} ${render.wrap(render.c.red, "the instance is served from a different install tree than this CLI")}`);
    for (const line of formatTreeAssessmentLines(a, { context: "doctor" })) write(`  ${render.wrap(render.c.yellow, line)}`);
    if (mode.autoFix && a.cliOlder) {
      write(`  ${bad} not re-pointed: this CLI's tree is older than what the instance runs — update it first (npm i -g @tpsdev-ai/flair), then re-run.`);
    } else if (mode.autoFix && mode.dryRun) {
      const r = deps.repoint(true);
      write(`  ${info} ${render.wrap(render.c.dim, `[dry-run] ${r.detail}; then restart the instance and re-prove which tree serves it`)}`);
    } else if (mode.autoFix) {
      const r = deps.repoint(false);
      if (r.kind === "repointed" || r.kind === "current") {
        if (r.kind === "repointed") write(`  ${ok} ${r.detail}`);
        try {
          await deps.restart();
          const after = deps.assess();
          if (after.state === "same") {
            fixed++;
            write(`  ${ok} ${render.wrap(render.c.green, "restarted; verified")} — ${formatServingTreeLine(after)}`);
          } else {
            write(`  ${bad} restarted, but NOT fixed — ${formatServingTreeLine(after)}`);
          }
        } catch (err: any) {
          write(`  ${bad} the restart failed (${err?.message ?? err}); the unit is re-pointed — run: flair restart`);
        }
      } else {
        write(`  ${bad} not re-pointed — ${r.detail}`);
      }
    }
  }

  let f: Pick<RewriteFederationRuntimeResult, "status" | "detail"> | null = null;
  try {
    f = deps.rewriteFederation(true);
  } catch (err: any) {
    write(`  ${warn} federation-sync shim: could not check ${render.wrap(render.c.dim, `(${err?.message ?? err})`)}`);
  }
  switch (f?.status) {
    case "current":
      write(`  ${ok} federation-sync shim runs this CLI's tree`);
      break;
    case "pinned-node":
    case "separate":
      write(`  ${info} federation-sync shim: ${f.detail}`);
      break;
    case "refused":
      write(`  ${warn} federation-sync shim: ${f.detail}`);
      break;
    case "would-rewrite": {
      issues++;
      write(`  ${bad} the federation-sync shim would be re-pointed — ${f.detail}`);
      if (mode.autoFix && mode.dryRun) {
        write(`  ${info} ${render.wrap(render.c.dim, "[dry-run] would re-point the shim's exec line (the scheduler unit is not rewritten)")}`);
      } else if (mode.autoFix) {
        const r = deps.rewriteFederation(false);
        const verify = r.status === "rewritten" ? deps.rewriteFederation(true) : null;
        // A re-pointed Homebrew Cellar node that is not this CLI's node re-reads as a pin (flair#3056).
        if (verify?.status === "current" || verify?.status === "pinned-node") {
          fixed++;
          write(`  ${ok} ${r.detail}`);
        } else {
          write(`  ${bad} federation-sync shim not re-pointed — ${verify ? verify.detail : r.detail}`);
        }
      } else {
        write(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix  ${render.wrap(render.c.dim, "(or flair init)")}`);
      }
      break;
    }
    default:
      break; // not enabled: nothing to say
  }
  return { issues, fixed };
}

// ─── flair doctor ─────────────────────────────────────────────────────────────


/** Escape each line of a message and keep the line breaks between its lines. A line break inside a path the message names is not escaped. */
function escapeMessageLines(message: string): string {
  return message.split("\n").map((line) => escapeTerminalText(line)).join("\n");
}

/** Read a pi settings file's raw text; null when absent or unreadable. */
function readPiSettingsText(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

export function register(program: Command): void {
  const __pkgVersion = cli.__pkgVersion;

// ─── flair doctor — pure summary/exit helper ─────────────────────────────────
// Extracted for testability (flair#721), same pattern as formatCandidateLine /
// describeReflectError in src/commands/rem.ts: the action callback spawns process.exit and a
// long sequence of console.log side effects, which makes it high-effort/
// low-value to drive directly — this is the actual decision logic. Before
// #721, doctor tracked only a single `issues` counter: every detected
// problem incremented it, and the final summary/exit-code read that counter
// alone, with no separate record of which of those issues `--fix` actually
// resolved during the same run. So a `--fix` run that interactively fixed
// every issue it found still printed "N issues found — see fixes above" and
// exited 1 — indistinguishable from a run that fixed nothing. This helper
// takes the accumulated found/fixed counts plus whether `--fix` was passed
// at all, and decides the summary line + exit code:
//   - 0 found                       → "No issues found", exit 0 (unchanged)
//   - found, no --fix               → "N issues found — see fixes above", exit 1 (unchanged)
//   - found, --fix, all fixed       → "N issues found, N fixed ✓", exit 0
//   - found, --fix, some remaining  → "N issues found, M fixed, K remaining", exit 1

program
  .command("doctor")
  .description("Diagnose common Flair problems and suggest fixes")
  .option("--port <port>", "Harper HTTP port")
  .option("--agent <id>", "Agent ID to use for the semantic-search round-trip (or FLAIR_AGENT_ID env)")
  .option("--fix", "Automatically fix issues where possible")
  .option("--dry-run", "Show what --fix would do without making changes")
  .action(async (opts) => {
    signedOnlyTransport = false; // flair#2526: decided per run, below
    const namedAgentId = opts.agent ?? (process.env.FLAIR_AGENT_ID || undefined);
    if (namedAgentId !== undefined) {
      try {
        agentKeyPath(defaultKeysDir(), namedAgentId);
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    }
    const port = resolveHttpPort(opts);
    const autoFix = opts.fix ?? false;
    const dryRun = opts.dryRun ?? false;
    if (dryRun && !autoFix) {
      console.log("  ℹ️  --dry-run only has effect with --fix\n");
    }
    let effectivePort = port;
    let baseUrl = `http://127.0.0.1:${port}`;
    let issues = 0;
    let fixed = 0; // issues that --fix successfully resolved during this run (flair#721)
    let harperResponding = false;
    let keyAgentIds: string[] = []; // populated by step 2 (Keys directory) below; feeds the flair#722 per-agent iteration
    let nodeKeyIds: string[] = []; // node-scoped federation keys; feeds the #1514 driver gate

    console.log(`\n${render.wrap(render.c.bold, "🩺 Flair Doctor")}\n`);

    // 0. Version check (flair#587) — offline-tolerant + cached, independent
    // of Harper being up. A gap of ≥2 minor versions (or any major) is
    // treated as loud/red — heuristic for "likely missed a security fix"
    // since we don't have advisory data, only the version gap. A red gap
    // counts as an issue (exit 1); a quieter yellow gap (one minor, or
    // patch-only) is printed but doesn't fail doctor.
    // ── flair#1072: the currency claim must be about the INSTANCE ─────────────
    //
    // This check used to run `checkVersion(__pkgVersion)` — the version of the
    // CLI you happen to have installed — and print "flair <x> is current". When
    // FLAIR_URL or --url points at a deployed instance, every other line doctor
    // prints is genuinely remote, so that sentence reads as a statement about
    // the thing you are talking to. It was a statement about your laptop.
    //
    // Reported against an instance five minors behind, where doctor said
    // "current". Telling you that is doctor's entire job.
    //
    // UNKNOWN MUST NOT FALL BACK TO THE LOCAL NUMBER. An older instance may not
    // expose its version at all, and the tempting fix is to use the one already
    // in hand — which is precisely how this bug reads today. If the instance
    // version cannot be determined, say so and count it as an issue rather than
    // answering from the wrong machine.
    const instanceVersion = await probeInstanceVersion(baseUrl);
    const versionSubject = instanceVersion ?? null;

    if (versionSubject === null) {
      console.log(
        `  ${render.icons.warn} ${render.wrap(render.c.yellow, `could not determine the version running at ${baseUrl} — not reporting currency. ` +
          `(The local CLI is ${__pkgVersion}; that is NOT the instance.)`)}`,
      );
      issues++;
    } else {
      const versionCheckResult = await checkVersion(versionSubject);
      const versionNudge = formatVersionNudge(versionCheckResult);
      if (versionNudge) {
        const color = versionNudge.severity === "red" ? render.c.red : render.c.yellow;
        const icon = versionNudge.severity === "red" ? render.wrap(render.c.red, "✗") : render.icons.warn;
        console.log(`  ${icon} ${render.wrap(color, versionNudge.message)}`);
        if (versionNudge.severity === "red") issues++;
      } else if (versionCheckResult.latest) {
        console.log(`  ${render.icons.ok} instance at ${baseUrl} runs flair ${versionSubject} — current`);
      }
      if (versionSubject !== __pkgVersion) {
        console.log(
          `  ${render.icons.warn} ${render.wrap(render.c.yellow, `local CLI is ${__pkgVersion}, instance is ${versionSubject} — they differ. ` +
            `Commands run through the CLI; the instance serves the data.`)}`,
        );
      }
    }

    // flair#1692: name the registry (and where it came from) on every doctor
    // check, so a redirected mirror is visible to the operator.
    const registryNotice = await resolveRegistryNotice(FLAIR_PKG_NAME);
    if (registryNotice.line) {
      console.log(`  ${render.icons.info} ${render.wrap(render.c.dim, registryNotice.line)}`);
    }
    if (registryNotice.error) {
      console.log(`  ${render.icons.warn} ${render.wrap(render.c.yellow, registryNotice.error)}`);
      issues++;
    }

    // 0.5 npm global bin dir on PATH (flair#1134) — a user-prefix
    // `npm i -g` succeeds and then `flair` is command-not-found because
    // <prefix>/bin never made it into PATH. postinstall warns at install
    // time, but lifecycle scripts are suppressed on several real paths
    // (--ignore-scripts, bun without trustedDependencies, tar-swap
    // deploys), so doctor re-runs the same check — cheap, local, and
    // independent of Harper being up. When npm itself is absent or slow
    // the check SKIPS silently: flair may be installed by other means,
    // and "npm missing" has no actionable fix this check could print.
    const npmGlobalPrefix = await resolveNpmGlobalPrefix();
    if (npmGlobalPrefix) {
      const binCheck = checkGlobalBinOnPath({
        prefix: npmGlobalPrefix,
        pathEnv: process.env.PATH,
        shell: process.env.SHELL,
      });
      if ("message" in binCheck) {
        console.log(`  ${render.icons.warn} ${render.wrap(render.c.yellow, `npm global bin dir ${binCheck.binDir} is NOT on PATH — global npm installs (flair included) won't be found by name`)}`);
        for (const line of binCheck.message.split("\n")) {
          console.log(`     ${render.wrap(render.c.dim, line)}`);
        }
        issues++;
      } else {
        console.log(`  ${render.icons.ok} npm global bin dir ${render.wrap(render.c.dim, binCheck.binDir)} is on PATH`);
      }
    }

    // Probe a port's /Health.
    async function probePort(p: number): Promise<boolean> {
      const probe = await probeFlairHealth(`http://127.0.0.1:${p}/Health`);
      return probe.reaching;
    }

    // Find the PID's port by probing /Health.
    async function discoverPortFromPid(pid: string): Promise<number | null> {
      // Defense-in-depth: caller already validates, but re-check here
      if (!/^\d+$/.test(pid)) return null;
      try {
        const { execSync } = await import("node:child_process");
        const out = execSync(`lsof -aPi -p ${pid} -sTCP:LISTEN -Fn 2>/dev/null || true`, { encoding: "utf-8" });
        // Extract all ports from lsof -Fn output (lines like "n127.0.0.1:PORT")
        const ports = [...out.matchAll(/n(?:\S+):(\d+)/g)].map(m => Number(m[1]));
        if (ports.length === 0) return null;
        for (const port of ports) {
          if (await probePort(port)) return port;
        }
        return null; // No port responded to /Health
      } catch { /* ignore */ }
      return null;
    }

    type DoctorPidRead =
      | { kind: "missing" }
      | { kind: "unreadable"; code: string }
      | { kind: "invalid" }
      | { kind: "parsed"; pid: number; raw: string };

    const readDoctorPidFile = async (pidPath: string): Promise<DoctorPidRead> => {
      const { lstatSync, readFileSync } = await import("node:fs");
      let raw: string;
      try {
        raw = readFileSync(pidPath, "utf-8").trim();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "read failed";
        if (code === "ENOENT") {
          try {
            const st = pidLstatOverrideForTests ? pidLstatOverrideForTests(pidPath) : lstatSync(pidPath);
            return st.isSymbolicLink()
              ? { kind: "unreadable", code: "ENOENT (symlink observed)" }
              : { kind: "unreadable", code: "ENOENT (changed during read)" };
          } catch (lstatError) {
            const lstatCode = (lstatError as NodeJS.ErrnoException).code ?? "lstat failed";
            if (lstatCode === "ENOENT") return { kind: "missing" };
            return { kind: "unreadable", code: lstatCode };
          }
        }
        return { kind: "unreadable", code };
      }
      const pid = parsePidFileValue(raw);
      return pid === null ? { kind: "invalid" } : { kind: "parsed", pid, raw };
    };

    // 1. Port check — is something listening?
    // First, check PID file so we can cross-reference
    const dataDir0 = defaultDataDir();
    const pidFile0 = join(dataDir0, "hdb.pid");
    let pidAlive = false;
    let pidValue = "";
    const step1PidRead = await readDoctorPidFile(pidFile0);
    const pidStateUnknown = step1PidRead.kind === "unreadable";
    if (step1PidRead.kind === "unreadable") {
      console.log(`  ${render.icons.warn} PID file could not be read: ${render.wrap(render.c.dim, pidFile0)} (${step1PidRead.code}) — skipping`);
    } else if (step1PidRead.kind === "invalid") {
      console.log(`  ${render.icons.warn} PID file does not hold a process id: ${render.wrap(render.c.dim, pidFile0)} — skipping`);
    } else if (step1PidRead.kind === "parsed") {
      pidValue = step1PidRead.raw;
      try { process.kill(step1PidRead.pid, 0); pidAlive = true; } catch { /* liveness not established (e.g. ESRCH or EPERM) */ }
    }

    // flair#2530: a readiness 503 whose body has Flair's /Health fields (see
    // readFlairHealthBody) is reported as Flair answering without serving
    // search. It is an issue, never "responding", so the checks that need a
    // serving instance stay skipped; its body still carries the version and the
    // embedding-space guard state, read in 1a below. It is checked BEFORE
    // `reaching`: a 503 can carry a multi-worker refusal too, which makes the
    // probe `reaching`, but search is still not served. The worker-thread
    // finding is reported separately by the catalog check.
    let flairNotReady = false;
    const configuredProbe = await probeFlairHealth(`http://127.0.0.1:${port}/Health`);
    if (configuredProbe.notReady) {
      const why = configuredProbe.notReadyReason ? ` (${configuredProbe.notReadyReason})` : "";
      console.log(`  ${render.icons.error} Flair is answering on port ${render.wrap(render.c.bold, String(port))} but not serving search${why}`);
      console.log(`     ${render.wrap(render.c.dim, "Fix:")} wait for startup to finish; if it persists, flair restart`);
      flairNotReady = true;
      issues++;
    } else if (configuredProbe.reaching) {
      console.log(`  ${render.icons.ok} Harper responding on port ${render.wrap(render.c.bold, String(port))}`);
      harperResponding = true;
    } else {
      // Port did not answer as healthy, readiness-503, or multi-worker-503 — if PID is alive, try to find the real port
      let discoveredPort: number | null = null;
      if (pidAlive) {
        discoveredPort = await discoverPortFromPid(pidValue);
        if (discoveredPort && discoveredPort !== port && await probePort(discoveredPort)) {
          console.log(`  ${render.icons.warn} Harper not on expected port ${port}, but responding on port ${render.wrap(render.c.bold, String(discoveredPort))} ${render.wrap(render.c.dim, `(PID ${pidValue})`)}`);
          console.log(`     ${render.wrap(render.c.dim, `Your config says port ${port} but Harper is actually running on ${discoveredPort}`)}`);
          if (autoFix) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would update config to port")} ${discoveredPort}`);
            } else {
              // dataDir0 is defaultDataDir() — `flair doctor` has no
              // --data-dir, so the default install is what it means, and
              // saying so keeps that true when it grows one (flair#914).
              persistDefaultInstallCoordinates(dataDir0, discoveredPort);
              console.log(`     ${render.icons.ok} Updated config to port ${discoveredPort}`);
              fixed++;
            }
          } else {
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(updates config to match running port)")}`);
          }
          effectivePort = discoveredPort;
          baseUrl = `http://127.0.0.1:${discoveredPort}`;
          harperResponding = true;
          issues++;
        } else {
          console.log(`  ${render.icons.error} Harper process alive (PID ${pidValue}) but not responding on any detected port`);
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair restart`);
          issues++;
        }
      } else if (pidStateUnknown) {
        // Report the probe result and available listener PIDs without restarting here.
        let occupiedBy: string | null = null;
        let listenerLookupAvailable = true;
        try {
          const { execSync } = await import("node:child_process");
          const pids = listeningPidsOnPort(port, (cmd: string) => execSync(cmd, { encoding: "utf-8" }));
          if (pids.length > 0) occupiedBy = pids.join(" ");
        } catch {
          listenerLookupAvailable = false;
        }
        const probeSummary = configuredProbe.status > 0
          ? `probe starting at port ${port} returned HTTP ${configuredProbe.status}`
          : `probe starting at port ${port} returned no HTTP response`;
        const listenerSummary = occupiedBy
          ? `port occupied by PID ${occupiedBy}`
          : listenerLookupAvailable
            ? "no listener found"
            : "listener lookup unavailable";
        console.log(`  ${render.icons.error} PID state unknown; ${probeSummary} ${render.wrap(render.c.dim, `(${listenerSummary})`)}`);
        if (occupiedBy) {
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} inspect PID ${occupiedBy} on port ${port} before stopping it, then run flair restart`);
        } else if (configuredProbe.status > 0) {
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} inspect what is holding port ${port} before stopping it, then run flair restart`);
        } else {
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} inspect running processes or run flair restart`);
        }
        issues++;
      } else {
        // No live PID — Harper genuinely isn't running
        // Check if something else grabbed the port
        try {
          const { execSync } = await import("node:child_process");
          // Listening sockets only, never our own PID — doctor has already
          // probed this port over HTTP, so a bare lsof reports doctor's own
          // process as the squatter and tells the operator to kill it
          // (flair#905; see parseListeningPids).
          const pids = listeningPidsOnPort(port, (cmd: string) => execSync(cmd, { encoding: "utf-8" }));
          if (pids.length > 0) {
            const lsof = pids.join(" ");
            console.log(`  ${render.icons.error} Nothing responding on port ${port} ${render.wrap(render.c.dim, `(port occupied by PID ${lsof})`)}`);
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} kill ${lsof} && flair restart`);
          } else {
            console.log(`  ${render.icons.error} Harper is not running`);
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair restart`);
          }
        } catch {
          console.log(`  ${render.icons.error} Harper is not running`);
          if (autoFix) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would run:")} flair restart`);
            } else {
              console.log(`     ${render.wrap(render.c.dim, "Attempting restart...")}`);
              try {
                const { execSync } = await import("node:child_process");
                execSync(`${process.argv[0]} ${process.argv[1]} restart --port ${port}`, { stdio: "inherit" });
                console.log(`     ${render.icons.ok} Restart attempted`);
                fixed++;
              } catch {
                console.log(`     ${render.icons.error} Restart failed — try: flair init --agent-id <your-agent>`);
              }
            }
          } else {
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair restart`);
          }
        }
        issues++;
      }
    }

    // flair#3324 slice 3a: report who holds the probed HTTP port once
    // `effectivePort` is final, independently of the authenticated health and
    // roster checks so an HTTP 401 or 503 does not hide a foreign holder. This
    // read sends no credential and changes no configuration.
    type HttpOwnerVerdict = Awaited<ReturnType<typeof decideHttpListenerOwner>>;
    type HttpOwnerReading = { expected: ExpectedHttpOwnerPid; verdict: HttpOwnerVerdict | null };
    const readHttpListenerOwner = async (): Promise<HttpOwnerReading> => {
      const expected = cli.resolveExpectedHttpOwnerPid(dataDir0, effectivePort);
      if (expected.kind === "unverified") return { expected, verdict: null };
      const verdict = await decideHttpListenerOwner(
        { port: effectivePort },
        HTTP_READINESS_DIAL,
        expected.pid,
      );
      return { expected, verdict };
    };
    const printHttpListenerOwnerRow = (reading: HttpOwnerReading): number => {
      const expected = reading.expected;
      if (expected.kind === "unverified") {
        console.log(`  ${render.icons.warn} HTTP listener owner: could not verify the process on HTTP port ${effectivePort} (${expected.reason})`);
        return 0;
      }
      const verdict = reading.verdict;
      if (verdict === null) return 0;
      const formatForeignSocket = (socket: ListenerSocket): string =>
        `process ${socket.pid} at ${socket.address}:${socket.port}`;
      let rowIssues = 0;
      if (verdict.kind === "own") {
        if (verdict.foreign.length === 0) {
          console.log(`  ${render.icons.ok} HTTP listener owner: this instance's Harper (pid ${verdict.pid}) owns port ${effectivePort}`);
        } else {
          console.log(`  ${render.icons.warn} HTTP listener owner: this instance's Harper (pid ${verdict.pid}) shares port ${effectivePort} with ${verdict.foreign.map(formatForeignSocket).join(", ")}`);
        }
      } else if (verdict.kind === "foreign") {
        const holders = verdict.holderPids.map((pid) => {
          const command = readProcessCommandLineAbsolute(pid);
          return `process ${pid} (${command === null ? "command unavailable" : formatHolderCommand(command)})`;
        }).join(", ");
        console.log(`  ${render.icons.error} HTTP listener owner: HTTP port ${verdict.port} is held by ${holders}, not this instance's Harper (pid ${verdict.ownPid})`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} Stop that process or choose another port, then run 'flair restart'.`);
        rowIssues++;
      } else if (verdict.kind === "no-listener") {
        // Step 1 counts a Harper that is alive but not answering as an issue.
        // Reaching this state after step 1 reached the port means the listener
        // closed in between; this row reports it as a warning and does not count it.
        console.log(`  ${render.icons.warn} HTTP listener owner: nothing is listening on HTTP port ${verdict.port}`);
      } else {
        console.log(`  ${render.icons.warn} HTTP listener owner: could not verify the process on HTTP port ${effectivePort} (${verdict.reason})`);
        if (verdict.remedy) console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${verdict.remedy}`);
      }
      return rowIssues;
    };
    // A --fix step below can restart or replace the process holding the port
    // (the version restart, the launchd repair, the install-tree restart).
    // Under --fix the row is held back and printed and counted after those
    // steps, from a reading taken there when one of them ran (otherwise from
    // the reading taken here); without --fix (or with --dry-run) no such step
    // runs and the row prints here.
    let httpOwnerRowFromFix = false;
    let httpOwnerReading: HttpOwnerReading | null = null;
    if (autoFix && !dryRun) {
      httpOwnerReading = await readHttpListenerOwner();
      httpOwnerRowFromFix = true;
    } else {
      issues += printHttpListenerOwnerRow(await readHttpListenerOwner());
    }
    let httpOwnerRowMustReRead = false;

    // flair#3481: a configured HTTP bind the listener proof cannot accept for
    // its default 127.0.0.1 endpoint. That bind alone cannot prove the
    // endpoint; if Harper has no other qualifying listener on the port, a local
    // backup at its default address is refused. Warning only — it does not
    // increment issues, and there is no --fix for it. The host is the one a
    // direct `flair start` resolves: the env, then the persisted httpBind; a
    // service may define its own.
    {
      const envBind = process.env.FLAIR_HTTP_BIND?.trim();
      const configuredBind = envBind && envBind !== "" ? envBind : cli.readHttpBindFromConfig();
      const bindFinding = httpBindListenerProofFinding(configuredBind, process.platform);
      if (bindFinding) {
        console.log(`  ${render.icons.warn} HTTP bind: ${bindFinding.message}`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${bindFinding.remedy}`);
      }
    }

    // 1a. CLI ↔ running-server version handshake (flair#695 §B) — the
    // version TRIPLE: this CLI's own version (__pkgVersion, checked against
    // npm-latest in step 0 above), and the RUNNING server's reported
    // version (GET /Health — public, no auth needed). A mismatch means the
    // installed package was upgraded but the daemon hasn't restarted onto
    // it yet — exactly the bare-npm trap the global preAction hook (above,
    // every other command) nudges about on stderr; doctor prints the full
    // picture here instead of a one-liner and `--fix` offers the restart.
    let runningVersion: string | null = null;
    let embedGpuFromHealth: unknown;
    let embeddingSpaceFromHealth: unknown;
    let workerThreads: WorkerThreadsObservation | undefined;
    if (harperResponding || flairNotReady) {
      try {
        const probe = await probeFlairHealth(`${baseUrl}/Health`);
        if (probe.reaching) workerThreads = probe.observation ?? undefined;
        // A 2xx body, or a 503 body with Flair's /Health fields (flair#2530).
        // Reading a 503 body does not make it healthy; the port check or the
        // worker-threads check counts it.
        if (probe.healthBody) {
          const healthBody = probe.healthBody as { version?: unknown; embedding?: unknown; embeddingSpace?: unknown };
          runningVersion = typeof healthBody.version === "string" ? healthBody.version : null;
          embedGpuFromHealth = healthBody.embedding;
          embeddingSpaceFromHealth = healthBody.embeddingSpace;
        }
      } catch { /* leave runningVersion null — reported below as "unknown" */ }

      if (runningVersion && runningVersion !== __pkgVersion) {
        console.log(`  ${render.icons.error} Version mismatch: CLI/installed ${render.wrap(render.c.bold, __pkgVersion)} but server is running ${render.wrap(render.c.bold, runningVersion)}`);
        if (autoFix) {
          if (dryRun) {
            console.log(`     ${render.wrap(render.c.dim, "Would run:")} flair restart`);
          } else {
            try {
              const { execSync } = await import("node:child_process");
              // flair#3378: a restart can replace the process holding the port,
              // so the owner row is read again after it.
              httpOwnerRowMustReRead = true;
              execSync(`${process.argv[0]} ${process.argv[1]} restart --port ${effectivePort}`, { stdio: "inherit" });
              console.log(`     ${render.icons.ok} Restarted onto ${__pkgVersion}`);
              fixed++;
            } catch {
              console.log(`     ${render.icons.error} Restart failed — try: flair restart`);
            }
          }
        } else {
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair restart`);
        }
        issues++;
      } else if (runningVersion) {
        console.log(`  ${render.icons.ok} Server running version matches CLI (${runningVersion})`);
      } else {
        console.log(`  ${render.icons.warn} Could not determine the running server's version`);
      }

      // flair#1437 (severity split flair#1761): Health states an unconfirmed
      // Metal offload; operators read doctor. The finding carries its own
      // severity — a derived ("detected") default is an advisory warning that
      // does NOT fail the run, while an explicit request or an unrecognized
      // source still fails closed. A stated CPU default is silent here.
      issues += renderEmbedGpuDoctorFinding(embedGpuFromHealth).issueDelta;

      // flair#2530 — the embedding-space guard's verdict, from /Health. The
      // `mixed` state is a blocking finding; the two unverified states are advisories.
      issues += renderEmbeddingSpaceDoctorFinding(embeddingSpaceFromHealth).issueDelta;
    }

    // flair#2520: the audit-log, instance-identity, Agent-roster and Agent-homes
    // reads go through an ops endpoint, which must belong to the instance doctor
    // probed. Resolve the admin credential and verify that target with it here,
    // using the pair check flair#2483 applies (with flair#2526's live-process
    // proof). The order is: pair proof, then (only when the pair is proven)
    // the Basic `/Instance/` identity read on the probed HTTP port, then the
    // gate below for the later diagnostic requests. Diagnostic reads that run use
    // the verified target; pairing refusals report NOT RUN with the shared
    // reason and remedy, and existing UNVERIFIED/skipped outcomes remain. With
    // no resolvable admin password there is no target (`read` null) and no ops
    // endpoint is read. A resolved password that the ops endpoint rejects
    // (HTTP 401/403) has been sent there, and the answer is `not-run`. `effectivePort` is final: PID discovery (step 1) and any
    // --fix re-record have already run. This answer describes the credential
    // and the process serving the probed port at this point, so it is shared
    // only until a --fix step may change either: the launchd repair (7b, which
    // can also write the admin-pass file from HDB_ADMIN_PASSWORD) and the
    // install-tree restart (7c), both below. Those steps set
    // `servingProcessMayHaveChanged`; the credential is then resolved again
    // and, when one is available, the target verified with it, once, right
    // after those steps (7a), and the Agent-roster and Agent-homes checks and
    // the later credentialed HTTP reads use only that answer.
    async function resolveProbedTarget(): Promise<DoctorProbedTarget> {
      let adminPass: string | undefined;
      let credIssue: string | null = null;
      try {
        adminPass = resolveLocalAdminPass(undefined);
      } catch (err: unknown) {
        credIssue = err instanceof Error ? err.message : String(err);
      }
      const read: DoctorProbedRead | null = adminPass
        ? await verifyDoctorRosterInstance(opts, effectivePort, adminPass)
        : null;
      return { adminPass, credIssue, read };
    }
    const probed: DoctorProbedTarget = harperResponding
      ? await resolveProbedTarget()
      : { adminPass: undefined, credIssue: null, read: null };
    const { adminPass: probedAdminPass, credIssue: probedCredIssue, read: probedRead } = probed;
    let servingProcessMayHaveChanged = false;

    // flair#2526: doctor sends a credential to the probed HTTP port only after
    // that port is proven. The pair proof above runs before any credentialed
    // HTTP request (its own Basic `/Instance/` identity read follows only a
    // proven pair). The gate is derived from that answer (decideDoctorPairGate)
    // for the later diagnostic requests. Unauthenticated reads
    // (/Health, /OAuthMetadata, OAuth discovery, an unsigned /Presence) do not
    // wait for it.
    //   - `run` (the HTTP/ops pair is proven): the gate permits every section;
    //     each section's own prerequisites still apply.
    //   - `http-only` (no usable admin credential to check the pair with, but
    //     the probed port's listener passes the listener-only check): requests
    //     to the HTTP port are permitted with no Authorization header or an
    //     Ed25519 signature; never Basic or Bearer. Every
    //     api() call runs signedOnly, so no Basic or Bearer header goes out from
    //     any source (FLAIR_TOKEN, FLAIR_ADMIN_PASS, HDB_ADMIN_PASSWORD, the
    //     admin-pass file). flair#2270: `doctor --agent` with an unusable
    //     ambient credential still reads the redirect state. Sections that join
    //     the HTTP port with the ops endpoint are not permitted.
    //   - `not-run`: later credentialed HTTP requests are held. Fully held
    //     diagnostic sections report NOT RUN; Scheduled drivers skips the live
    //     `/FederationPeers` read and continues using configured peers.
    // After a --fix step that may change the serving process, the gate is
    // derived again from the re-resolved target (7a below).
    let pairGate: DoctorPairGate | null = harperResponding ? decideDoctorPairGate(probed, effectivePort) : null;
    /** Why the HTTP/ops pair is unproven (`http-only` or `not-run`), else null. */
    let pairNotRun = pairGate !== null && pairGate.kind !== "run" ? pairGate : null;
    /** Whether requests to the probed HTTP port are held. */
    let httpHeld = pairGate?.kind === "not-run";
    signedOnlyTransport = pairGate?.kind === "http-only";
    let pairRemedyShown = false;
    /** Print `<label>: NOT RUN — <reason>`, with the remedy the first time. */
    function reportPairNotRun(label: string, indent = "  "): void {
      if (!pairNotRun) return;
      console.log(`${indent}${render.icons.warn} ${label}: NOT RUN — ${pairNotRun.reason}`);
      if (!pairRemedyShown) {
        console.log(`${indent}   ${render.wrap(render.c.dim, "Fix:")} ${pairNotRun.remedy}`);
        pairRemedyShown = true;
      }
    }

    // 2. Keys directory
    const keysDir = defaultKeysDir();
    let keysDirUnreadable = false;
    if (keyModesUnsupported()) {
      console.log(`  ${render.icons.info} ${render.wrap(render.c.dim, KEY_MODES_UNSUPPORTED_MESSAGE)}`);
    }
    if (existsSync(keysDir)) {
      const keyScan = scanKeyDir(keysDir);
      if (keyScan.state === "unreadable") {
        // A keys directory doctor cannot read is not a clean result.
        keysDirUnreadable = true;
        issues++;
        console.log(`  ${render.icons.warn} Keys directory could not be read: ${render.wrap(render.c.dim, escapeTerminalText(keysDir))} — key checks skipped`);
      } else {
        const keyFiles = keyScan.entries.filter((e) => e.kind === "key").map((e) => e.name);
        // ~/.flair/keys is shared by agent Ed25519 signing keys and node-scoped
        // federation keys (flair#1193). Partition by file name (see
        // partitionKeyIds): downstream consumers of keyAgentIds (registration
        // checks, --fix inference, fixCommandAgentHint) skip ids classified as
        // node keys. A node-shaped id with a sibling `.pub` is classified as an
        // agent key.
        const partitioned = partitionKeyIds(
          keyFiles.map((f: string) => f.replace(/\.key$/, "")),
          keysDir,
        );
        keyAgentIds = partitioned.agentKeyIds.filter((id) => isValidAgentId(id));
        nodeKeyIds = partitioned.nodeKeyIds;
        if (keyAgentIds.length > 0) {
          console.log(`  ${render.icons.ok} Keys found: ${render.wrap(render.c.bold, String(keyAgentIds.length))} agent(s) in ${render.wrap(render.c.dim, escapeTerminalText(keysDir))}`);
          if (partitioned.nodeKeyIds.length > 0) {
            console.log(`     ${render.icons.info} ${render.wrap(render.c.dim, `${partitioned.nodeKeyIds.length} node-scoped federation key(s) present — not agent signing keys; skipping`)}`);
          }
        } else if (partitioned.nodeKeyIds.length > 0) {
          // Node keys but no agent key: functionally there is no agent identity
          // here. Report it plainly (not the old DECODER false alarm) and point
          // at the real remedy. Kept a warn — not an issues++ — so a genuine
          // federation-only host doesn't newly fail doctor's exit code.
          console.log(`  ${render.icons.warn} No agent signing key found — only ${render.wrap(render.c.bold, String(nodeKeyIds.length))} node-scoped federation key(s) in ${render.wrap(render.c.dim, escapeTerminalText(keysDir))}`);
          console.log(`     ${render.wrap(render.c.dim, "These are Fabric node keys, not agent identities. Fix:")} flair init --agent-id <your-agent>`);
        } else {
          console.log(`  ${render.icons.error} Keys directory exists but no .key files found`);
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair init --agent-id <your-agent>`);
          issues++;
        }

        if (nodeKeyIds.length > 0 && harperResponding) {
          if (pairNotRun) {
            reportPairNotRun("Node key instance check");
          } else {
            const advisory = await readNodeSeedAdvisory({
              nodeKeyIds, keysDir, baseUrl, port: opts.port, resolveHttpPort, resolveOpsPort,
            });
            if (advisory) console.log(`  ${render.icons.info} ${advisory}`);
          }
        }
      }
    } else {
      console.log(`  ${render.icons.error} Keys directory missing: ${render.wrap(render.c.dim, escapeTerminalText(keysDir))}`);
      console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair init --agent-id <your-agent>`);
      issues++;
    }

    // Agent key files must be owner-only on POSIX (flair#3077). Read-only:
    // this never changes a file. It covers the standard `resolveKeyPath` locations,
    // not only the default keys directory.
    if (!keyModesUnsupported()) {
      const modeScan = scanAgentKeyModes();
      for (const { dir, code } of modeScan.unreadable) {
        if (keysDirUnreadable && sameKeyDir(dir, keysDir)) continue;
        issues++;
        console.log(`  ${render.icons.warn} agent key directory ${render.wrap(render.c.dim, escapeTerminalText(dir))} could not be read (${code}) — key file modes not checked`);
      }
      for (const finding of modeScan.findings) {
        issues++;
        console.log(`  ${render.icons.warn} ${render.wrap(render.c.yellow, escapeTerminalText(formatKeyModeFinding(finding)))}`);
      }
    }

    // 3. Config file (flair#1514) — same resolution Harper uses: cwd, then
    // the component/package dir, then ~/.flair. Looking only at
    // ~/.flair/config.yaml printed "using defaults" on wrapper-launched
    // component dirs whose real config is ~/agents/flair/config.yaml.
    const configLookup = {
      cwd: process.cwd(),
      homeDir: resolveHome(),
      componentDir: flairPackageDir(),
    };
    const cfgPath = resolveFlairConfigYaml(configLookup);
    if (cfgPath) {
      const savedPort = readPortFromYamlFile(cfgPath) ?? readPortFromConfig();
      console.log(`  ${render.icons.ok} Config: ${render.wrap(render.c.dim, cfgPath)} ${render.wrap(render.c.dim, `(port: ${savedPort ?? "default"})`)}`);
    } else {
      const tried = flairConfigYamlCandidates(configLookup);
      console.log(`  ${render.icons.warn} No config file at ${render.wrap(render.c.dim, tried[0] ?? configPath())} — using defaults`);
      if (tried.length > 1) {
        console.log(`     ${render.wrap(render.c.dim, `also tried: ${tried.slice(1).join(", ")}`)}`);
      }
    }

    // 3b. Ops API bind (flair#670) — report-only finding, never auto-fixed.
    // Rebinding the ops API requires a Harper restart to take effect, so
    // `doctor --fix` deliberately does not touch it here; the fix is
    // `flair init` (re-run, then `flair restart` to apply it) or a manual
    // harper-config.yaml edit + restart. flair#827: re-running `flair init`
    // used to regenerate ~/.flair/admin-pass unconditionally, desyncing it
    // from Harper's already-persisted credential and breaking admin auth on
    // the very re-run this remedy prescribed — resolveInitAdminPasswordSource
    // (see its doc comment) now reuses the existing password instead, so this
    // remedy is safe to follow on a working install.
    try {
      const finding = opsApiBindFinding(readHarperConfig(defaultDataDir()));
      if (finding?.allInterfaces) {
        console.log(`  ${render.icons.error} ${finding.message}`);
        console.log(`     ${render.wrap(render.c.dim, finding.remedy)}`);
        issues++;
      }
    } catch { /* best-effort — don't fail doctor over a malformed harper-config.yaml */ }

    // 3b2. Admin-pass vs persisted Harper user (flair#837) — report-only,
    // never `--fix`. File missing + hdb_user still in the data dir is the
    // state bare `init` used to "fix" by writing a fresh file that 401s.
    // The remedy names the two exits: `--admin-pass-file` / `--reset-admin-pass`.
    try {
      const dataDir = defaultDataDir();
      let persistedAdminUser: boolean | null;
      try {
        persistedAdminUser = detectPersistedAdminUser(dataDir);
      } catch {
        persistedAdminUser = null;
      }
      if (persistedAdminUser === null) {
        issues++;
        console.log(
          `  ${render.icons.warn} ${render.wrap(
            render.c.yellow,
            `could not read the Harper system database under ${dataDir} to tell whether an admin user is persisted — not assessing the admin-pass desync`,
          )}`,
        );
      } else {
        const finding = adminPassDesyncFinding({
          adminPassFileExists: existsSync(defaultAdminPassPath()),
          persistedAdminUser,
          dataDir,
          adminPassPath: defaultAdminPassPath(),
        });
        if (finding?.flagged) {
          console.log(`  ${render.icons.error} ${finding.message}`);
          console.log(`     ${render.wrap(render.c.dim, finding.remedy)}`);
          issues++;
        }
      }
    } catch { /* best-effort — a missing data dir is not a doctor crash */ }

    // 3c. Ops-socket permission posture (flair#763) — report-only, never
    // auto-fixed. Re-tightening a live socket needs a restart, so the remedy is
    // `flair init`/restart (which re-applies the posture), not a `doctor --fix`.
    // Only assessed when the socket exists (Harper has booted at least once).
    try {
      const socketPath = join(defaultDataDir(), "operations-server");
      if (existsSync(socketPath)) {
        const dirMode = statSync(dirname(socketPath)).mode;
        const socketMode = statSync(socketPath).mode;
        const groupOptIn = !!(process.env.FLAIR_SOCKET_GROUP && process.env.FLAIR_SOCKET_GROUP.trim().length > 0);
        const verdict = classifyOpsSocketPosture(dirMode, socketMode, groupOptIn);
        if (verdict.flagged) {
          console.log(`  ${render.icons.error} Ops socket permissions: ${verdict.reason}`);
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair init ${render.wrap(render.c.dim, "(re-applies the 0700 dir / 0600 socket posture on next start; set FLAIR_SOCKET_GROUP for deliberate multi-user access)")}`);
          issues++;
        }
      }
    } catch { /* best-effort — a stat failure shouldn't fail doctor */ }

    // 3d. The URL this instance tells the world to use (flair#1005, flair#1000).
    //
    // Asks the instance for its OWN discovery document rather than inferring
    // anything from config: /OAuthMetadata's `issuer` is the exact field that was
    // wrong in flair#1000, and it is the only thing that proves what a client
    // will actually be handed. describePublicUrlFinding (src/component-env.ts) is
    // pure decision logic, unit-tested, and documents in its own header why the
    // detectable condition is DRIFT rather than "unset on a public instance" —
    // doctor reaches this instance over loopback and cannot observe whether it is
    // also reachable at a public address.
    if (harperResponding) {
      let advertisedIssuer: string | null = null;
      try {
        const res = await fetch(`${baseUrl}/OAuthMetadata`, { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const doc = (await res.json()) as { issuer?: unknown };
          if (typeof doc?.issuer === "string" && doc.issuer !== "") advertisedIssuer = doc.issuer;
        }
      } catch { /* unreachable/unparseable → null → the finding is skipped, not passed */ }

      // The component directory for a local install is the flair package itself:
      // `flair start` spawns `harper run .` with cwd = flairPackageDir().
      // That path is often inside node_modules on an npm install-g; doctor still
      // READs it for drift detection, but describePublicUrlFinding never names
      // it as the fix (flair#1313 — wiped on every upgrade).
      const componentEnvPath = join(flairPackageDir(), COMPONENT_ENV_FILENAME);
      let componentEnvText: string | null = null;
      try {
        if (existsSync(componentEnvPath)) componentEnvText = readFileSync(componentEnvPath, "utf-8");
      } catch { /* unreadable → treat as absent */ }
      const componentEnvValue = readEnvValue(componentEnvText, PUBLIC_URL_KEY);
      const componentMcpIssuer = readEnvValue(componentEnvText, MCP_ISSUER_KEY);

      const finding = describePublicUrlFinding({
        advertisedIssuer,
        componentEnvValue,
        processEnvValue: process.env.FLAIR_PUBLIC_URL ?? null,
        componentEnvPath,
      });
      if (finding) {
        const icon =
          finding.icon === "ok" ? render.icons.ok
          : finding.icon === "warn" ? render.icons.warn
          : render.icons.error;
        console.log(`  ${icon} ${finding.message}`);
        if (finding.fixHint) console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${finding.fixHint}`);
        if (finding.isIssue) issues++;
      }

      const mcpRedirectFinding = httpHeld
        ? null
        : await readTargetMcpRedirectFinding(() =>
          api("GET", "/HealthDetail", undefined, {
            baseUrl,
            keysDir: defaultKeysDir(),
            ...(opts.agent ? { agentId: opts.agent, agentIdSource: "flag" } : {}),
          }),
        );
      if (httpHeld) reportPairNotRun("MCP OAuth redirect");
      if (mcpRedirectFinding) {
        console.log(`  ${mcpRedirectFinding.isIssue ? render.icons.error : render.icons.warn} ${mcpRedirectFinding.message}`);
        if (mcpRedirectFinding.fixHint) console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${mcpRedirectFinding.fixHint}`);
        if (mcpRedirectFinding.isIssue) issues++;
      }

      // flair#2283: share enable's discovery discriminator and infer report severity locally.
      const discovery = await discriminateMcpOAuthDiscovery(baseUrl, {
        expectedIssuers: [componentMcpIssuer, componentEnvValue, process.env.FLAIR_MCP_ISSUER, process.env.FLAIR_PUBLIC_URL].filter(
          (issuer): issuer is string => typeof issuer === "string" && issuer.trim() !== "",
        ),
      });
      const discoveryReport = reportMcpOAuthDiscovery(discovery, mcpOAuthEnabledFromComponentEnv(componentEnvText, process.env));
      const discoveryIcons: Record<McpOAuthDiscoverySeverity, string> = {
        ok: render.icons.ok,
        info: render.icons.info,
        warn: render.icons.warn,
        error: render.icons.error,
      };
      discoveryReport.lines.forEach((line, index) => {
        console.log(index === 0 ? `  ${discoveryIcons[discoveryReport.severity]} ${line}` : `     ${line}`);
      });
      if (discoveryReport.severity === "error") issues++;
    } else {
      console.log(`  ${render.icons.warn} MCP OAuth redirect: cannot verify target configuration`);
    }

    // 4. Embeddings check — REAL semantic round-trip (only if Harper is responding).
    //
    // The dead-simple `{ q: "test" }` probe used to pass even when embeddings were
    // not loaded: SemanticSearch falls back to keyword-only scan, and an
    // unauthenticated probe 401s → "cannot verify" → no issue counted. A clean-VM
    // dogfood found semantic search DEAD out of the box (sudo/root-owned install
    // can't write the models symlink → EACCES) while `flair doctor` reported
    // "no issues found". This now stores a memory with a distinctive phrase and
    // searches for a PARAPHRASE (no shared keywords). If the top result isn't
    // recovered by MEANING, recall-by-meaning is broken and doctor FAILS LOUDLY.
    if (harperResponding && httpHeld) {
      reportPairNotRun("Embeddings");
    } else if (harperResponding) {
      const semanticStatus = await verifySemanticSearch(baseUrl, opts.agent, defaultKeysDir());
      switch (semanticStatus.state) {
        case "ok":
          console.log(`  ${render.icons.ok} Embeddings: semantic search operational ${render.wrap(render.c.dim, `(paraphrase recall verified, score ${semanticStatus.score.toFixed(2)})`)}`);
          break;
        case "degraded":
          // LOUD failure — never report all-clear when recall-by-meaning is dead.
          console.log(`  ${render.icons.error} Semantic search DEGRADED ${render.wrap(render.c.dim, `— ${semanticStatus.detail}`)}`);
          console.log(`     ${render.wrap(render.c.red, "Embeddings are not loaded; recall-by-meaning will NOT work.")}`);
          console.log(`     ${render.wrap(render.c.dim, "Common cause: the embeddings component lacks write access (sudo/root global installs).")}`);
          console.log(`     ${render.wrap(render.c.dim, "See:")} docs/troubleshooting.md ${render.wrap(render.c.dim, "→ \"Semantic search DEGRADED\"")}`);
          issues++;
          break;
        case "failed":
          // flair#1501: a rejected signature is LOUD. It is either a real auth
          // defect (the key is unregistered or stale) or a doctor defect, and
          // both need a person — never soften it to "not verified". The detail
          // names the identity and key path the probe signed with.
          console.log(`  ${render.icons.error} Embeddings: probe rejected ${render.wrap(render.c.dim, `— ${semanticStatus.detail}`)}`);
          console.log(`     ${render.wrap(render.c.dim, "Fix: register this key on the instance (`flair agent add <id>`) or pass --agent <a registered agent id>.")}`);
          issues++;
          break;
        case "skipped": {
          // Could not run the round-trip. Don't claim all-clear — surface that
          // the check was skipped, but don't count it as a hard issue since
          // the user may simply not have an agent yet.
          //
          // flair#1023: the remedy is chosen from the classified reason
          // (embeddingsSkipRemedy, src/doctor-client.ts) instead of being
          // printed unconditionally. A key that will not decode gets no
          // "pass --agent" advice, because following it changes nothing.
          console.log(`  ${render.icons.warn} Embeddings: not verified ${render.wrap(render.c.dim, `(${semanticStatus.detail})`)}`);
          const remedy = embeddingsSkipRemedy(semanticStatus.reason);
          if (remedy) console.log(`     ${render.wrap(render.c.dim, remedy)}`);
          break;
        }
      }
    }


    // 4b. Audit-log positive control (flair#970) — REAL write→read_audit_log
    // round-trip, only if Harper is responding. `describe_table` reporting
    // `audit: true` proves nothing: a node that joined or resynced via
    // cluster base copy holds zero audit history while reporting audit
    // enabled and answering read_audit_log with clean empty (harper#2212).
    // So doctor writes probe rows and asserts their audit entries come back —
    // never trusts the flag. Same ok/degraded/skipped discipline as the
    // embeddings check above: skipped is rendered UNVERIFIED, never as a pass.
    if (harperResponding) {
      // read_audit_log only exists on the ops API (its own port), which the
      // agent's Ed25519 header cannot authenticate — resolve the local admin
      // credential (env or ~/.flair/admin-pass; never prompts). A file with
      // unsafe permissions throws — that is "could not probe", not "broken".
      if (probedCredIssue) {
        console.log(`  ${render.icons.warn} Audit log: UNVERIFIED (could not probe — ${probedCredIssue})`);
      } else if (probedRead?.kind === "not-run") {
        // flair#2520: the pair-refused target the instance-identity section
        // also uses (and the roster and home sections, unless a --fix step
        // makes them verify again); name why and the remedy, and count it. This
        // section's diagnostic read does not run.
        issues++;
        console.log(`  ${render.icons.warn} Audit log: NOT RUN — ${probedRead.reason}`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${probedRead.remedy}`);
      } else if (httpHeld) {
        // flair#2526: the probe writes through the HTTP port, which is not
        // proven, so nothing credentialed goes to it.
        reportPairNotRun("Audit log");
      } else {
        // A verified target, or null with no admin credential. With none,
        // verifyAuditLog answers its no-credential/no-agent skip before it would
        // address the ops URL, so the empty URL is never fetched.
        const auditStatus = await verifyAuditLog(
          baseUrl,
          opts.agent,
          defaultKeysDir(),
          probedRead ? `http://127.0.0.1:${probedRead.opsPort}` : "",
          resolveAdminUser(undefined),
          probedAdminPass,
        );
        switch (auditStatus.state) {
          case "ok":
            // Present-tense claim ONLY (see AuditVerifyResult): the probe
            // proves the log records writes NOW — never that history is
            // complete. Overclaiming here would rebuild the false trust
            // anchor this check exists to kill, one layer up.
            console.log(`  ${render.icons.ok} Audit log: recording (verified now) ${render.wrap(render.c.dim, "(verifies current recording, not history — a resynced node's audit has a hard start boundary at its copy time)")}`);
            break;
          case "degraded":
            if (auditStatus.cause === "disabled") {
              console.log(`  ${render.icons.error} Audit log DISABLED ${render.wrap(render.c.dim, `— ${auditStatus.detail}`)}`);
              console.log(`     ${render.wrap(render.c.dim, "Fix: enable logging.auditLog in the ROOT harperdb-config.yaml (the Harper instance config, NOT flair's component config.yaml), then restart Harper.")}`);
            } else {
              console.log(`  ${render.icons.error} Audit log NOT RECORDING ${render.wrap(render.c.dim, `— ${auditStatus.detail}`)}`);
              console.log(`     ${render.wrap(render.c.red, "Audit reports as enabled, but fresh writes produced no audit entries — do not treat the audit log as a record of what happened.")}`);
              console.log(`     ${render.wrap(render.c.dim, "On a node that joined or resynced via cluster base copy, audit history has a hard start boundary at copy time (harper#2212) — \"no history\" does not mean \"nothing happened\".")}`);
              console.log(`     ${render.wrap(render.c.dim, "Check logging.auditLog in the ROOT harperdb-config.yaml (not flair's component config.yaml), then restart Harper.")}`);
            }
            issues++;
            break;
          case "failed":
            // Same loud discipline as the embeddings probe above (flair#1501).
            console.log(`  ${render.icons.error} Audit log: probe rejected ${render.wrap(render.c.dim, `— ${auditStatus.detail}`)}`);
            console.log(`     ${render.wrap(render.c.dim, "Fix: register this key on the instance (`flair agent add <id>`) or pass --agent <a registered agent id>.")}`);
            issues++;
            break;
          case "skipped":
            // An unrun check must not look like a pass — UNVERIFIED, visually
            // distinct from ok, but not a hard issue (mirrors the embeddings
            // skip: the operator may simply have no agent or no local admin
            // credential on this box).
            console.log(`  ${render.icons.warn} Audit log: UNVERIFIED (could not probe — ${auditStatus.detail})`);
            break;
        }
      }
    }

    // 4c. Instance identity (flair#1883). A hub's identity is ONE
    // `flair.Instance` row, and the pairing-cleanup sweep reads its role from
    // that row. More than one row means there is no canonical identity — the
    // state a hub lands in when `GET /FederationInstance` find-or-creates a
    // spoke row and `flair init --remote` inserted a second one (which is why
    // the sweep could find no hub role and never clean up). A
    // `flair_pair_initiator` role on an instance whose identity row is not a
    // hub is the same debris seen from the other side. Both are read from the
    // instance itself, so they need the ops API — same admin credential as the
    // audit check above. A read that does not happen is UNVERIFIED: never a
    // pass, and never a fabricated finding. The two reads are separate, so the
    // states are separate too (flair#1883 round 2): rows read but list_roles
    // unreadable leaves the pairing-role check UNVERIFIED while the row facts
    // are still reported — a green line would claim a check that did not run.
    if (harperResponding) {
      if (probedCredIssue) {
        console.log(`  ${render.icons.warn} Instance identity: UNVERIFIED (could not probe — ${probedCredIssue})`);
      } else if (probedRead?.kind === "not-run") {
        // flair#2520: the pair-refused target the audit-log section also uses
        // (and the roster and home sections, unless a --fix step makes them
        // verify again); name why and the remedy, and count it. This section's
        // diagnostic read does not run.
        issues++;
        console.log(`  ${render.icons.warn} Instance identity: NOT RUN — ${probedRead.reason}`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${probedRead.remedy}`);
      } else if (probedRead === null) {
        // No admin credential: the Instance table cannot be read, and no ops
        // endpoint is addressed. Same UNVERIFIED state as before the target was
        // shared.
        console.log(`  ${render.icons.warn} Instance identity: UNVERIFIED (could not read the Instance table via the ops API)`);
      } else {
        const probe = await probeInstanceIdentity({
          opsUrl: `http://127.0.0.1:${probedRead.opsPort}`,
          credentials: { user: resolveAdminUser(undefined), pass: probedAdminPass ?? "" },
        });
        if (probe.rows === null) {
          console.log(`  ${render.icons.warn} Instance identity: UNVERIFIED (could not read the Instance table via the ops API)`);
        } else {
          // The lines — and therefore the pairing-role state — are built in
          // `instanceIdentityLines`, so "an unread pairing-role check is never
          // silent" is a property of the lines and not of this call site: a row
          // finding and the pairing-role UNVERIFIED status print as two lines
          // from one call (flair#1883 round 5).
          for (const line of instanceIdentityLines({ rows: probe.rows, roleNames: probe.roleNames })) {
            const icon =
              line.level === "ok" ? render.icons.ok : line.level === "warn" ? render.icons.warn : render.icons.error;
            console.log(`  ${icon} ${line.level === "fail" ? line.text : render.wrap(render.c.dim, line.text)}`);
            if (line.fix) console.log(`     ${render.wrap(render.c.dim, line.fix)}`);
            if (line.level === "fail") issues++;
          }
        }
      }
    }

    // 4d. Agent account: the flair_agent role and the flair-agent user that
    // successful provisioning creates (src/lib/flair-agent-role.ts), read through
    // the ops API with the admin credential the Instance identity check uses.
    // When the instance refuses that credential on the initial probe, this check
    // reports NOT RUN with the refusal's reason.
    if (harperResponding) {
      if (probedCredIssue) {
        console.log(`  ${render.icons.warn} Agent account: UNVERIFIED (could not probe — ${probedCredIssue})`);
      } else if (probedRead?.kind === "not-run") {
        console.log(`  ${render.icons.warn} Agent account: NOT RUN — ${probedRead.reason}`);
      } else if (probedRead === null) {
        console.log(`  ${render.icons.warn} Agent account: UNVERIFIED (could not read roles and users via the ops API)`);
      } else {
        let problems: FlairAgentAccountProblem[] | null = null;
        let readError = "";
        try {
          problems = await readFlairAgentAccountProblems(
            doctorOpsOperation(effectivePort, probedRead.opsPort, resolveAdminUser(undefined), probedAdminPass ?? ""),
          );
        } catch (err: unknown) {
          readError = err instanceof Error ? err.message : String(err);
        }
        if (problems === null) {
          console.log(`  ${render.icons.warn} Agent account: UNVERIFIED (${readError})`);
        } else if (problems.length === 0) {
          console.log(`  ${render.icons.ok} Agent account: ${render.wrap(render.c.dim, "flair_agent role and active flair-agent user present")}`);
        } else {
          issues++;
          console.log(`  ${render.icons.error} Agent account: ${describeFlairAgentAccountProblems(problems)}`);
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${flairAgentAccountRemedy(problems)}`);
        }
      }
    }

    // 5. Stale PID file (detects changes observed during step 5 before
    // unlinking; a replacement after the final check can still be removed).
    const dataDir = defaultDataDir();
    const pidFile = join(dataDir, "hdb.pid");
    const step5PidRead = await readDoctorPidFile(pidFile);
    if (step5PidRead.kind === "unreadable" && !(pidStateUnknown && pidFile === pidFile0)) {
      console.log(`  ${render.icons.warn} PID file could not be read: ${render.wrap(render.c.dim, pidFile)} (${step5PidRead.code}) — skipping`);
    }
    const stalePid = step5PidRead.kind === "parsed" ? step5PidRead.pid : null;
    const pidContent = step5PidRead.kind === "parsed" ? step5PidRead.raw : null;
    if (stalePid !== null) {
      const { lstatSync, unlinkSync } = await import("node:fs");
      let beforeStat: ReturnType<typeof lstatSync> | null = null;
      try { beforeStat = lstatSync(pidFile); } catch { beforeStat = null; }
      try {
        process.kill(stalePid, 0);
        if (harperResponding) {
          console.log(`  ${render.icons.ok} PID file: ${render.wrap(render.c.dim, pidFile)} ${render.wrap(render.c.dim, `(process ${pidContent} is alive)`)}`);
        }
        // If not responding, we already reported the issue in step 1
      } catch (error) {
        // Only ESRCH means there is no such process. Any other error, such as
        // EPERM for a process that belongs to another user, means the process
        // may exist, so the file is not reported stale and --fix keeps it.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH") {
          console.log(`  ${render.icons.warn} PID file: ${render.wrap(render.c.dim, pidFile)} ${render.wrap(render.c.dim, `(process ${pidContent} could not be checked: ${code ?? "unknown error"})`)} — left in place`);
          console.log(`     ${render.wrap(render.c.dim, "Check:")} ps -o user=,command= -p ${stalePid} ${render.wrap(render.c.dim, "(if it is not this install's Harper, remove the file and run flair restart)")}`);
        } else {
          console.log(`  ${render.icons.error} Stale PID file: ${render.wrap(render.c.dim, pidFile)} ${render.wrap(render.c.dim, `(process ${pidContent} is dead)`)}`);
          if (autoFix) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would remove:")} ${pidFile}`);
            } else {
              // Recheck the PID file before unlinking.
              let afterStat: ReturnType<typeof lstatSync> | null = null;
              try { afterStat = lstatSync(pidFile); } catch { afterStat = null; }
              const recheck = await readDoctorPidFile(pidFile);
              const sameIdentity =
                beforeStat !== null &&
                afterStat !== null &&
                beforeStat.dev === afterStat.dev &&
                beforeStat.ino === afterStat.ino;
              const sameContents = recheck.kind === "parsed" && recheck.pid === stalePid && recheck.raw === pidContent;
              if (sameIdentity && sameContents) {
                try {
                  unlinkSync(pidFile);
                  console.log(`     ${render.icons.ok} Removed stale PID file`);
                  fixed++;
                } catch (unlinkErr) {
                  if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkErr;
                }
              } else {
                console.log(`     ${render.wrap(render.c.dim, "Skipped removing PID file (could not be confirmed unchanged)")}`);
              }
            }
          } else {
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} rm ${pidFile} && flair restart`);
          }
          issues++;
        }
      }
    }

    // 6. Data directory
    if (existsSync(dataDir)) {
      console.log(`  ${render.icons.ok} Data directory: ${render.wrap(render.c.dim, dataDir)}`);
    } else {
      // Check ~/harper/ (common alternative)
      const altDir = join(resolveHome(), "harper");
      if (existsSync(altDir)) {
        console.log(`  ${render.icons.warn} Data at ${render.wrap(render.c.dim, "~/harper/")} (not ${render.wrap(render.c.dim, "~/.flair/data")}) — old install location`);
      } else {
        console.log(`  ${render.icons.error} No data directory found`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair init --agent-id <your-agent>`);
        issues++;
      }
    }

    // 7. Client integration (flair#588) — the first 6 checks diagnose the
    // SERVER side. This diagnoses whether Flair is actually wired to a real
    // client: for MCP clients (Claude Code, Codex, Gemini, Cursor,
    // Antigravity) the MCP block present + reachable + the configured agent
    // genuinely registered; for pi (a NATIVE EXTENSION host — flair#1342) the
    // pi-flair reference in pi's own settings, including the flair#1346
    // npm:-under-"extensions" trap; plus CLAUDE.md (Claude Code) and the
    // SessionStart hook (Claude Code + Codex — flair#1148). Reuses
    // detectClients() rather than reimplementing client detection.
    console.log(`\n  ${render.wrap(render.c.bold, "Client integration")}`);

    // Prompt y/N before a content-editing fix, but only when interactive —
    // in a non-TTY context (CI, scripts) --fix itself is the consent signal,
    // matching how doctor's other --fix branches already behave unprompted.
    // Mirrors the confirm pattern at `flair fabric upgrade` (~line 6258).
    async function confirmFix(question: string): Promise<boolean> {
      if (!process.stdin.isTTY) return true;
      const { createInterface } = await import("node:readline");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer: string = await new Promise((res) =>
        rl.question(question, (a) => { rl.close(); res(a); }),
      );
      return /^y(es)?$/i.test(answer.trim());
    }

    const detectedClients = detectClients().filter((c) => c.detected);
    // flair#1439 — install-health (MCP, FLAIR_URL, CLAUDE.md, SessionStart
    // hook, verified-read plan, keys classification, launchd) is the same
    // catalog upgrade asserts. Adding a check to DOCTOR_CHECK_IDS widens
    // both. Extra doctor UX (pi, --fix, execution probe, continuity,
    // agent registration) stays below and does not redefine those checks.
    //
    // flair#1573 slice b — launchd management is diagnosed + repaired by its
    // own section below (planLaunchdRepairFor / repairLaunchdManagement), not
    // by the install-health catalog. The catalog's launchd check stays for
    // `upgrade` (flair#1022), but doctor would otherwise double-count the same
    // drift (catalog "detached" fail + repair "regenerate"/"adopt"/"refuse").
    const doctorCatalogIds = DOCTOR_CHECK_IDS.filter((id) => id !== "launchd-management");
    const doctorCtx = {
      homeDir: resolveHome(),
      cwd: process.cwd(),
      detectedClientIds: detectedClients.map((c) => c.id),
      keysDir,
      keyAgentIds,
      agentFlag: typeof opts.agent === "string" ? opts.agent : undefined,
      workerThreads,
      dataDir: defaultDataDir(),
    };
    const catalogBefore = runDoctorChecks(doctorCtx, { catalogIds: doctorCatalogIds });
    // flair#1834 PR-H: a hook file on disk IS the wiring — the same rule the
    // hook arms below apply. A SessionStart hook wired in ~/.claude/settings.json
    // (or ~/.codex/hooks.json) is a Flair client integration even when the MCP
    // server is configured PROJECT-scoped (a project's .mcp.json) rather than in
    // ~/.claude.json — and even when the harness binary is not on this shell's
    // PATH. Without this the whole section was skipped outright ("No MCP client
    // detected") and a HOLD on that wired hook was silently missed. Presence-only
    // here (probe:false); the arms below run the bounded execution probe.
    const anyWiredSessionStartHook =
      inspectSessionStartHook(resolveHome(), { settingsPath: hookSettingsPath(resolveHome(), "claude-code"), probe: false }).present ||
      inspectSessionStartHook(resolveHome(), { settingsPath: hookSettingsPath(resolveHome(), "codex"), probe: false }).present;
    if (detectedClients.length === 0 && !anyWiredSessionStartHook) {
      console.log(`  ${render.icons.info} No MCP client detected — skipping client-integration checks`);
    } else {
      let claudeCodeAgentId: string | undefined;
      let codexAgentId: string | undefined;
      let anyKnownAgentId: string | undefined;

      // `doctor --fix` writes client configs through the same wire functions
      // init does, so it owes the user the same warning when the spec it would
      // write cannot be pinned (flair#907).
      if (autoFix) {
        const pinWarning = unpinnedSpecWarning();
        if (pinWarning) {
          for (const line of pinWarning.split("\n")) console.log(`  ${render.icons.warn} ${line}`);
        }
      }

      for (const client of detectedClients) {
        // A detected client is diagnosed according to its kind. MCP clients get the MCP-block treatment below; pi (a native-extension host) gets a check of its own settings files: the first pi-flair wiring found (a file-path wiring is checked for a missing path), every npm: pi-flair spec under "extensions", and a settings file that cannot be read as a JSON object. A detected pi with no pi-flair entry and nothing misplaced or unreadable renders as info.
        if (client.kind !== "mcp") {
          const piReport = checkPiFlairWiring(resolveHome(), process.cwd());
          const userSettingsPath = piReport.settingsPath;
          // --fix acts on the USER file only: a project-scope misplaced entry is
          // named with a manual remedy and never counted as fixed.
          const userMisconfigured = piReport.misconfigured.filter((m) => m.path === userSettingsPath);
          // A settings file that exists but cannot be read as a JSON object is
          // not "not wired" — report it and count it as an issue.
          for (const u of piReport.unreadable) {
            const what =
              u.code === undefined ? "could not be read as a JSON object" : `could not be read (${u.code})`;
            console.log(`  ${render.icons.error} pi: ${escapeTerminalText(u.path)} ${what}; pi wiring in this file was not checked`);
            issues++;
          }
          const userUnreadable = piReport.unreadable.some((u) => u.path === userSettingsPath);
          if (piReport.wired) {
            const viaPath = piReport.wiredVia === "extension-path";
            if (viaPath && piReport.extensionPathExists === false) {
              console.log(`  ${render.icons.error} pi: wired via ${render.wrap(render.c.dim, escapeTerminalText(piReport.spec!))} in ${render.wrap(render.c.dim, escapeTerminalText(piReport.wiredIn!))}, but ${piReport.extensionPathInvalid ? "that entry is not a valid file path" : "that path does not exist"}`);
              issues++;
            } else {
              const pin = viaPath ? piReport.spec : piReport.pinnedVersion ?? piReport.spec;
              if (piReport.wiredIn === userSettingsPath) {
                console.log(`  ${render.icons.ok} pi: wired in ${render.wrap(render.c.dim, escapeTerminalText(piReport.wiredIn!))} (${escapeTerminalText(pin!)})`);
              } else {
                // A project settings file: doctor does not check whether pi
                // loads it, so this is reported as info, never as a pass.
                console.log(`  ${render.icons.info} pi: wired in ${render.wrap(render.c.dim, escapeTerminalText(piReport.wiredIn!))} (${escapeTerminalText(pin!)}), a project settings file; doctor does not check whether pi loads it`);
              }
            }
          } else if (piReport.misconfigured.length === 0 && piReport.unreadable.length === 0) {
            console.log(`  ${render.icons.info} pi: detected; no recognized pi-flair npm package or file-path extension in checked settings — optional (${render.wrap(render.c.dim, escapeTerminalText(piReport.settingsPath))})`);
          }
          for (const m of piReport.misconfigured) {
            const remedy = m.path === userSettingsPath ? "(flair doctor --fix)" : '— move it to "packages" in that file';
            console.log(`  ${render.icons.error} pi: ${escapeTerminalText(m.entry)} is under "extensions" in ${render.wrap(render.c.dim, escapeTerminalText(m.path))}; Flair wires pi-flair under "packages" ${remedy}`);
            issues++;
          }
          if (autoFix && userMisconfigured.length > 0 && !userUnreadable) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would attempt to remove the pi-flair spec(s) under extensions and write or refresh one packages entry in")} ${escapeTerminalText(userSettingsPath)}`);
            } else {
              const proceed = await confirmFix(`  Try to remove the pi-flair spec(s) under "extensions" and write or refresh one "packages" entry in ${escapeTerminalText(userSettingsPath)}? [y/N] `);
              if (!proceed) {
                console.log(`     Skipped.`);
              } else {
                const fixAgentId = resolveFixAgentId({
                  optsAgent: opts.agent,
                  envAgentId: process.env.FLAIR_AGENT_ID,
                  anyKnownAgentId,
                  keyAgentIds,
                  keysDir: defaultKeysDir(),
                });
                if (!fixAgentId) {
                  console.log(`     ${render.icons.warn} Cannot auto-fix pi: no single agent identity resolved — pass --agent <id>`);
                } else {
                  const wireEnv = { FLAIR_AGENT_ID: fixAgentId, FLAIR_URL: resolveWireFlairUrl(undefined, baseUrl) };
                  const wireResult = wirePi(wireEnv);
                  // wirePi can report ok without moving anything (a hold), so
                  // count the reduction in misplaced specs — re-read the USER file.
                  const reread = piFixedFromReread(userMisconfigured.length, readPiSettingsText(userSettingsPath));
                  if (!reread.readable) {
                    console.log(`     ${render.icons.warn} ${escapeMessageLines(wireResult.message)}`);
                    console.log(`     ${render.icons.warn} Could not re-read ${escapeTerminalText(userSettingsPath)} — not counting a fix`);
                  } else {
                    fixed += reread.fixed;
                    console.log(`     ${wireResult.ok && reread.fixed === userMisconfigured.length ? render.icons.ok : render.icons.warn} ${escapeMessageLines(wireResult.message)}`);
                  }
                }
              }
            }
          }
          continue;
        }

        const block = readClientMcpBlock(client.id, resolveHome());
        if (client.id === "claude-code" && block.agentId) claudeCodeAgentId = block.agentId;
        if (client.id === "codex" && block.agentId) codexAgentId = block.agentId;
        if (block.agentId) anyKnownAgentId = anyKnownAgentId ?? block.agentId;

        if (!block.present) {
          // flair#989: this client is DETECTED (binary/config on the box) but
          // was never wired to Flair — the user did not opt into it. That is
          // not an install FAILURE, so it renders as info, never a ✗, and is
          // not counted (the catalog's opt-in mcp-block check owns the count).
          // `--fix` still offers to wire it, on the user's y/N consent.
          console.log(`  ${render.icons.info} ${client.label}: detected but not wired to Flair — optional (no Flair MCP server in ${render.wrap(render.c.dim, block.configPath)})`);
          if (autoFix) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would wire")} ${client.label} (writes ${block.configPath})`);
            } else {
              const proceed = await confirmFix(`  Wire ${client.label} now? [y/N] `);
              if (!proceed) {
                console.log(`     Skipped.`);
              } else {
                // flair#802b: fall back to the sole locally-keyed agent when
                // nothing else identifies one — the only case doctor can
                // infer without being told (see inferSoleAgentId's doc
                // comment in doctor-client.ts for why 0/2+ keys don't guess).
                // flair#1193: resolveFixAgentId additionally refuses a
                // node-scoped federation id from ANY source (inference, env,
                // or a wired block a prior buggy run may have poisoned) — a
                // node id can't sign, so wiring it would authenticate the
                // connector as a phantom unregistered node.
                const fixAgentId = resolveFixAgentId({
                  optsAgent: opts.agent,
                  envAgentId: process.env.FLAIR_AGENT_ID,
                  anyKnownAgentId,
                  keyAgentIds,
                  keysDir: defaultKeysDir(),
                });
                if (!fixAgentId) {
                  if (keyAgentIds.length > 1) {
                    console.log(`     ${render.icons.warn} Cannot auto-wire ${client.label}: multiple agents found (${[...keyAgentIds].sort().join(", ")}) — pass --agent <id> to choose which one`);
                  } else {
                    console.log(`     ${render.icons.warn} Cannot auto-wire ${client.label}: no agent identity found in keys/ — run \`flair init --agent <name>\` or \`flair agent add <name>\` before wiring a connector`);
                  }
                } else {
                  const wireEnv = { FLAIR_AGENT_ID: fixAgentId, FLAIR_URL: resolveWireFlairUrl(block.flairUrl, baseUrl) };
                  const wireResult =
                    client.id === "claude-code" ? wireClaudeCode(wireEnv) :
                    client.id === "codex" ? wireCodex(wireEnv) :
                    client.id === "gemini" ? wireGemini(wireEnv) :
                    client.id === "antigravity" ? wireAntigravity(wireEnv) :
                    wireCursor(wireEnv);
                  console.log(`     ${wireResult.ok ? render.icons.ok : render.icons.warn} ${wireResult.message}`);
                  if (wireResult.ok) {
                    if (client.id === "claude-code") claudeCodeAgentId = fixAgentId;
                    if (client.id === "codex") codexAgentId = fixAgentId;
                    anyKnownAgentId = anyKnownAgentId ?? fixAgentId;
                  }
                }
              }
            }
          } else {
            // flair#802b: only splice in a concrete --agent if the id isn't
            // already resolvable some other way — an explicit --agent /
            // FLAIR_AGENT_ID / an already-wired client's agent id means bare
            // `--fix` already works, so don't clutter the suggestion.
            const knownAgentId = opts.agent || process.env.FLAIR_AGENT_ID || anyKnownAgentId;
            const agentHint = knownAgentId ? "" : fixCommandAgentHint(keyAgentIds);
            console.log(`     ${render.wrap(render.c.dim, "To wire it (optional):")} flair doctor --fix${agentHint} ${render.wrap(render.c.dim, `(wires ${client.label})`)}`);
          }
          continue;
        }

        console.log(`  ${render.icons.ok} ${client.label}: MCP server configured (${render.wrap(render.c.dim, block.configPath)})`);

        // flair#1287: a block with FLAIR_AGENT_ID but no FLAIR_URL is a
        // WORKING setup — flair-client falls back to its built-in default —
        // and must never be reported as unconfigured. Say which URL applies
        // and keep verifying against it, exactly as for an explicit one.
        const eff = effectiveFlairUrl(block);
        const urlLabel = eff.defaulted ? `${eff.url} (client default)` : eff.url;
        if (eff.defaulted) {
          console.log(`     ${render.icons.info} FLAIR_URL not set — flair-mcp defaults to ${render.wrap(render.c.dim, eff.url)}`);
        }

        const reachable = await probeFlairReachable(eff.url);
        if (!reachable) {
          console.log(`     ${render.icons.warn} FLAIR_URL ${render.wrap(render.c.dim, urlLabel)} not reachable — cannot verify agent registration`);
          continue;
        }
        console.log(`     ${render.icons.ok} FLAIR_URL ${render.wrap(render.c.dim, urlLabel)} reachable`);

        if (httpHeld && targetsProbedHttpPort(eff.url, effectivePort)) {
          reportPairNotRun(`agent '${block.agentId}' registration`, "     ");
          continue;
        }
        const reg = await checkAgentRegistered(eff.url, block.agentId!, defaultKeysDir());
        if (reg.state === "registered") {
          console.log(`     ${render.icons.ok} agent '${block.agentId}' registered`);
        } else if (reg.state === "not-registered") {
          console.log(`     ${render.icons.error} agent '${block.agentId}' is NOT registered on this Flair instance`);
          console.log(`        ${render.wrap(render.c.dim, "Fix:")} flair agent add ${block.agentId}`);
          issues++;
        } else {
          // flair#1023: `reachable` was just established two lines above, so
          // reuse the same self-inconsistency guard the agent gates use
          // rather than echoing a detail that may claim the opposite.
          const finding = describeAgentGateFinding(block.agentId!, reg.state, reg.detail, { instanceReachable: reachable });
          console.log(`     ${render.icons.warn} ${finding?.message ?? `could not verify agent registration (${reg.detail})`}`);
        }
      }

      // flair#1779: `doctor --fix` re-pins a BEHIND MCP-client block the same
      // way it re-pins a behind SessionStart hook. It routes through the ONE
      // guarded writer the upgrade refresh uses (refreshOwnedPins), restricted
      // to the behind wired clients and preserving each block's OWN agent id
      // and FLAIR_URL. ahead/unknown are HELD (already a pass/warn), so only
      // `behind` is written; the catalog delta below counts the fix.
      if (autoFix) {
        const behindMcp = mcpClientPinFindings(resolveHome(), flairCliVersion())
          .filter((f) => f.direction === "behind")
          // flair#1834 A1: key off STRUCTURAL presence (entryExists), not
          // `present` (= agent id set). A behind entry without an identity is
          // still a pin we own and re-pin — the pin-only writer preserves
          // whatever identity the entry carries.
          .filter((f) => f.reading.entryExists);
        if (behindMcp.length > 0) {
          if (dryRun) {
            // flair#1834 A2: derive each dry-run line from the SAME
            // classification the real run uses, so there is never a "Would
            // re-pin" for a target the real run would HOLD or skip.
            for (const f of behindMcp) {
              const id = f.reading.target.id as ClientId;
              const label = ALL_CLIENTS.find((c) => c.id === id)?.label ?? id;
              let dec;
              try {
                const raw = readFileSync(f.reading.target.path, "utf-8");
                dec = id === "codex" ? decideCodexPinOnly(raw, label) : decideJsonPinOnly(raw, label, f.reading.target.path);
              } catch (err) {
                console.log(`     ${render.icons.warn} ${label}: could not read ${f.reading.target.path} (${err instanceof Error ? err.message : String(err)}) — would not re-pin`);
                continue;
              }
              if (dec.result.kind === "repinned") {
                // flair#1834 A2 round 2: `oldPin` is already the full pinned spec
                // (`@tpsdev-ai/flair-mcp@<ver>`); do NOT re-prefix the package.
                // Match the real run's format: `(<oldPin> -> <newPin>)`.
                console.log(`     ${render.wrap(render.c.dim, "Would re-pin the MCP server block in")} ${f.reading.target.path} (${dec.result.oldPin} -> ${dec.result.newPin})`);
              } else if (dec.result.kind === "hold") {
                // Match the real run's HOLD format, which names the client so a
                // multi-client dry-run says which hold is whose.
                console.log(`     ${render.icons.warn} HOLD ${label}: ${dec.result.line ?? "refusing to rewrite this entry"}`);
              } else {
                console.log(`     ${render.icons.warn} ${dec.result.line ?? `${label}: ${dec.result.kind} — would not re-pin`}`);
              }
            }
          } else {
            const overrides = behindMcp.map((f) => {
              const id = f.reading.target.id as ClientId;
              return { kind: "mcp-client" as const, id };
            });
            const results = refreshOwnedPins({ homeDir: resolveHome(), targets: overrides });
            for (const r of results) {
              if (r.target.kind !== "mcp-client") continue;
              // flair#1834 round 3: an attempted-but-skipped fix (e.g. a behind
              // Codex pin until A2 lands) is not a success — never ✓.
              console.log(`     ${render.icons[mcpRepinIcon(r.action, r.ok)]} ${r.message}`);
            }
          }
        }
      }

      // flair#989: the harness-specific checks below (CLAUDE.md, SessionStart
      // hook, continuity, Codex hook) run only for a harness the user actually
      // WIRED — its MCP block is present. A harness merely DETECTED on the box
      // but never opted into owes none of these; flagging them was the false-
      // positive this fix removes. Read the block fresh so a `--fix` that just
      // wired the client during the loop above is reflected here.
      const claudeCodeDetected = detectedClients.some((c) => c.id === "claude-code");
      const claudeCodeConfigured =
        claudeCodeDetected && readClientMcpBlock("claude-code", resolveHome()).present;
      const codexConfigured =
        detectedClients.some((c) => c.id === "codex") && readClientMcpBlock("codex", resolveHome()).present;

      // Claude-Code-specific: CLAUDE.md + SessionStart hook + continuity.
      // Codex has a SessionStart hook too (checked below); CLAUDE.md and
      // continuity stay Claude Code only.
      //
      // flair#989: CLAUDE.md and the SessionStart hook are wiring-dependent —
      // they apply, and can only fail, once Claude Code is WIRED — so they are
      // gated on `claudeCodeConfigured`. Continuity (below) is a separate
      // opt-in that renders "not enabled" as info and never a failure, so it
      // stays gated on mere detection (flair#1324/#1257).
      if (claudeCodeConfigured) {
        const claudeMd = checkClaudeMdBootstrap(process.cwd(), resolveHome());
        if (claudeMd.present) {
          console.log(`  ${render.icons.ok} CLAUDE.md: bootstrap instruction present (${render.wrap(render.c.dim, claudeMd.path!)})`);
        } else {
          console.log(`  ${render.icons.error} CLAUDE.md: bootstrap instruction not found (checked ${render.wrap(render.c.dim, join(process.cwd(), "CLAUDE.md"))} and ${render.wrap(render.c.dim, join(resolveHome(), ".claude", "CLAUDE.md"))})`);
          if (autoFix) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would append bootstrap instruction to")} ${join(process.cwd(), "CLAUDE.md")}`);
            } else {
              const proceed = await confirmFix(`  Add the Flair bootstrap line to ./CLAUDE.md? [y/N] `);
              if (!proceed) {
                console.log(`     Skipped.`);
              } else {
                const fixRes = fixClaudeMdBootstrap(process.cwd());
                console.log(`     ${fixRes.ok ? render.icons.ok : render.icons.warn} ${fixRes.message}`);
              }
            }
          } else {
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(adds the mcp__flair__bootstrap line to ./CLAUDE.md)")}`);
          }
        }
      } // end CLAUDE.md (claudeCodeConfigured)

      // flair#1834 PR-H: a hook file on disk IS the wiring — the same rule as
      // the Codex hook below. A realistic setup keeps the SessionStart hook in
      // ~/.claude/settings.json while the flair MCP server is configured
      // PROJECT-scoped (a project's .mcp.json) rather than in ~/.claude.json.
      // claudeCodeConfigured is then false and the hook never ran — a silently
      // skipped HOLD, the exact state PR-H exists to prevent. Inspect the
      // Claude Code hook whenever one is PRESENT on disk; a
      // `claudeCodeConfigured` box with NO hook still falls through to the
      // "not found / add" report below.
      const claudeHook = inspectSessionStartHook(resolveHome(), { settingsPath: hookSettingsPath(resolveHome(), "claude-code") });
      if (claudeCodeConfigured || claudeHook.present) {
        const hook = claudeHook;
        // flair#1007: presence was never the problem — the failing entry was
        // perfectly well-formed. inspectSessionStartHook() additionally RUNS
        // the registered command (bounded, side-effect-free via
        // FLAIR_HOOK_PROBE) so doctor can tell "wired" from "wired and still
        // works", and reports the shell-level silencing separately so an
        // already-installed loud hook can be upgraded rather than only
        // diagnosed.
        if (hook.present) {
          // flair#1485: pin ≠ installed CLI version is a failure, never a
          // ✓ "still runs". Check freshness first so a stale pin cannot
          // hide behind the execution probe. Catalog owns the issue count.
          const claudeStale = sessionStartHookPinFindings(resolveHome()).find((f) => f.reading.target.id === "claude-code");
          if (claudeStale?.reading.held) {
            // flair#2291: a held hook shape (see readOwnedPin).
            console.log(`  ${render.icons.warn} SessionStart hook: ${claudeStale.reading.held}`);
          } else if (claudeStale && claudeStale.direction === "unknown") {
            // flair#1778: a pin we cannot compare is its OWN finding — a warn,
            // never the stale "old adapter" error, and NOT re-pinned (the
            // refresh holds an unreadable pin). Needs no --fix.
            console.log(`  ${render.icons.warn} SessionStart hook: pin is not a version I can compare: ${claudeStale.reading.pin} — not re-pinned; re-run flair init or edit the hook if this is unintended`);
          } else if (claudeStale && claudeStale.direction === "ahead") {
            // flair#1778 follow-up: a pin AHEAD of the running CLI is not stale
            // — re-pinning would LOWER it and the refresh HOLDS it. Report a
            // held pass: no ✗, no issue count (the catalog agrees), no --fix.
            console.log(`  ${render.icons.ok} SessionStart hook: pinned to flair-mcp@${claudeStale.reading.pin}, ahead of the installed CLI ${flairCliVersion()} — held`);
          } else if (claudeStale) {
            console.log(`  ${render.icons.error} SessionStart hook: pinned to flair-mcp@${claudeStale.reading.pin} (installed CLI is ${flairCliVersion()}) — the hook still launches the OLD adapter on every session`);
            if (autoFix) {
              if (dryRun) {
                console.log(`     ${render.wrap(render.c.dim, "Would re-pin the SessionStart hook in")} ${hook.path}`);
              } else {
                const repin = repinSessionStartHookGuarded(resolveHome(), "claude-code");
                // flair#1834 A1 round 3 + PR-H: the SAME icon rule as the MCP
                // re-pin line — a hold (or a failed write) renders ⚠, never a
                // false ✓ for an attempted-but-held fix.
                console.log(`     ${render.icons[mcpRepinIcon(repin.action, repin.ok)]} ${repin.message}`);
              }
            } else {
              console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair hook install ${render.wrap(render.c.dim, "(re-pins the hook to the installed CLI version)")}`);
            }
          } else if (hook.execution === "broken") {
            // Two very different states that share one probe outcome:
            //
            // 1. Silenced (current) command that didn't run — the npx cache
            //    is cold, the machine is offline, or the adapter hasn't been
            //    fetched yet.  On a fresh install this is NORMAL: the hook is
            //    wired but no Claude Code session has exercised it yet.
            //    Report as informational, not a warning, and never suggest
            //    reinstall — the setup is correct, the environment just
            //    hasn't warmed yet.
            //
            // 2. Unsilenced (legacy) command that didn't run — the hook has
            //    been in place long enough that a cold cache is not the
            //    explanation.  This IS a genuine failure: warn and name the
            //    actual state with a fitting remedy.
            if (hook.silenced) {
              console.log(`  ${render.icons.ok} SessionStart hook: wired in ${render.wrap(render.c.dim, hook.path)} — not yet exercised`);
              console.log(`     ${render.wrap(render.c.dim, hook.detail ?? "")}`);
              console.log(`     ${render.wrap(render.c.dim, "The hook is correctly wired but the adapter has not been fetched yet.")}`);
              console.log(`     ${render.wrap(render.c.dim, "This is normal on a fresh install — the first Claude Code session will warm the npx cache.")}`);
            } else {
              console.log(`  ${render.icons.warn} SessionStart hook: wired in ${render.wrap(render.c.dim, hook.path)}, but its command did not run just now`);
              console.log(`     ${render.wrap(render.c.dim, hook.detail ?? "")}`);
              console.log(`     ${render.wrap(render.c.dim, "The hook command could not be executed. Check that npx can resolve")}`);
              console.log(`     ${render.wrap(render.c.dim, "@tpsdev-ai/flair-mcp — a cold npx cache or network issue")}`);
              console.log(`     ${render.wrap(render.c.dim, "issue can prevent the adapter from running on its first invocation.")}`);
              console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(rewrites the hook to the current silent-failure form)")}`);
            }
          } else if (hook.execution === "unknown") {
            console.log(`  ${render.icons.warn} SessionStart hook: wired in ${render.wrap(render.c.dim, hook.path)}, but could not be verified ${render.wrap(render.c.dim, `(${hook.detail ?? "no detail"})`)}`);
          } else if (!hook.ours) {
            console.log(`  ${render.icons.ok} SessionStart hook: wired in ${render.wrap(render.c.dim, hook.path)} ${render.wrap(render.c.dim, "(custom command — not verified, not modified)")}`);
          } else {
            console.log(`  ${render.icons.ok} SessionStart hook: flair-session-start wired in ${render.wrap(render.c.dim, hook.path)} ${render.wrap(render.c.dim, "and still runs")}`);
          }

          // Independent of whether it runs today: would it stay quiet if it
          // stopped? Only offered as a repair when the command is the exact
          // string Flair itself wrote — a hand-edited or pinned hook is the
          // user's, and doctor reports on it rather than rewriting it.
          if (!hook.silenced && hook.ours) {
            console.log(`  ${render.icons.warn} SessionStart hook: a failure would print an error on every session (this command predates the silent-failure fix)`);
            if (hook.upgradable) {
              if (autoFix) {
                if (dryRun) {
                  console.log(`     ${render.wrap(render.c.dim, "Would rewrite the hook command in")} ${hook.path}`);
                } else {
                  const proceed = await confirmFix(`  Rewrite the Flair SessionStart hook in ${hook.path} so failures stay silent? [y/N] `);
                  if (!proceed) {
                    console.log(`     Skipped.`);
                  } else {
                    const upgrade = upgradeSessionStartHookCommand(resolveHome());
                    console.log(`     ${upgrade.ok ? render.icons.ok : render.icons.warn} ${upgrade.message}`);
                  }
                }
              } else {
                console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(rewrites the hook command in place — same agent, same instance)")}`);
              }
            } else {
              console.log(`     ${render.wrap(render.c.dim, "This hook was hand-edited, so Flair will not rewrite it. To adopt the current form:")} flair hook install`);
            }
          }
        } else {
          console.log(`  ${render.icons.error} SessionStart hook: not found in ${render.wrap(render.c.dim, hook.path)}`);
          if (autoFix) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would add SessionStart hook to")} ${hook.path}`);
            } else {
              const proceed = await confirmFix(`  Add the flair-session-start SessionStart hook to ${hook.path}? [y/N] `);
              if (!proceed) {
                console.log(`     Skipped.`);
              } else {
                const fixAgentId = claudeCodeAgentId || opts.agent || process.env.FLAIR_AGENT_ID;
                const fixRes = fixSessionStartHook(resolveHome(), fixAgentId);
                console.log(`     ${fixRes.ok ? render.icons.ok : render.icons.warn} ${fixRes.message}`);
              }
            }
          } else {
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(adds the flair-session-start SessionStart hook)")}`);
          }
        }
      } // end SessionStart hook (claudeCodeConfigured || hook.present)

      // Continuity capture is a standalone Claude Code opt-in — shown whenever
      // Claude Code is DETECTED, independent of MCP wiring (flair#1324/#1257).
      if (claudeCodeDetected) {
        // flair#1257 slice 2 — continuity capture pair (the check-5 twin of
        // the SessionStart check above: installed / absent / stale-form).
        // Continuity is OPT-IN — installing the PostToolUse+Stop pair IS the
        // opt-in — so "absent" renders as informational "not enabled": NEVER
        // a pass (an unrun check must not look green), never counted as an
        // issue, and NEVER wired by --fix (flair#1324: doctor's fixable set
        // is broken state; initiating an opt-in the user hasn't made is not a
        // fix — a y/N prompt auto-answers yes in every non-TTY run, so it was
        // no consent gate at all; enablement is `flair hook install
        // --continuity` only). A partial or stale pair IS evidence of a prior
        // opt-in, so repairing it to the complete current form remains a
        // legitimate --fix.
        const continuity = checkContinuityCaptureHooks(resolveHome());
        if (continuity.state === "installed") {
          console.log(`  ${render.icons.ok} Continuity capture hooks: PostToolUse + Stop wired in ${render.wrap(render.c.dim, continuity.path)}`);
        } else if (continuity.state === "absent") {
          console.log(`  ${render.icons.info} Continuity capture hooks: not enabled ${render.wrap(render.c.dim, "(opt-in — auto-journal working state into the ephemeral memory tier; enable: flair hook install --continuity)")}`);
        } else {
          const continuityDetail = continuity.state === "partial"
            ? (!continuity.postToolUse.present ? "the PostToolUse entry is missing" : "the Stop entry is missing")
            : "an entry is not the current form (unsilenced, hand-altered, or a drifted PostToolUse matcher)";
          const pinDetail = [
            continuity.postToolUse.reason && "PostToolUse " + continuity.postToolUse.reason,
            continuity.stop.reason && "Stop " + continuity.stop.reason,
          ].filter(Boolean).join("; ");
          const blockers = continuityWriteBlockers(continuity);
          console.log(`  ${render.icons.warn} Continuity capture hooks: ${continuity.state} — ${continuityDetail}${pinDetail ? "; " + pinDetail : ""}`);
          if (autoFix && blockers.length === 0) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would rewrite the continuity capture hooks in")} ${continuity.path}`);
            } else {
              const proceed = await confirmFix(`  Rewrite the continuity capture hooks in ${continuity.path} to the current form? [y/N] `);
              if (!proceed) {
                console.log(`     Skipped.`);
              } else {
                const fixAgentId = claudeCodeAgentId || opts.agent || process.env.FLAIR_AGENT_ID;
                // Preserve the FLAIR_URL an existing entry already carries —
                // a repair must never silently re-point the hooks at a
                // different instance.
                const existingCommand = continuity.postToolUse.command || continuity.stop.command || "";
                const existingUrl = existingCommand.match(/FLAIR_URL=(\S+)/)?.[1];
                const fixRes = fixContinuityCaptureHooks(resolveHome(), fixAgentId, existingUrl);
                console.log(`     ${fixRes.ok ? render.icons.ok : render.icons.warn} ${fixRes.message}`);
                if (fixRes.ok && fixRes.changed) fixed++;
              }
            }
          } else {
            if (blockers.length > 0) {
              const advice = pinDetail
                ? "Resolve the listed non-version pin(s) manually; doctor cannot rewrite them."
                : "Continuity hook rewrite held or refused; resolve the listed reason(s) manually.";
              console.log(`     ${advice} ${blockers.join(" ")}`);
            } else {
              console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(rewrites both entries to the current form — same agent, same instance)")}`);
            }
          }
          issues++;
        }
      }

      // Codex SessionStart hook (flair#1148) — same flair-session-start
      // command Claude Code uses, written to ~/.codex/hooks.json. Continuity
      // and CLAUDE.md stay Claude-Code-only; Codex's session-start mechanism
      // is the hook file.
      // flair#1834 PR-H: a hook file on disk IS the wiring. Inspect Codex's
      // SessionStart hook whenever one is PRESENT on disk, not only when Codex
      // is otherwise detected/configured on this box (a `codex` binary on PATH
      // or a wired ~/.codex/config.toml). Gating the whole block on Codex's MCP
      // configuration silently skipped a wired ~/.codex/hooks.json when Codex
      // was not installed — exactly the quiet skip PR-H exists to prevent (a
      // HOLD must be printed). A `codexConfigured` box with NO hook still falls
      // through to the "not found / add" report below.
      const codexHook = inspectSessionStartHook(resolveHome(), { settingsPath: hookSettingsPath(resolveHome(), "codex") });
      if (codexConfigured || codexHook.present) {
        const hook = codexHook;
        if (hook.present) {
          const codexStale = sessionStartHookPinFindings(resolveHome()).find((f) => f.reading.target.id === "codex");
          if (codexStale?.reading.held) {
            // flair#2291: same held rule as Claude Code above.
            console.log(`  ${render.icons.warn} SessionStart hook (codex): ${codexStale.reading.held}`);
          } else if (codexStale && codexStale.direction === "unknown") {
            // flair#1778: same direction rule as Claude Code above.
            console.log(`  ${render.icons.warn} SessionStart hook (codex): pin is not a version I can compare: ${codexStale.reading.pin} — not re-pinned; re-run flair init or edit the hook if this is unintended`);
          } else if (codexStale && codexStale.direction === "ahead") {
            // flair#1778 follow-up: same direction rule as Claude Code above.
            console.log(`  ${render.icons.ok} SessionStart hook (codex): pinned to flair-mcp@${codexStale.reading.pin}, ahead of the installed CLI ${flairCliVersion()} — held`);
          } else if (codexStale) {
            console.log(`  ${render.icons.error} SessionStart hook (codex): pinned to flair-mcp@${codexStale.reading.pin} (installed CLI is ${flairCliVersion()}) — the hook still launches the OLD adapter on every session`);
            if (autoFix) {
              if (dryRun) {
                console.log(`     ${render.wrap(render.c.dim, "Would re-pin the SessionStart hook in")} ${hook.path}`);
              } else {
                const repin = repinSessionStartHookGuarded(resolveHome(), "codex");
                // flair#1834 A1 round 3 + PR-H: the SAME icon rule as the MCP
                // re-pin line — a hold (or a failed write) renders ⚠, never a
                // false ✓ for an attempted-but-held fix.
                console.log(`     ${render.icons[mcpRepinIcon(repin.action, repin.ok)]} ${repin.message}`);
              }
            } else {
              console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair hook install --harness codex ${render.wrap(render.c.dim, "(re-pins the hook to the installed CLI version)")}`);
            }
          } else if (hook.execution === "broken") {
            if (hook.silenced) {
              console.log(`  ${render.icons.ok} SessionStart hook (codex): wired in ${render.wrap(render.c.dim, hook.path)} — not yet exercised`);
              console.log(`     ${render.wrap(render.c.dim, hook.detail ?? "")}`);
              console.log(`     ${render.wrap(render.c.dim, "The hook is correctly wired but the adapter has not been fetched yet.")}`);
              console.log(`     ${render.wrap(render.c.dim, "This is normal on a fresh install — the first Codex session will warm the npx cache.")}`);
              console.log(`     ${render.wrap(render.c.dim, "Codex requires /hooks to trust a newly written command before it runs.")}`);
            } else {
              console.log(`  ${render.icons.warn} SessionStart hook (codex): wired in ${render.wrap(render.c.dim, hook.path)}, but its command did not run just now`);
              console.log(`     ${render.wrap(render.c.dim, hook.detail ?? "")}`);
              console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair hook install --harness codex ${render.wrap(render.c.dim, "(rewrites the hook to the current silent-failure form)")}`);
            }
          } else if (hook.execution === "unknown") {
            console.log(`  ${render.icons.warn} SessionStart hook (codex): wired in ${render.wrap(render.c.dim, hook.path)}, but could not be verified ${render.wrap(render.c.dim, `(${hook.detail ?? "no detail"})`)}`);
          } else if (!hook.ours) {
            console.log(`  ${render.icons.ok} SessionStart hook (codex): wired in ${render.wrap(render.c.dim, hook.path)} ${render.wrap(render.c.dim, "(custom command — not verified, not modified)")}`);
          } else {
            console.log(`  ${render.icons.ok} SessionStart hook (codex): flair-session-start wired in ${render.wrap(render.c.dim, hook.path)} ${render.wrap(render.c.dim, "and still runs")}`);
          }

          if (!hook.silenced && hook.ours) {
            console.log(`  ${render.icons.warn} SessionStart hook (codex): a failure would print an error on every session (this command predates the silent-failure fix)`);
            if (hook.upgradable) {
              if (autoFix) {
                if (dryRun) {
                  console.log(`     ${render.wrap(render.c.dim, "Would rewrite the hook command in")} ${hook.path}`);
                } else {
                  const proceed = await confirmFix(`  Rewrite the Flair SessionStart hook in ${hook.path} so failures stay silent? [y/N] `);
                  if (!proceed) {
                    console.log(`     Skipped.`);
                  } else {
                    const upgrade = upgradeSessionStartHookCommand(resolveHome(), hook.path);
                    console.log(`     ${upgrade.ok ? render.icons.ok : render.icons.warn} ${upgrade.message}`);
                  }
                }
              } else {
                console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair hook install --harness codex ${render.wrap(render.c.dim, "(rewrites the hook command in place — same agent, same instance)")}`);
              }
            } else {
              console.log(`     ${render.wrap(render.c.dim, "This hook was hand-edited, so Flair will not rewrite it. To adopt the current form:")} flair hook install --harness codex`);
            }
          }
        } else {
          console.log(`  ${render.icons.error} SessionStart hook (codex): not found in ${render.wrap(render.c.dim, hook.path)}`);
          if (autoFix) {
            if (dryRun) {
              console.log(`     ${render.wrap(render.c.dim, "Would add SessionStart hook to")} ${hook.path}`);
            } else {
              const proceed = await confirmFix(`  Add the flair-session-start SessionStart hook to ${hook.path}? [y/N] `);
              if (!proceed) {
                console.log(`     Skipped.`);
              } else {
                const fixAgentId = resolveHookAgentId({ agent: opts.agent }, resolveHome(), "codex");
                const fixRes = fixSessionStartHook(resolveHome(), fixAgentId, hook.path);
                console.log(`     ${fixRes.ok ? render.icons.ok : render.icons.warn} ${fixRes.message}`);
              }
            }
          } else {
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair hook install --harness codex`);
          }
        }
      }
    }

    // Catalog is the install-health verdict — count fail/unrun here, not
    // via a second issues++ on MCP / CLAUDE.md / SessionStart hook above.
    // --fix that cleared a catalog member shows up in the found→fixed delta.
    // The thread-debugger check's fix edits the saved harper-config.yaml; run
    // it before the post-fix catalog run so that run reads the new value.
    if (autoFix && !dryRun) {
      const threadsDebugFix = runThreadsDebugFix(defaultDataDir());
      if (threadsDebugFix.print === "ok") console.log(`  ${render.icons.ok} ${threadsDebugFix.message}`);
      else if (threadsDebugFix.print === "warn") console.log(`  ${render.icons.warn} ${threadsDebugFix.message}`);
    }
    const catalogAfter = autoFix ? runDoctorChecks(doctorCtx, { catalogIds: doctorCatalogIds }) : catalogBefore;
    const catalogDelta = catalogIssueDelta(catalogBefore, catalogAfter);
    issues += catalogDelta.found;
    if (autoFix) fixed += catalogDelta.fixed;

    console.log(`\n  ${render.wrap(render.c.bold, "Install health")}`);
    for (const row of renderCatalogDoctorLines(catalogAfter)) {
      console.log(`  ${render.icons[row.icon]} ${row.line}`);
    }

    // 7b. Launchd management repair (flair#1573 slice b) — `doctor --fix`
    //     repairs a MISSING, CORRUPT, or DETACHED launchd plist. This is a
    //     distinct concern from the install-health catalog above (which
    //     `upgrade` also asserts), so it owns its own reporting + counting
    //     rather than double-counting the catalog's launchd check. The
    //     DECISION is pure (planLaunchdRepairFor -> planLaunchdRepair); the
    //     EXECUTION (adopt: clean-stop -> regenerate pass-file plist -> load ->
    //     verify) is repairLaunchdManagement, which is the only place that
    //     touches the real filesystem and launchctl.
    console.log(`\n  ${render.wrap(render.c.bold, "Launchd management")}`);
    // #1693: an adopted/registered plist that embeds the admin password inline
    // is a FAIL even when launchd still reports the job managed — launchd keeps
    // the loaded definition, so the on-disk downgrade hides behind a healthy
    // job. The path is resolved BEFORE the repair for the no-fix arm and AFTER
    // it for the --fix arm, so a --fix that regenerated in pass-file mode (or
    // migrated the label) clears the finding.
    let launchdPlistForCheck: string | undefined;
    if (autoFix && !dryRun) {
      // Execute the repair directly; it re-derives the plan internally and
      // verifies via assessLaunchdManagement (fail-loud, never a silent pass).
      const repairResult = await repairLaunchdManagement(defaultDataDir(), effectivePort);
      // flair#2520: only a no-op is certain to leave the instance and the admin
      // credential as they were. A repair or a failure may have clean-stopped
      // the direct process and loaded a launchd job, and any outcome but a
      // no-op may come after the repair wrote the 0600 admin-pass file from
      // HDB_ADMIN_PASSWORD (flair#1685; a later refusal leaves the file in
      // place). So the credential and target resolved before the repair no
      // longer hold: the Agent-roster and Agent-homes checks resolve the
      // credential again and, when one is available, verify the target again.
      if (repairResult.kind !== "no-op") servingProcessMayHaveChanged = true;
      // flair#3378: a repair can replace the process holding the port.
      if (repairResult.kind !== "no-op") httpOwnerRowMustReRead = true;
      switch (repairResult.kind) {
        case "no-op":
          console.log(`  ${render.icons.ok} ${repairResult.detail}`);
          break;
        case "refused":
          issues++;
          console.log(`  ${render.icons.error} ${repairResult.detail}`);
          break;
        case "repaired":
          fixed++;
          console.log(`  ${render.icons.ok} ${repairResult.detail}`);
          break;
        case "failed":
          issues++;
          console.log(`  ${render.icons.error} ${repairResult.detail}`);
          if (repairResult.remedy) console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${repairResult.remedy.join(" && ")}`);
          break;
      }
    } else {
      // Report only (no --fix, or --fix --dry-run): compute the plan, touch
      // nothing. A regenerate plan is drift; a refuse plan is a named refusal.
      const repairPlan = planLaunchdRepairFor(defaultDataDir(), effectivePort);
      launchdPlistForCheck = repairPlan.plistPath as string | undefined;
      switch (repairPlan.plan.kind) {
        case "no-op":
          console.log(`  ${render.icons.ok} ${repairPlan.plan.detail}`);
          break;
        case "refuse":
          issues++;
          console.log(`  ${render.icons.error} ${repairPlan.plan.detail}`);
          break;
        case "regenerate":
          issues++;
          console.log(`  ${render.icons.error} ${repairPlan.plan.detail}`);
          if (dryRun) {
            console.log(`     ${render.wrap(render.c.dim, "Would regenerate")} the launchd plist (pass-file mode) and load it`);
          } else {
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(regenerates the plist in pass-file mode, loads it, and verifies)")}`);
          }
          break;
        case "adopt":
          issues++;
          console.log(`  ${render.icons.error} ${repairPlan.plan.detail}`);
          if (dryRun) {
            console.log(`     ${render.wrap(render.c.dim, "Would adopt")} the direct-spawned instance into launchd (clean-stop, regenerate, load — bounces the live instance)`);
          } else {
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(clean-stops the direct process, regenerates the plist, loads it, and verifies — bounces the live instance)")}`);
          }
          break;
      }
    }
    // flair#1693: the check itself (the shared plist writer that stops
    // init/doctor/upgrade producing this shape is #1693's own change). In the
    // --fix arm the plan was executed above, so resolve the (possibly
    // label-migrated) plist path now and read post-repair bytes.
    if (launchdPlistForCheck === undefined) {
      launchdPlistForCheck = planLaunchdRepairFor(defaultDataDir(), effectivePort).plistPath as string | undefined;
    }
    if (typeof launchdPlistForCheck === "string" && existsSync(launchdPlistForCheck)) {
      try {
        const raw = readFileSync(launchdPlistForCheck, "utf-8");
        if (plistCarriesInlineAdminPassword(raw)) {
          issues++;
          console.log(`  ${render.icons.error} the launchd plist at ${launchdPlistForCheck} embeds HDB_ADMIN_PASSWORD inline instead of using the pass-file launcher`);
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} flair doctor --fix ${render.wrap(render.c.dim, "(regenerate in pass-file mode; #1693)")}`);
        }
      } catch {
        // Plist unreadable — the launchd plan above already reports presence.
      }
    }

    // 7c. Install tree (flair#2034 §2) — after launchd management, so a repair
    //     above has settled which service owns the instance before this asks.
    console.log(`\n  ${render.wrap(render.c.bold, "Install tree")}`);
    {
      const treeSection = await runInstallTreeDoctorSection(
        { autoFix, dryRun },
        {
          assess: () =>
            cli.assessInstallTree(defaultDataDir(), effectivePort, {
              local: true,
              runningVersion: effectivePort === port ? instanceVersion : null,
            }) as TreeAssessment,
          repoint: (dry) => cli.repointMainServiceUnit(defaultDataDir(), effectivePort, { dryRun: dry }),
          // flair#2520: set before the restart runs, so a restart that fails
          // part-way still makes the later checks resolve the credential again
          // and, when one is available, verify the target again.
          restart: () => {
            servingProcessMayHaveChanged = true;
            httpOwnerRowMustReRead = true;
            return cli.restartFlair(effectivePort, defaultDataDir());
          },
          rewriteFederation: (dry) => rewriteFederationSchedulerRuntime({ dryRun: dry }),
        },
      );
      issues += treeSection.issues;
      fixed += treeSection.fixed;
    }

    // flair#3378: the version restart, the launchd repair and the install-tree
    // restart above can each replace the process holding the probed HTTP port.
    // Report the owner row now, after the last of them, from a reading taken
    // here when one of them ran; otherwise report the reading taken before them
    // (none of doctor's holder-changing fix steps ran).
    if (httpOwnerRowFromFix) {
      const reading = httpOwnerRowMustReRead ? await readHttpListenerOwner() : httpOwnerReading;
      if (reading !== null) issues += printHttpListenerOwnerRow(reading);
    }

    // 7a. Resolve which agent identities the two verified-read sections below
    // (Fleet presence, Migrations) iterate (flair#722). Previously both
    // sections required --agent explicitly; doctor already enumerates every
    // key in ~/.flair/keys (step 2 above), so by default it now runs the
    // signed read AS EACH of those agents instead of hiding behind a flag —
    // a real dogfood run found the #720 halted-migration warning visible via
    // `flair status --agent local` but invisible in the default `doctor` run
    // the same user ran minutes later. --agent <id> narrows this to exactly
    // that one identity (planAgentIterations — same pre-#722 semantics: a
    // single signed identity, just no longer widened to "every key").
    //
    // The registration gate (checkAgentRegistered — same signed GET
    // /Agent/:id used by the Client integration section above) is resolved
    // ONCE here per agent and shared by both sections, so a bad/unregistered
    // key doesn't cost two network round-trips, and its "found" count isn't
    // double-counted by each section re-discovering the same finding
    // (flair#721 found/fixed/remaining summary — these are found-only, no
    // --fix action exists for a bad local key). A gate failure for one agent
    // never aborts the others — that's the failure isolation flair#722 asks
    // for; describeAgentGateFinding (src/doctor-client.ts) is pure decision
    // logic so it's unit-tested without a real Harper.
    // flair#2520/#2526: a --fix step above (7b, 7c) may have changed the serving
    // process or written the admin-pass file. Resolve the credential and the
    // target again, once, here, and derive the HTTP-port gate from that answer
    // for every credentialed read below; the Agent-roster and Agent-homes
    // checks use the same answer.
    const lateProbe: DoctorProbedTarget = servingProcessMayHaveChanged ? await resolveProbedTarget() : probed;
    if (lateProbe !== probed) {
      pairGate = harperResponding ? decideDoctorPairGate(lateProbe, effectivePort) : null;
      pairNotRun = pairGate !== null && pairGate.kind !== "run" ? pairGate : null;
      httpHeld = pairGate?.kind === "not-run";
      signedOnlyTransport = pairGate?.kind === "http-only";
      pairRemedyShown = false;
    }
    const verifiedReadAgentIds = harperResponding
      ? planAgentIterations(keyAgentIds, opts.agent || process.env.FLAIR_AGENT_ID)
      : [];
    // flair#2526: these reads are agent-signed, held when the pair check refused.
    const signedReadsNotRun = httpHeld && verifiedReadAgentIds.length > 0;
    const agentGates: Array<{ id: string; state: AgentGateState; detail?: string }> = [];
    for (const id of signedReadsNotRun ? [] : verifiedReadAgentIds) {
      const reg = await checkAgentRegistered(baseUrl, id, defaultKeysDir());
      agentGates.push({ id, state: reg.state, detail: reg.detail });
      // harperResponding is necessarily true here (verifiedReadAgentIds is
      // empty otherwise), so an "unreachable" verdict from this loop is
      // always a self-contradiction — flair#1023. Hand the guard the fact.
      const finding = describeAgentGateFinding(id, reg.state, reg.detail, { instanceReachable: harperResponding });
      if (finding?.isIssue) issues++;
    }

    // Shared renderer for one agent's registration-gate outcome — prints the
    // "Agent: <id>" subsection header, and if the gate isn't clean, the
    // finding (never re-counted here; already counted once above) and
    // returns false so the caller skips its own verified fetch for this
    // agent and moves on to the next (failure isolation).
    function renderAgentGateHeader(gate: { id: string; state: AgentGateState; detail?: string }): boolean {
      console.log(`    ${render.wrap(render.c.dim, `Agent: ${gate.id}`)}`);
      const finding = describeAgentGateFinding(gate.id, gate.state, gate.detail, { instanceReachable: harperResponding });
      if (!finding) return true;
      const icon = finding.icon === "error" ? render.icons.error : render.icons.warn;
      console.log(`      ${icon} ${finding.message}`);
      if (finding.fixHint) console.log(`         ${render.wrap(render.c.dim, "Fix:")} ${finding.fixHint}`);
      return false;
    }

    // 8. Fleet presence (flair#639) — known instances via /Presence heartbeats.
    //
    // "Instance" here means each AGENT's heartbeat row — Presence is keyed by
    // agentId (schemas/schema.graphql), not by Flair server — so several rows
    // can (and typically will) share one flairVersion/harperVersion whenever
    // several agents heartbeat through the same Flair. That's still the
    // useful fleet signal: an outlier version on one row means THAT agent's
    // serving instance is behind the rest.
    //
    // SCOPE, verified against runFederationSyncOnce's own table list in
    // src/commands/federation.ts (`const tables = ["Memory", "Soul", "Agent",
    // "Relationship"]`): Presence is NOT one of the tables federation sync
    // replicates. So this section reports only what THIS instance's own
    // Presence table has recorded — every agent whose FLAIR_URL points
    // directly at the Flair `doctor` is talking to. On a hub+spokes
    // deployment where each spoke runs its own separate Flair database, a
    // spoke's locally-recorded heartbeats are invisible from the hub's
    // `doctor` unless those agents also heartbeat straight to the hub. Not
    // fixed here — flair#639's fix list is version-stamping + a doctor
    // listing, not widening federation sync scope.
    //
    // flair#722: iterated per agent (agentGates above) instead of a single
    // --agent-gated read. flairVersion/harperVersion are gated to verified
    // readers on the server (resources/Presence.ts, same boundary as
    // currentTask), so each agent subsection signs its own GET — a working
    // key reveals versions for that subsection; roster IDENTITY is public
    // either way. Zero local keys (and no --agent) falls back to exactly the
    // pre-#722 single unauthenticated read (hidden versions, "Pass --agent"
    // hint) — there's no agent to sign as, but remote agents may still have
    // heartbeated onto this instance and identities are worth showing.
    const presenceUrl = requestUrl(baseUrl, "/Presence");
    async function fetchAndRenderFleetPresence(headers: Record<string, string>, canSign: boolean, indent: string): Promise<void> {
      try {
        const presRes = await fetch(presenceUrl, { headers, signal: AbortSignal.timeout(5000) });
        if (!presRes.ok) {
          // flair#1880: GET /Presence requires a verified reader by default, so
          // a keyless (unsigned) read now gets 401. Say so plainly instead of a
          // bare HTTP code — there is no agent to sign as here, so the fix is
          // either to pass one (--agent) or to opt the instance into a public
          // roster. Never silent: the flip must not blind our own tooling.
          if (presRes.status === 401 && !canSign) {
            console.log(
              `${indent}${render.icons.info} Presence roster requires a verified reader (HTTP 401). ` +
              `Pass --agent <id> (with a matching key in ~/.flair/keys) to read it, or set ` +
              `PRESENCE_PUBLIC_ROSTER=true on the instance to publish a public roster.`,
            );
            return;
          }
          console.log(`${indent}${render.icons.warn} Could not fetch presence roster (HTTP ${presRes.status})`);
          return;
        }
        const roster = (await presRes.json()) as FleetPresenceRow[];
        if (!Array.isArray(roster) || roster.length === 0) {
          console.log(`${indent}${render.icons.info} No known instances yet — no /Presence heartbeats recorded on this instance`);
          return;
        }
        const rows = sortOldestVersionFirst(markStale(roster));
        for (const row of rows) {
          const lastSeen = typeof row.lastHeartbeatAt === "number"
            ? render.relativeTime(new Date(row.lastHeartbeatAt).toISOString())
            : "—";
          const versionLabel = !canSign
            ? render.wrap(render.c.dim, "hidden")
            : row.flairVersion
              ? `v${row.flairVersion}`
              : render.wrap(render.c.dim, "no version reported");
          const staleNote = row.stale && row.newestVersion
            ? " " + render.wrap(render.c.yellow, `(stale — fleet newest is v${row.newestVersion})`)
            : "";
          const icon = row.stale ? render.icons.warn : render.icons.ok;
          const statusSuffix = row.presenceStatus ? ` (${row.presenceStatus})` : "";
          // Natural-presence: same staleness principle as the version
          // column — a live activity is shown as current, a decayed one as
          // "last-known". `activityFresh === false` (server verdict) plus a
          // known lastActivity → "(was: X)"; a fresh, non-idle activity →
          // "(X)". Skip entirely when there's nothing informative to say
          // (no signal, or idle) so the line stays quiet for the common case.
          const lastActivity = row.lastActivity ?? row.activity;
          const activityNote = row.activityFresh === false
            ? (lastActivity && lastActivity !== "idle"
                ? " " + render.wrap(render.c.dim, `(was: ${lastActivity})`)
                : "")
            : (row.activity && row.activity !== "idle"
                ? " " + render.wrap(render.c.dim, `(${row.activity})`)
                : "");
          console.log(`${indent}${icon} ${row.id} — ${versionLabel} — last seen ${lastSeen}${statusSuffix}${activityNote}${staleNote}`);
        }
        if (!canSign) {
          console.log(`${indent}   ${render.wrap(render.c.dim, "Pass --agent <id> (with a matching key in ~/.flair/keys) to reveal versions — flairVersion/harperVersion require a verified signature, same as currentTask.")}`);
        }
        console.log(`${indent}   ${render.wrap(render.c.dim, "Staleness above is fleet-relative (newest version seen among these instances) — comparing against the latest PUBLISHED flair is the version check at the top of this report, not this section.")}`);
      } catch (err: any) {
        console.log(`${indent}${render.icons.warn} Fleet presence check failed: ${err?.message ?? err}`);
      }
    }

    if (harperResponding) {
      console.log(`\n  ${render.wrap(render.c.bold, "Fleet presence")}`);
      if (signedReadsNotRun) {
        reportPairNotRun("Fleet presence");
      } else if (agentGates.length === 0) {
        await fetchAndRenderFleetPresence({}, false, "  ");
      } else {
        for (const gate of agentGates) {
          const registered = renderAgentGateHeader(gate);
          if (!registered) continue;
          const keyPath = resolveKeyPath(gate.id) ?? agentKeyPath(defaultKeysDir(), gate.id);
          const headers: Record<string, string> = { Authorization: buildEd25519Auth(gate.id, "GET", requestTarget(presenceUrl), keyPath) };
          await fetchAndRenderFleetPresence(headers, true, "      ");
        }
      }
    }

    // 8b. Agent ID rule (flair#2359) — report a stored Agent id outside
    // the shared agent-ID rule. Read-only: nothing is rewritten.
    if (harperResponding) {
      console.log(`\n  ${render.wrap(render.c.bold, "Agent IDs")}`);
      let roster: Array<{ id?: unknown }> | null = null;
      let rosterReadAttempted = false;
      // flair#2483/#2520: read from the verified instance target. That is the
      // answer resolved above, unless a --fix step since then may have changed
      // the serving process or written the admin-pass file
      // (servingProcessMayHaveChanged): the credential is then resolved and the
      // target verified with it again, once, right after those steps (7a,
      // `lateProbe`), and only that answer is used. The roster read addresses the verified ops port,
      // or both the roster and home checks report NOT RUN (counted as an issue)
      // and no Agent row is read. No admin credential leaves the target null;
      // the roster read is skipped and named below.
      const rosterProbe: DoctorProbedTarget = lateProbe;
      const rosterAdminPass = rosterProbe.adminPass;
      const rosterNotRun = rosterProbe.read?.kind === "not-run" ? rosterProbe.read : null;
      const rosterOpsPort = rosterProbe.read?.kind === "run" ? rosterProbe.read.opsPort : null;
      if (rosterAdminPass && rosterOpsPort !== null) {
        rosterReadAttempted = true;
        const auth = Buffer.from(`${resolveAdminUser()}:${rosterAdminPass}`).toString("base64");
        roster = await readAgentRoster({
          opsUrl: `http://127.0.0.1:${rosterOpsPort}/`,
          authHeader: `Basic ${auth}`,
          timeoutMs: 5000,
        });
      }
      if (rosterNotRun) {
        // A pair-refused check is not a clean result and not a finding about
        // another instance: count it, and name why and the remedy. (The Agent
        // homes no-credential skip below is different: it reads nothing and
        // counts nothing.)
        issues++;
        console.log(`  ${render.icons.warn} Agent IDs: NOT RUN — ${rosterNotRun.reason}`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${rosterNotRun.remedy}`);
      } else if (roster === null) {
        // A check that could not run is not a clean result: it counts as an
        // issue, so the summary and exit status never report "No issues found"
        // for an Agent-ID check that did not happen.
        issues++;
        console.log(
          rosterProbe.credIssue
            ? `  ${render.icons.warn} Skipped: the admin credential could not be resolved (${rosterProbe.credIssue}), so the agent-id check did not run.`
            : rosterReadAttempted
              ? `  ${render.icons.warn} Could not read the stored Agent roster, so the agent-id check did not run.`
              : `  ${render.icons.warn} Skipped: no admin credentials to read the stored Agent roster, so the agent-id check did not run.`,
        );
      } else {
        const finding = describeAgentIdRuleFinding(roster);
        if (!finding) {
          console.log(`  ${render.icons.ok} No stored agent id is outside ${AGENT_ID_RULE}.`);
        } else {
          issues++;
          console.log(`  ${render.icons.warn} ${finding.message}`);
          console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${finding.fixHint}`);
        }
      }

      // 8c. Agent homes (flair#2433) — report every stored Agent row with no
      // home instance (`originatorInstanceId`) and name the remedy that
      // back-fills it. Read-only: nothing is rewritten here.
      console.log(`\n  ${render.wrap(render.c.bold, "Agent homes")}`);
      if (rosterNotRun) {
        issues++;
        console.log(`  ${render.icons.warn} Agent homes: NOT RUN — ${rosterNotRun.reason}`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${rosterNotRun.remedy}`);
      } else if (!rosterAdminPass) {
        console.log(`  ${render.icons.info} Agent homes check skipped (no admin credential).`);
      } else {
        const homeOpsUrl = `http://127.0.0.1:${rosterOpsPort}/`;
        const homeEndpoint = agentHomeEndpoint(homeOpsUrl, resolveAdminUser(), rosterAdminPass);
        const homeAuth = `Basic ${Buffer.from(`${resolveAdminUser()}:${rosterAdminPass}`).toString("base64")}`;
        const homeRows = await readAgentHomeRows({ opsUrl: homeOpsUrl, authHeader: homeAuth, timeoutMs: 5000 });
        if (homeRows === null) {
          issues++;
          console.log(`  ${render.icons.warn} Could not read the stored Agent roster, so the home-instance check did not run.`);
        } else {
          const homeIdentity = await resolveTargetInstanceIdentity(homeEndpoint);
          const homeFinding = describeAgentHomeFinding(homeRows, homeIdentity);
          if (!homeFinding) {
            console.log(`  ${render.icons.ok} Every stored agent row names a home instance.`);
          } else {
            console.log(`  ${homeFinding.severity === "info" ? render.icons.info : render.icons.warn} ${homeFinding.message}`);
            if (homeFinding.fixHint) console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${homeFinding.fixHint}`);
            if (homeFinding.isIssue) issues++;
          }
        }
      }

      // 8d. Instruction events (flair#2139 slice 3a) — name every stored
      // OrgEvent that carries a reserved kind or the reserved id prefix but
      // does not satisfy the reader rule. Read-only: nothing is rewritten.
      console.log(`\n  ${render.wrap(render.c.bold, "Instruction events")}`);
      if (rosterNotRun) {
        issues++;
        console.log(`  ${render.icons.warn} Instruction events: NOT RUN — ${rosterNotRun.reason}`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${rosterNotRun.remedy}`);
      } else if (!rosterAdminPass || rosterOpsPort === null) {
        console.log(`  ${render.icons.info} Instruction-event check skipped (no admin credential or unverified ops endpoint).`);
      } else {
        const instructionAuth = `Basic ${Buffer.from(`${resolveAdminUser()}:${rosterAdminPass}`).toString("base64")}`;
        const tables = await readInstructionEventTables({
          opsUrl: `http://127.0.0.1:${rosterOpsPort}/`,
          authHeader: instructionAuth,
          timeoutMs: 5000,
        });
        if (tables === null) {
          issues++;
          console.log(`  ${render.icons.warn} Could not read the stored OrgEvent and InstructionVersion tables, so the instruction-event check did not run.`);
        } else {
          const finding = describeInstructionEventImpostors(tables.events, tables.versions);
          if (!finding) {
            console.log(`  ${render.icons.ok} No stored OrgEvent with a reserved kind or id fails the instruction-event reader rule.`);
          } else {
            issues++;
            console.log(`  ${render.icons.warn} ${finding}`);
            console.log(`     ${render.wrap(render.c.dim, "Fix:")} confirm it is not a genuine instruction event, then delete the row through the operations API.`);
          }
        }
      }

      // 8e. Skill tombstones (flair#2662) — for each skill subject whose
      // newest InstructionVersion is a `delete` tombstone, report the subject
      // when its Memory row is still open-live (the skill writer's predicate:
      // not archived, not expired, no validTo). Read-only: nothing is
      // rewritten. A table read that fails while this section runs is NOT RUN
      // and counted; when Harper is not responding, the enclosing gate skips
      // the section and doctor counts the server problem elsewhere.
      console.log(`\n  ${render.wrap(render.c.bold, "Skill tombstones")}`);
      if (rosterNotRun) {
        issues++;
        console.log(`  ${render.icons.warn} Skill tombstones: NOT RUN — ${rosterNotRun.reason}`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${rosterNotRun.remedy}`);
      } else if (!rosterAdminPass || rosterOpsPort === null) {
        issues++;
        const reason = rosterProbe.credIssue
          ? `the admin credential could not be resolved (${rosterProbe.credIssue})`
          : rosterAdminPass ? "the ops endpoint was not verified" : "no admin credentials to read the stored tables";
        console.log(`  ${render.icons.warn} Skill tombstones: NOT RUN — ${reason}.`);
      } else {
        const tombstoneAuth = `Basic ${Buffer.from(`${resolveAdminUser()}:${rosterAdminPass}`).toString("base64")}`;
        const tables = await readSkillTombstoneTables({
          opsUrl: `http://127.0.0.1:${rosterOpsPort}/`,
          authHeader: tombstoneAuth,
          timeoutMs: 5000,
        });
        if (tables === null) {
          issues++;
          console.log(`  ${render.icons.warn} Could not read the stored InstructionVersion and Memory tables, so the skill-tombstone check did not run.`);
        } else {
          const finding = describeLiveSkillTombstones(tables.versions, tables.memories);
          if (!finding) {
            console.log(`  ${render.icons.ok} No delete tombstone is the newest version of a skill with an open-live Memory row (not archived, not expired, no validTo).`);
          } else {
            issues++;
            console.log(`  ${render.icons.warn} ${finding}`);
            console.log(`     ${render.wrap(render.c.dim, "Report only:")} this check does not modify the store.`);
          }
        }
      }

      // 8f. MQTT listeners — report when the instance's root configuration
      // starts an MQTT listener (TCP, TLS or the WebSocket path). Flair runs
      // Harper with MQTT off; the read is the instance's own configuration,
      // through the same verified ops endpoint and admin credential as the
      // sections above. Read-only: nothing is changed. A configuration read
      // that fails, or an answer that is not a recognizable root
      // configuration (`{}` included), is NOT RUN and counted. It reports the
      // saved configuration, not the running listeners, and prints that note
      // on every path below, the two NOT RUN paths included.
      console.log(`\n  ${render.wrap(render.c.bold, "MQTT listeners (configuration)")}`);
      if (rosterNotRun) {
        issues++;
        console.log(`  ${render.icons.warn} MQTT listeners: NOT RUN — ${rosterNotRun.reason}`);
        console.log(`     ${render.wrap(render.c.dim, MQTT_CONFIGURATION_NOTE)}`);
        console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${rosterNotRun.remedy}`);
      } else if (!rosterAdminPass || rosterOpsPort === null) {
        issues++;
        const reason = rosterProbe.credIssue
          ? `the admin credential could not be resolved (${rosterProbe.credIssue})`
          : rosterAdminPass ? "the ops endpoint was not verified" : "no admin credentials to read the instance configuration";
        console.log(`  ${render.icons.warn} MQTT listeners: NOT RUN — ${reason}.`);
        console.log(`     ${render.wrap(render.c.dim, MQTT_CONFIGURATION_NOTE)}`);
      } else {
        const configuration = await readInstanceConfiguration({
          opsUrl: `http://127.0.0.1:${rosterOpsPort}/`,
          authHeader: `Basic ${Buffer.from(`${resolveAdminUser()}:${rosterAdminPass}`).toString("base64")}`,
          timeoutMs: 5000,
        });
        const section = mqttListenerSection(configuration);
        if (section.status !== "ok") issues++;
        console.log(`  ${section.status === "ok" ? render.icons.ok : render.icons.warn} ${section.line}`);
        console.log(`     ${render.wrap(render.c.dim, section.note)}`);
        if (section.fix) console.log(`     ${render.wrap(render.c.dim, "Fix:")} ${section.fix}`);
      }
    }

    // 9. Migration state (flair#695) — pending/in-progress/blocked + last
    // ledger-derived outcome per registered migration, read off the same
    // authenticated /HealthDetail the "Fleet presence" section above
    // already fetches. `--fix` here means the SAME restart offered in step
    // 1a above (a halted migration retries automatically on the next boot —
    // there's no separate "run the migration now" fix; the fix for
    // "blocked" is whatever the halt reason names, e.g. freeing disk).
    //
    // flair#722: iterated per agent (agentGates above), same as Fleet
    // presence — each subsection's finding is found-only (no per-agent
    // --fix here beyond the existing restart-on-halt story). Gate FINDINGS
    // are rendered in full under Fleet presence only (the first
    // verified-read section); re-printing the identical per-agent finding
    // here doubled the noise on real multi-key machines (a 27-key dogfood
    // box printed 15 not-registered findings twice each), so this section
    // iterates only the gate-passed agents and rolls the rest into one
    // aggregate skip line. The issue COUNT is unaffected either way — gate
    // findings are counted exactly once, at gate-resolution time (step 7a).
    const healthDetailUrl = requestUrl(baseUrl, "/HealthDetail");


    if (harperResponding) {
      console.log(`\n  ${render.wrap(render.c.bold, "Migrations")}`);
      if (signedReadsNotRun) {
        reportPairNotRun("Migrations");
      } else if (agentGates.length === 0) {
        console.log(`  ${render.icons.info} Pass --agent <id> (with a matching key in ~/.flair/keys) to see migration state — requires a verified read, same as Fleet presence above.`);
      } else {
        const passedGates = agentGates.filter((g) => describeAgentGateFinding(g.id, g.state, g.detail, { instanceReachable: harperResponding }) === null);
        for (const gate of passedGates) {
          renderAgentGateHeader(gate);
          const keyPath = resolveKeyPath(gate.id) ?? agentKeyPath(defaultKeysDir(), gate.id);
          const headers: Record<string, string> = { Authorization: buildEd25519Auth(gate.id, "GET", requestTarget(healthDetailUrl), keyPath) };
          issues += await fetchAndRenderMigrations(healthDetailUrl, headers, "      ");
        }
        const skipped = agentGates.length - passedGates.length;
        if (skipped > 0) {
          console.log(`  ${render.icons.info} ${skipped} agent(s) skipped — registration-gate findings reported under Fleet presence above`);
        }
      }
    }

    // 10. Scheduled drivers (flair#1278) — launchd/systemd liveness for the
    // background schedulers (federation sync, REM nightly), read from the
    // LOCAL service manager (no Harper dependency, so no harperResponding
    // gate). Neither #1231 fleet incident (launchd spawn error 209 from a
    // missing log dir, exit 126 from a stripped exec bit) was visible in
    // doctor: driver health only surfaced in `flair federation sync status`
    // / `flair rem nightly status` — commands an operator has to think to
    // run, while doctor is the tool they actually run when something feels
    // off. Reuses each scheduler's own status read (installed + genuinely
    // loaded, flair#850) plus the #1282 last-exit plumbing
    // (queryLastExitStatus); the verdict is describeScheduledDriverFinding
    // (src/lib/scheduler-platform.ts) — pure decision logic, unit-tested
    // without spawning launchctl/systemctl. Not-enabled renders as
    // informational: an unenabled scheduler is a choice — never the pass
    // marker, never the fail marker, never an issue.
    //
    // flair#1514: the federation driver is additionally gated on peers
    // being configured. Zero peers → N/A (never ✗). Peers configured +
    // driver missing/broken still ✗. Config.yaml is the component-dir
    // file resolved above, not only ~/.flair/config.yaml.
    console.log(`\n  ${render.wrap(render.c.bold, "Scheduled drivers")}`);
    try {
      const { queryLastExitStatus, describeScheduledDriverFinding } = await import("../lib/scheduler-platform.js");
      const fedSched = await import("../federation/scheduler.js");
      const remSched = await import("../rem/scheduler.js");
      const guiDomain = `gui/${process.getuid?.() ?? ""}`;

      let livePeerCount: number | null = null;
      let peerReadError: Error | null = null;
      // flair#2526: a credentialed read, held while the gate is `not-run`; in
      // `http-only` it runs signed-only (no Basic or Bearer header). An unread
      // count falls back to the configured peers below.
      if (harperResponding && !httpHeld) {
        try {
          const r = await api("GET", "/FederationPeers", undefined, { baseUrl }) as { peers?: Array<{ role?: string; status?: string }> };
          if (!Array.isArray(r?.peers)) throw new TypeError("the answer holds no list of peers");
          // Sync pushes to a hub peer only: a hub's own spokes need no driver here.
          livePeerCount = r.peers.filter((p) => p?.role === "hub" && p.status !== "revoked").length;
        } catch (err) {
          livePeerCount = null;
          peerReadError = err instanceof Error ? err : new Error(String(err));
        }
      }
      const configDoc = cfgPath ? loadYamlDoc(cfgPath) : null;
      const fedEnv = collectFederationEnv({
        processEnv: process.env,
        envFilePaths: [
          join(process.cwd(), COMPONENT_ENV_FILENAME),
          join(flairPackageDir(), COMPONENT_ENV_FILENAME),
          ...(cfgPath ? [join(dirname(cfgPath), COMPONENT_ENV_FILENAME)] : []),
        ],
      });
      const peersConfigured = federationPeersConfigured({
        livePeerCount,
        configDoc,
        env: fedEnv,
        // An identity key alone names no hub: it counts only while the peer list is unread.
        nodeKeyIds: livePeerCount === null ? nodeKeyIds : [],
      });
      if (peerReadError) {
        // The fallback to configured peers keeps the driver check useful, but
        // the operator must know the live peer list was not read.
        const peerReadReason = formatPeerReadError(peerReadError);
        console.log(`  ${render.icons.warn} Federation peers: the peer list could not be read (${peerReadReason}); peer count is unverified`);
        issues++;
      }

      const drivers = [
        {
          kind: "federation" as const,
          status: fedSched.schedulerStatus({ onlyIfInstalled: true }),
          label: "Federation sync driver",
          enableCommand: "flair federation sync enable",
          statusCommand: "flair federation sync status",
          darwinTarget: `${guiDomain}/${fedSched.LAUNCHD_LABEL}`,
          linuxServiceUnit: fedSched.SYSTEMD_SERVICE_UNIT,
          stderrLogPath: join(resolveHome(), ".flair", "logs", "federation-sync.stderr.log"),
        },
        {
          kind: "rem" as const,
          status: remSched.schedulerStatus({ onlyIfInstalled: true }),
          label: "REM nightly driver",
          enableCommand: "flair rem nightly enable",
          statusCommand: "flair rem nightly status",
          darwinTarget: `${guiDomain}/${remSched.LAUNCHD_LABEL}`,
          linuxServiceUnit: remSched.SYSTEMD_SERVICE_UNIT,
          stderrLogPath: join(resolveHome(), ".flair", "logs", "rem-nightly.stderr.log"),
        },
      ];
      for (const d of drivers) {
        // Read the last run only when the service manager actually has the
        // job — "not installed" and "not loaded" carry their own findings,
        // and layering a last-exit read on top would blur which actor failed.
        const lastExit = d.status.installed && d.status.active === true
          ? queryLastExitStatus({ plat: d.status.platform, darwinTarget: d.darwinTarget, linuxServiceUnit: d.linuxServiceUnit })
          : null;
        // flair#3056: set when the unit file names the flair-generated shim as
        // its program and the node path on the shim's exec line does not exist.
        const shimMissingNode = d.kind === "federation" && d.status.installed ? fedSched.inspectFederationShimNode() : null;
        const facts = {
          label: d.label,
          enableCommand: d.enableCommand,
          statusCommand: d.statusCommand,
          installed: d.status.installed,
          active: d.status.active,
          lastExit,
          shimMissingNode,
          stderrLogPath: d.stderrLogPath,
        };
        const finding = d.kind === "federation"
          ? describeFederationDriverFinding({ peersConfigured, driver: facts })
          : describeScheduledDriverFinding(facts);
        console.log(`  ${render.icons[finding.icon as keyof typeof render.icons]} ${finding.message}`);
        finding.detail.forEach((line: string, i: number) => {
          // Embed-verify degraded style: the actor+state line loud (red),
          // the remedy dim.
          const color = finding.state === "degraded" && i === 0 ? render.c.red : render.c.dim;
          console.log(`     ${render.wrap(color, line)}`);
        });
        if (finding.isIssue) issues++;
      }
    } catch (err: any) {
      // An unsupported platform (neither darwin nor linux) or a broken unit
      // read must not take down doctor — report the section as unchecked
      // (UNVERIFIED, not a pass), same as the other probes' skip discipline.
      console.log(`  ${render.icons.warn} Scheduled drivers: could not check ${render.wrap(render.c.dim, `(${err?.message ?? err})`)}`);
    }

    // Summary — see summarizeDoctorRun above (flair#721): distinguishes
    // issues --fix actually resolved this run from ones still outstanding.
    console.log("");
    const summary = summarizeDoctorRun(issues, fixed, autoFix);
    console.log(summary.line);
    console.log("");

    if (summary.exitCode !== 0) process.exit(summary.exitCode);
  });

}
