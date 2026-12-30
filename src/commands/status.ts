/**
 * status.ts — extracted from src/cli.ts (flair#1636, epic #1618).
 *
 * Implements `flair status` and `flair status deep`; shared CLI helpers are supplied through `bindCli()`.
 * Shared cli-locals stay in cli.ts and are injected via bindCli() before
 * register(); this module never imports src/cli.ts. Top-level imports only
 * (no require(), #1653). Compiled strictly via tsconfig.check.src.json.
 */
import { Command } from "commander";
import { isLoopbackUrl } from "../component-env.js";
import { typedPort } from "../lib/typed-port.js";
import { ApiHttpError, resolveAdminUser } from "../lib/auth-resolve.js";
import { InstanceGuardRefusal } from "../lib/guarded-instance-fetch.js";
import { instanceRestRequest, SignedFallbackOtherAgent, type InstanceCredential } from "../lib/instance-credential-send.js";
import { nightlyStatus } from "../lib/nightly-log.js";
import { opsApiBindFinding } from "../lib/ops-api-bind.js";
import { agentKeyLocations, formatKeyModeFinding, keyModesUnsupported, KEY_MODES_UNSUPPORTED_MESSAGE, type KeyLocation, scanAgentKeyModes } from "../lib/key-dir.js";
import { escapeTerminalText } from "../lib/terminal-text.js";
import * as render from "../render.js";
import { checkVersion, formatVersionNudge, FLAIR_PKG_NAME } from "../version-check.js";
import {
  formatServingTreeLine,
  formatTreeAssessmentLines,
  treeAssessmentJson,
  type TreeAssessment,
} from "../lib/tree-divergence.js";
import { resolveRegistryNotice } from "../lib/npm-registry.js";
import { hostname } from "node:os";
import { join } from "node:path";

export type StatusCli = {
  fetchHealthDetail: (...args: any[]) => any;
  humanBytes: (...args: any[]) => any;
  relativeTime: (...args: any[]) => any;
  resolveSigningAgentId: (...args: any[]) => any;
  sortSoulKeyEntries: (...args: any[]) => any;
  defaultDataDir: (...args: any[]) => any;
  readHarperConfig: (...args: any[]) => any;
  readPortFromConfig: (...args: any[]) => any;
  resolveHttpPort: (...args: any[]) => any;
  assessInstallTree: (...args: any[]) => any;
  credentialOpsUrl: (baseUrl: string) => string | undefined;
  __pkgVersion: any;
};

let cli: StatusCli;

/** Bind the cli-locals this module depends on. */
export function bindCli(fns: StatusCli): void {
  cli = fns;
}

function fetchHealthDetail(...args: any[]): any {
  return cli.fetchHealthDetail(...args);
}

function humanBytes(...args: any[]): any {
  return cli.humanBytes(...args);
}

function relativeTime(...args: any[]): any {
  return cli.relativeTime(...args);
}

function resolveSigningAgentId(...args: any[]): any {
  return cli.resolveSigningAgentId(...args);
}

function sortSoulKeyEntries(...args: any[]): any {
  return cli.sortSoulKeyEntries(...args);
}

function defaultDataDir(...args: any[]): any {
  return cli.defaultDataDir(...args);
}

function readHarperConfig(...args: any[]): any {
  return cli.readHarperConfig(...args);
}

function readPortFromConfig(): number | null {
  return cli.readPortFromConfig();
}

function resolveHttpPort(...args: any[]): any {
  return cli.resolveHttpPort(...args);
}

/**
 * flair#2034 §2: the version-and-tree advice `flair status` prints, decided in
 * ONE place from one comparison, each hint at most once:
 *
 *   - a PROVEN tree divergence prints the divergence block (both trees, both
 *     versions — "unknown" where one cannot be read — and the remedy) INSTEAD
 *     of the CLI's "is behind — run: flair upgrade" hint, which would upgrade
 *     the wrong tree;
 *   - otherwise the CLI-currency hint (this CLI vs the latest published) prints
 *     once, and — separately — the server-currency line when the running
 *     server's version differs from this CLI's. Its advice depends on what is
 *     proven: `flair restart` only when the instance serves this CLI's own
 *     tree; no local remedy when the serving tree is unknown.
 *
 * Pure: returns the lines; the caller prints them.
 */
export function statusVersionAdvice(input: {
  cliVersion: string;
  runningVersion: string | null;
  versionNudge: { severity: string; message: string } | null;
  latest: string | null;
  tree: TreeAssessment | null;
}): Array<{ tone: "red" | "yellow" | "dim" | "plain"; text: string }> {
  const out: Array<{ tone: "red" | "yellow" | "dim" | "plain"; text: string }> = [];
  const t = input.tree;
  // A separately managed tree (a plain tree, a checkout) is the steady state of
  // such a deployment; it is named only when its version differs from this CLI's.
  const nameSeparate = t?.state === "separate" && input.runningVersion !== input.cliVersion;
  if (t && (t.state === "diverged" || nameSeparate)) {
    const tone = t.state === "diverged" ? "yellow" : "plain";
    for (const line of formatTreeAssessmentLines(t, { latest: input.latest, context: "status" })) out.push({ tone, text: line });
    if (t.state === "diverged") return out;
  }
  if (input.versionNudge) {
    out.push({ tone: input.versionNudge.severity === "red" ? "red" : "yellow", text: `⚠ ${input.versionNudge.message}` });
  }
  const rv = input.runningVersion;
  if (rv === null) {
    out.push({ tone: "dim", text: `server version: unknown (this CLI is flair ${input.cliVersion})` });
  } else if (rv !== input.cliVersion) {
    if (t?.state === "same") {
      out.push({
        tone: "yellow",
        text: `⚠ the server is running flair ${rv}; this CLI (the same install tree) is ${input.cliVersion} — run: flair restart`,
      });
    } else if (!nameSeparate) {
      out.push({
        tone: "yellow",
        text:
          `⚠ the server is running flair ${rv}; this CLI is ${input.cliVersion}. ` +
          (t ? formatServingTreeLine(t) : "serving install tree: unknown") +
          ", so this CLI cannot say which tree to update.",
      });
    }
  }
  return out;
}

/**
 * Local install-health warnings that `flair doctor` also checks (flair#852).
 *
 * The ops-API bind is read from the same harper-config.yaml doctor reads.
 * Only judged for a loopback target: the LOCAL install's config says nothing
 * about a remote instance, and warning about the wrong machine is its own lie.
 *
 * Both `flair status` and `flair status deep` use this local install check.
 */
export function localOpsApiWarnings(
  baseUrl: string,
  dataDir: string = defaultDataDir(),
): Array<{ level: string; message: string }> {
  const out: Array<{ level: string; message: string }> = [];
  if (!isLocalhostUrl(baseUrl)) return out;
  const finding = opsApiBindFinding(readHarperConfig(dataDir));
  if (finding?.allInterfaces) {
    // Name where the full explanation + fix live, matching the status warning
    // convention (docs/quickstart.md: a warning names the command to run).
    out.push({ level: "warn", message: `${finding.message} — run \`flair doctor\` for the fix` });
  }
  return out;
}

/**
 * Local agent-key mode warnings (flair#3077). Read-only, and judged for a
 * loopback URL only: the keys directory belongs to this host.
 */
export function localKeyModeWarnings(
  baseUrl: string,
  locations: KeyLocation[] = agentKeyLocations(),
): Array<{ level: string; message: string }> {
  if (!isLocalhostUrl(baseUrl)) return [];
  if (keyModesUnsupported()) return [{ level: "info", message: KEY_MODES_UNSUPPORTED_MESSAGE }];
  const scan = scanAgentKeyModes(locations);
  const warnings: Array<{ level: string; message: string }> = scan.unreadable.map(({ dir, code }) => ({
    level: "warn",
    message: `agent key directory ${dir} could not be read (${code}) — key file modes not checked`,
  }));
  for (const finding of scan.findings) {
    warnings.push({ level: "warn", message: formatKeyModeFinding(finding) });
  }
  return warnings;
}

function federationPeerCountParts(peers: {
  connected?: number;
  disconnected?: number;
  revoked?: number;
  unknown?: number;
}): string[] {
  const connected = Number(peers?.connected ?? 0);
  const disconnected = Number(peers?.disconnected ?? 0);
  const revoked = Number(peers?.revoked ?? 0);
  const unknown = Number(peers?.unknown ?? 0);
  const parts = [
    render.wrap(connected > 0 ? render.c.green : render.c.dim, `${connected} connected`),
    render.wrap(disconnected > 0 ? render.c.yellow : render.c.dim, `${disconnected} down`),
    render.wrap(revoked > 0 ? render.c.red : render.c.dim, `${revoked} revoked`),
  ];
  if (unknown > 0) {
    parts.push(render.wrap(render.c.dim, `${unknown} unknown`));
  }
  return parts;
}


function oauthSummaryLines(o: any): string[] {
  const clients = Number(o?.clients ?? 0);
  const idps = Number(o?.idpConfigs ?? 0);
  const tokens = Number(o?.activeTokens ?? 0);
  return [
    "\nOAuth:",
    `  Clients:     ${clients}   IdPs: ${idps}   Active tokens: ${tokens}`,
  ];
}


function oauthDetailLines(o: any): string[] {
  const clients = Number(o?.clients ?? 0);
  const idps = Number(o?.idpConfigs ?? 0);
  const tokens = Number(o?.activeTokens ?? 0);
  const out: string[] = [
    "OAuth:",
    `  Clients:       ${clients}`,
    `  IdP configs:   ${idps}`,
    `  Active tokens: ${tokens}`,
  ];
  if (Array.isArray(o?.clientList) && o.clientList.length > 0) {
    out.push("", "  Clients:");
    for (const c of o.clientList) {
      const id = String(c?.id ?? "");
      const name = String(c?.name ?? "—");
      const registeredBy = String(c?.registeredBy ?? "—");
      const createdAt = String(c?.createdAt ?? "—");
      out.push(`    ${id}  ${name}  ${registeredBy}  ${createdAt}`);
    }
  }
  if (Array.isArray(o?.idpList) && o.idpList.length > 0) {
    out.push("", "  IdPs:");
    for (const i of o.idpList) {
      const id = String(i?.id ?? "");
      const name = String(i?.name ?? "—");
      const issuer = String(i?.issuer ?? "—");
      out.push(`    ${id}  ${name}  ${issuer}`);
    }
  }
  return out;
}

// Common localhost ports a running Flair daemon might be on. Used by
// discoverLocalFlairPort when the configured URL is unreachable, to detect
// config-vs-daemon port drift. Order is ad-hoc — first hit wins.
//
// 9926: original default (long-running early installs predate the bump)
// 19926: current default (DEFAULT_PORT)
// 19925: ops-anvil VM secondary

const LOCAL_FLAIR_PROBE_PORTS = [9926, 19926, 19925];

/** The BM25 line /HealthDetail already formatted. Null on an older server. */
export function formatBm25StatusLine(bm25: { summary?: unknown } | null | undefined): string | null {
  if (!bm25 || typeof bm25.summary !== "string") return null;
  const summary = bm25.summary.trim();
  return summary.length > 0 ? summary : null;
}

/**
 * The unreachable-path guidance for a localhost target, as printable lines.
 *
 * flair#1719: the old message asserted "Your config points at <resolved URL>"
 * without ever reading the config, and then told the user to "set port: N" in
 * a file that may already say exactly that — a remedy that cannot work. This
 * reads the per-user config and only names it when it actually disagrees with
 * the running daemon; when the config is already correct it points at the
 * command that reconciles the instance record instead of the file.
 *
 * Pure so the wording is pinned by a unit test (the daemon is not required).
 */
export function formatPortDriftGuidance(args: {
  baseUrl: string;
  discoveredPort: number | null;
  configuredPort: number | null;
}): string[] {
  const lines: string[] = [];
  if (args.discoveredPort == null) {
    if (args.configuredPort != null) {
      lines.push(`\n  ~/.flair/config.yaml records port ${args.configuredPort}, but nothing answered there.`);
    }
    lines.push(`\n  Run: flair start  or  flair doctor`);
    return lines;
  }

  const altUrl = `http://127.0.0.1:${args.discoveredPort}`;
  lines.push(`\n  ⚠ Found a Flair daemon listening on port ${args.discoveredPort} (URL: ${altUrl}).`);

  if (args.configuredPort === args.discoveredPort) {
    // The config already names the running port. The divergence is in the
    // instance's own record, not the operator's config — do not send them to
    // edit a file that is already right.
    lines.push(`    ~/.flair/config.yaml already records port ${args.configuredPort}; the resolved URL (${args.baseUrl}) is not that port.`);
    lines.push(`\n  Quick fix: FLAIR_URL=${altUrl} flair status`);
    lines.push(`  Permanent fix: flair doctor  (reconcile the instance's recorded port with the running daemon)`);
  } else if (args.configuredPort != null) {
    lines.push(`    ~/.flair/config.yaml records port ${args.configuredPort}; the daemon is on ${args.discoveredPort}.`);
    lines.push(`\n  Quick fix: FLAIR_URL=${altUrl} flair status`);
    lines.push(`  Permanent fix: edit ~/.flair/config.yaml to set port: ${args.discoveredPort}`);
    lines.push(`  Or: flair doctor`);
  } else {
    lines.push(`    No port is recorded in ~/.flair/config.yaml.`);
    lines.push(`\n  Quick fix: FLAIR_URL=${altUrl} flair status`);
    lines.push(`  Permanent fix: edit ~/.flair/config.yaml to set port: ${args.discoveredPort}`);
    lines.push(`  Or: flair doctor`);
  }
  return lines;
}

/** Whether `url` names a local destination, using the shared `isLoopbackUrl`
 *  rule: `localhost` and `.localhost` names, the unspecified addresses
 *  `0.0.0.0`, `[::]` and `[::ffff:0:0]`, `::1`, and IPv4 `127.0.0.0/8`
 *  including its IPv4-mapped IPv6 forms. */
export function isLocalhostUrl(url: string): boolean {
  return isLoopbackUrl(url);
}

/** The port of `url`, also when it is the default port of the protocol. */
const portOf = (url: string): number => { const { port, protocol } = new URL(url); return Number(port || (protocol === "https:" ? 443 : 80)); };

/** Whether the CLI reads the instance that it resolves on this machine. With a nonempty `--target` it never does; with FLAIR_TARGET only when a positive --port was typed, which comes before it. */
function queriesThisMachine(opts: any, baseUrl: string): boolean {
  if (!isLocalhostUrl(baseUrl) || opts.target || (process.env.FLAIR_TARGET && typedPort(opts) === null)) return false;
  return portOf(baseUrl) === resolveHttpPort(opts);
}

/**
 * The server does not ask launchd or systemd about the REM nightly (flair#3641). For an instance on
 * this machine, this puts their answer into `rem.nightlyEnabled`, and a warning about an active
 * nightly that does not run beside the server's. An active job that names another address puts that address
 * into `rem.nightlyInstance` (flair#3653). `rem.nightlyEnabled` is then false for another local port with the
 * same protocol, and null for the rest, because it can be the same instance. For every instance whose nightly is
 * not reported as disabled, a last run that failed, is unresolved or was refused is a warning too (flair#3652).
 */
async function askNightly(opts: any, baseUrl: string, healthData: any): Promise<void> {
  const rem = healthData?.rem;
  if (!rem) return;
  delete rem.nightlyInstance; // only the job file on this machine fills it
  const warn = (message: string) => { healthData.warnings = [...(Array.isArray(healthData.warnings) ? healthData.warnings : []), { level: "warn", message }]; };
  let active: boolean | null = null;
  try {
    if (queriesThisMachine(opts, baseUrl)) {
      const job = (await import("../rem/scheduler.js")).schedulerStatus(), local = isLoopbackUrl(job.instance);
      const elsewhere = job.active && job.instance && !(local && portOf(job.instance) === portOf(baseUrl));
      if (elsewhere) rem.nightlyInstance = job.instance;
      active = rem.nightlyEnabled = !elsewhere ? job.active : local && new URL(job.instance!).protocol === new URL(baseUrl).protocol ? false : null;
    }
  } catch { /* no port, or a lookup that throws: the server's answer stays */ }
  if (active && typeof rem.lastNightlyAt === "string" && Date.now() - Date.parse(rem.lastNightlyAt) > 48 * 3600 * 1000) warn("nightly REM hasn't run in >48h");
  if (rem.nightlyEnabled !== false && ["failed", "unresolved", "refused"].includes(rem.lastNightlyStatus)) warn(`Last REM nightly: ${rem.lastNightlyStatus}. See why on its host: flair rem nightly status`);
}

/** The end of a "Last nightly" line: how the run ended, or nothing when the server gives no word that is known here. */
const nightlyEnding = (rem: any): string => nightlyStatus(rem.lastNightlyStatus) ? `, ${rem.lastNightlyStatus}` : "";

/** What the "Nightly" line says when the job works for another address (flair#3653). */
const nightlyElsewhere = (rem: any): string | undefined => rem.nightlyInstance ? `enabled for ${rem.nightlyInstance}` : undefined;

/**
 * When a configured-localhost URL is unreachable, probe a small candidate-port
 * set to detect a daemon listening on a different port (config drift). Returns
 * the first responsive port, or null if none. Excludes the original port from
 * the probe set so we don't repeat the failed call.
 *
 * Runs sequentially with a 500ms timeout per probe — typical 3-port sweep
 * completes in <1.5s on a healthy box, faster on an unhealthy one.
 */

export async function discoverLocalFlairPort(originalUrl: string, unauthorizedUrl?: string | null): Promise<number | null> {
  if (!isLocalhostUrl(originalUrl)) return null;
  let originalPort: number | null = null;
  try { originalPort = Number(new URL(originalUrl).port) || null; } catch { /* ignore */ }
  // flair#3232: the port of the reported unauthorizedUrl is not offered as a
  // Flair daemon. That is the URL probed (after a redirect the server that
  // answered can be on another port); other local ports that answer 401 are
  // still offered.
  let unauthorizedPort: number | null = null;
  if (unauthorizedUrl && isLocalhostUrl(unauthorizedUrl)) {
    try { unauthorizedPort = Number(new URL(unauthorizedUrl).port) || null; } catch { /* ignore */ }
  }
  for (const port of LOCAL_FLAIR_PROBE_PORTS) {
    if (port === originalPort || port === unauthorizedPort) continue;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/Health`, { signal: AbortSignal.timeout(500) });
      // Treat 401 (auth required) the same as 200 — the daemon is alive,
      // we just can't see /Health without admin auth. The point is to detect
      // "something is listening" not "we have full access".
      if (res.ok || res.status === 401) return port;
    } catch { /* port not listening, try next */ }
  }
  return null;
}


/** Freshness of the newest distillation from a completed cycle with no errors or skips, observed in the server-local log tail. */
export const DISTILL_STALE_AFTER_MS = 2 * 24 * 3600 * 1000;

export interface DistillStaleness {
  lastDistilledAt: string | null;
  stale: boolean;
}

export function distillationStaleness(rem: {
  lastDistilledAt?: string | null;
  lastDistillationIncomplete?: boolean;
  pendingCandidates?: number | null;
  nightlyEnabled?: boolean | null;
}, now: number = Date.now()): DistillStaleness {
  const last = typeof rem.lastDistilledAt === "string" && rem.lastDistilledAt.length > 0
    ? rem.lastDistilledAt
    : null;
  const pending = typeof rem.pendingCandidates === "number" ? rem.pendingCandidates : null;
  const age = last ? now - new Date(last).getTime() : null;
  const stale = pending === 0
    && rem.nightlyEnabled !== false
    && (rem.lastDistillationIncomplete === true || age === null || !Number.isFinite(age) || age > DISTILL_STALE_AFTER_MS);
  return { lastDistilledAt: last, stale };
}

/** Observed server-local log-tail time and freshness. */
export function distillStalenessLine(ds: DistillStaleness, relative: (iso: string) => string): string {
  const base = (ds.lastDistilledAt ? relative(ds.lastDistilledAt) : "not observed") + " (server-local log tail)";
  return ds.stale ? base + DISTILL_STALE_HINT : base;
}

const DISTILL_STALE_HINT = " — no recent complete distillation observed";

export function register(program: Command): void {
  const __pkgVersion = cli.__pkgVersion;


// Renders OAuth status lines from non-secret metadata. /HealthDetail never
// returns clientSecret — only counts and identifying fields (id, name,
// registeredBy, createdAt, issuer). Inputs are coerced to scalar primitives
// before formatting to keep the display values clearly separated from the
// source record.
/** Colored `N connected · N down · N revoked` (+ unknown when > 0). */



const statusCmd = program
  .command("status")
  .description("Show Flair instance status, memory stats, and agent info")
  .option("--port <port>", "Harper HTTP port")
  .option("--url <url>", "Flair base URL (overrides --port)")
  .option("--target <url>", "Remote Flair URL (env: FLAIR_TARGET; alias for --url)")
  .option("--json", "Output as JSON")
  .option("--agent <id>", "Agent ID for authenticated detail (or set FLAIR_AGENT_ID)")
  .action(async (opts) => {
    const { agentId: statusAgentId, source: statusSource } = resolveSigningAgentId(opts, "status");
    const { healthy, baseUrl, healthData, unauthorizedUrl } = await fetchHealthDetail(opts, statusAgentId, statusSource);
    await askNightly(opts, baseUrl, healthData);

    // Local ops-API bind (flair#852). `flair doctor` reads this from the same
    // harper-config.yaml; the two commands must not disagree. A bare ops port
    // is Harper's all-interfaces default, so reporting "all checks passing"
    // while it is exposed is a lying green.
    const localWarnings = [...localOpsApiWarnings(baseUrl), ...localKeyModeWarnings(baseUrl)];

    // When unreachable on a localhost URL, probe candidate ports to detect
    // config-vs-daemon port drift. Surface the actually-listening
    // port with a fix recipe — better UX than just "unreachable."
    // A positive --port names the instance: the configured port was not asked,
    // and no other port is looked for.
    const portNamed = typedPort(opts) !== null;
    let discoveredPort: number | null = null;
    if (!healthy && !portNamed && isLocalhostUrl(baseUrl)) {
      discoveredPort = await discoverLocalFlairPort(baseUrl, unauthorizedUrl);
    }

    // Version-behind check (flair#587) — offline-tolerant + cached, so this
    // never fails `status` when the registry is unreachable, and costs no
    // network round trip on the common up-to-date path. When a cached answer
    // would print a nudge it spends one short-timeout refetch so the printed
    // fact is current (flair#1341). Independent of Harper health; runs either way.
    const versionCheckResult = await checkVersion(__pkgVersion);
    const versionNudge = formatVersionNudge(versionCheckResult);
    // flair#1692: name the registry (and where it came from) on every status
    // check, so a redirected mirror is never silent — including when the
    // version answer came from cache and no network request was made.
    const registryNotice = await resolveRegistryNotice(FLAIR_PKG_NAME);

    // flair#2034 §2: which install tree serves the instance that answered —
    // proven from the service manager that owns the answering process, or
    // unknown. Only a local query of this data dir's instance can be proven.
    const runningVersion: string | null =
      typeof healthData?.version === "string" && healthData.version !== "" ? healthData.version : null;
    let treeAssessment: TreeAssessment | null = null;
    if (healthy) {
      try {
        const port = resolveHttpPort(opts);
        treeAssessment = cli.assessInstallTree(defaultDataDir(), port, {
          local: queriesThisMachine(opts, baseUrl),
          queryUrl: baseUrl,
          respondingPid: typeof healthData?.pid === "number" ? healthData.pid : null,
          runningVersion,
        }) as TreeAssessment;
      } catch {
        treeAssessment = null;
      }
    }

    if (opts.json) {
      const out: any = { healthy, url: baseUrl, flairVersion: __pkgVersion, ...healthData };
      if (localWarnings.length > 0) {
        out.warnings = [
          ...localWarnings,
          ...(Array.isArray(healthData?.warnings) ? healthData.warnings : []),
        ];
      }
      if (discoveredPort != null) out.discoveredPort = discoveredPort;
      if (versionCheckResult.latest) out.latestVersion = versionCheckResult.latest;
      // flair#2034 §2: the same install-tree comparison the human output uses.
      out.serverVersion = runningVersion;
      out.installTree = treeAssessment ? treeAssessmentJson(treeAssessment) : null;
      if (registryNotice.line) out.registry = registryNotice.line;
      if (registryNotice.error) out.registryError = registryNotice.error;
      console.log(JSON.stringify(out, null, 2));
      if (!healthy) process.exit(1);
      return;
    }

    if (!healthy) {
      if (unauthorizedUrl) {
        // flair#3232: a server answered, so this is not "unreachable".
        console.log(`Flair v${__pkgVersion} — 🔴 /Health probe returned 401`);
        console.log(`  Probed URL:  ${unauthorizedUrl}`);
        console.log(`  A current Flair serves /Health without auth; this may be another server, a Flair older than public /Health, or a proxy that requires auth.`);
      } else {
        console.log(`Flair v${__pkgVersion} — 🔴 unreachable`);
        console.log(`  URL:  ${baseUrl}`);
      }
      for (const warning of localWarnings) console.log(`  ⚠ ${escapeTerminalText(warning.message)}`);
      if (registryNotice.line) console.log(`  ${registryNotice.line}`);
      if (registryNotice.error) console.log(`  ⚠ ${registryNotice.error}`);
      if (discoveredPort != null) {
        for (const line of formatPortDriftGuidance({
          baseUrl,
          discoveredPort,
          configuredPort: readPortFromConfig(),
        })) {
          console.log(line);
        }
      } else if (!unauthorizedUrl) {
        for (const line of formatPortDriftGuidance({
          baseUrl,
          discoveredPort: null,
          configuredPort: portNamed ? null : readPortFromConfig(),
        })) {
          console.log(line);
        }
      }
      if (versionNudge) {
        const color = versionNudge.severity === "red" ? render.c.red : render.c.yellow;
        console.log(`\n  ${render.wrap(color, "⚠")} ${render.wrap(color, versionNudge.message)}`);
      }
      process.exit(1);
    }

    const uptimeSec = healthData?.uptimeSeconds;
    let uptimeStr = "";
    if (uptimeSec != null) {
      const d = Math.floor(uptimeSec / 86400);
      const h = Math.floor((uptimeSec % 86400) / 3600);
      const m = Math.floor((uptimeSec % 3600) / 60);
      uptimeStr = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
    }

    const pid = healthData?.pid ?? "";
    const agents = healthData?.agents;
    const memories = healthData?.memories;
    const warnings: Array<{ level: string; message: string }> =
      Array.isArray(healthData?.warnings) ? healthData.warnings : [];
    // Scope warnings to the filtered agent if --agent is set
    const scopedWarnings = [...localWarnings, ...(opts.agent && healthData?.agents?.perAgent
      ? warnings.filter((w: any) => {
          // Hash-fallback warnings contain agent-specific counts
          if (w.message.includes("hash-fallback")) {
            const match = w.message.match(/\b(\d+)\/(\d+) \((\d+)%\)/);
            if (match) {
              const hashCount = parseInt(match[1]);
              const totalCount = parseInt(match[2]);
              const agentRow = healthData.agents.perAgent.find((r: any) => r.id === opts.agent);
              if (agentRow && agentRow.hashFallback === hashCount && agentRow.memoryCount === totalCount) {
                return true;
              }
              return false;
            }
          }
          // Mixed-model / outstanding stamp-migration warnings are fleet-wide; keep them
          if (w.message.includes("multiple embedding models")) return true;
          if (w.message.includes("embedding-stamp") || w.message.includes("duplicate detection is inactive")) return true;
          // Federation warnings are fleet-wide; keep them
          if (w.message.includes("federation")) return true;
          // REM warnings are fleet-wide; keep them
          if (w.message.includes("REM") || w.message.includes("nightly")) return true;
          // Ops-API bind is a host fact, not per-agent; keep it
          if (w.message.includes("Ops API bound")) return true;
          // Default: keep fleet-wide warnings
          return !w.message.includes(opts.agent);
        })
      : warnings)];

    const hasWarn = scopedWarnings.some((w) => w.level === "warn");
    const headerIcon = hasWarn ? render.icons.warn : render.icons.ok;

    const versionStr = render.wrap(render.c.bold, `Flair v${__pkgVersion}`);
    const runStatus = `${headerIcon} ${render.wrap(render.c.green, "running")}`;
    const pidPart = pid ? render.wrap(render.c.dim, `PID ${pid}`) : "";
    const uptimePart = uptimeStr ? render.wrap(render.c.dim, `uptime ${uptimeStr}`) : "";
    const metaParts = [pidPart, uptimePart].filter(Boolean).join(render.wrap(render.c.dim, " · "));
    console.log(`${versionStr} ${render.wrap(render.c.dim, "—")} ${runStatus}${metaParts ? `  ${metaParts}` : ""}`);
    console.log(render.kv("URL", baseUrl));
    if (registryNotice.line) console.log(render.kv("Registry", registryNotice.line.replace(/^registry:\s*/, "")));
    if (registryNotice.error) console.log(`  ${render.icons.warn} ${render.wrap(render.c.yellow, registryNotice.error)}`);

    // flair#2034 §2: every version / install-tree hint, decided once.
    const advice = statusVersionAdvice({
      cliVersion: __pkgVersion,
      runningVersion,
      versionNudge,
      latest: versionCheckResult.latest ?? null,
      tree: treeAssessment,
    });
    if (advice.length > 0) console.log("");
    for (const a of advice) {
      const color = a.tone === "red" ? render.c.red : a.tone === "yellow" ? render.c.yellow : a.tone === "dim" ? render.c.dim : null;
      console.log(`  ${color ? render.wrap(color, a.text) : a.text}`);
    }

    if (scopedWarnings.length > 0) {
      console.log(`\n${render.wrap(render.c.bold, "Warnings")}  ${render.wrap(render.c.dim, `(${scopedWarnings.length})`)}`);
      for (const w of scopedWarnings) {
        const icon = w.level === "warn" ? render.icons.warn : render.icons.info;
        console.log(`  ${icon} ${escapeTerminalText(w.message)}`);
      }
    }

    if (memories) {
      console.log(`\n${render.wrap(render.c.bold, "Memory")}`);
      const embStr = memories.withEmbeddings > 0 ? `${memories.withEmbeddings} embedded` : "";
      const hashStr = memories.hashFallback > 0 ? `${memories.hashFallback} hash` : "";
      const detail = [embStr, hashStr].filter(Boolean).join(", ");
      console.log(render.kv("Total", `${render.wrap(render.c.bold, String(memories.total))}${detail ? ` ${render.wrap(render.c.dim, `(${detail})`)}` : ""}`));
      if (memories.modelCounts && typeof memories.modelCounts === "object") {
        const entries = Object.entries(memories.modelCounts as Record<string, number>)
          .filter(([, n]) => n > 0)
          .sort((a, b) => b[1] - a[1]);
        if (entries.length > 0) {
          const formatted = entries.map(([k, n]: [string, number]) => `${render.wrap(render.c.cyan, escapeTerminalText(k))}:${n}`).join(render.wrap(render.c.dim, ", "));
          console.log(render.kv("Embeddings", formatted));
        }
      }
      if (memories.byDurability) {
        const d = memories.byDurability;
        const parts = [
          `${render.wrap(render.c.magenta, "permanent")}:${d.permanent ?? 0}`,
          `${render.wrap(render.c.blue, "persistent")}:${d.persistent ?? 0}`,
          `${render.wrap(render.c.cyan, "standard")}:${d.standard ?? 0}`,
          `${render.wrap(render.c.gray, "ephemeral")}:${d.ephemeral ?? 0}`,
        ];
        console.log(render.kv("Durability", parts.join(render.wrap(render.c.dim, " · "))));
      }
      if (typeof memories.archived === "number") console.log(render.kv("Archived", String(memories.archived)));
      if (typeof memories.expired === "number" && memories.expired > 0) {
        console.log(render.kv("Expired", `${render.wrap(render.c.yellow, String(memories.expired))}`));
      }
      if (healthData?.lastWrite) console.log(render.kv("Last write", render.relativeTime(healthData.lastWrite)));
    }

    const bm25Line = formatBm25StatusLine(healthData?.bm25);
    if (bm25Line) console.log(render.kv("BM25 index", escapeTerminalText(bm25Line)));

    if (agents) {
      if (agents.count > 0) {
        console.log(`\n${render.wrap(render.c.bold, "Agents")}`);
        const nameStr = agents.names?.length > 0 ? ` ${render.wrap(render.c.dim, "—")} ${agents.names.map((n: string) => escapeTerminalText(n)).join(render.wrap(render.c.dim, ", "))}` : "";
        console.log(render.kv("Total", `${render.wrap(render.c.bold, String(agents.count))}${nameStr}`));
        if (Array.isArray(agents.perAgent) && agents.perAgent.length > 0) {
          // When the Memory scan did not complete, every row's memory-derived
          // value is null (unknown), never zero. The plain table displays
          // memoryCount and lastWriteAt; the deep table displays those plus
          // hashFallback and writes24h. usageCount is not displayed.
          const idCell = (v: unknown) => escapeTerminalText(String(v ?? ""));
          const countCell = (v: unknown) => (typeof v === "number" ? String(v) : "unknown");
          const lastWriteCell = (v: unknown, row: Record<string, unknown>) =>
            typeof row.memoryCount === "number" ? render.relativeTime(v as string | null) : "unknown";
          const hasDeep = agents.perAgent.some(
            (r: any) => typeof r.hashFallback === "number" || typeof r.writes24h === "number",
          );
          const cols: render.TableColumn[] = hasDeep
            ? [
                { label: "id", key: "id", format: idCell },
                { label: "memories", key: "memoryCount", align: "right", format: countCell },
                { label: "hash_fb", key: "hashFallback", align: "right", format: (v, row) => (typeof v === "number" ? String(v) : typeof row.memoryCount === "number" ? "—" : "unknown") },
                { label: "24h", key: "writes24h", align: "right", format: (v, row) => (typeof v === "number" ? String(v) : typeof row.memoryCount === "number" ? "—" : "unknown") },
                { label: "last_write", key: "lastWriteAt", format: lastWriteCell },
              ]
            : [
                { label: "id", key: "id", format: idCell },
                { label: "memories", key: "memoryCount", align: "right", format: countCell },
                { label: "last_write", key: "lastWriteAt", format: lastWriteCell },
              ];
          console.log(render.table(cols, agents.perAgent as Array<Record<string, unknown>>));
        }
      }
      if (agents.unregisteredMemoryAuthors === null) {
        console.log(render.kv("Unregistered memory owners", render.wrap(render.c.dim, "unavailable — memory scan did not complete")));
      } else if (Array.isArray(agents.unregisteredMemoryAuthors) && agents.unregisteredMemoryAuthors.length > 0) {
        const owners = agents.unregisteredMemoryAuthors.map(
          (r: any) => `${escapeTerminalText(String(r.id ?? ""))} (${r.memoryCount} ${r.memoryCount === 1 ? "memory" : "memories"})`,
        );
        console.log(render.kv("Unregistered memory owners", owners.join(render.wrap(render.c.dim, ", "))));
      }
    }

    if (healthData?.relationships) {
      const r = healthData.relationships;
      console.log(`\n${render.wrap(render.c.bold, "Relationships")}`);
      console.log(render.kv("Total", `${r.total}  ${render.wrap(render.c.dim, `(${r.active} active)`)}`));
    }

    if (healthData?.soul && healthData.soul.total > 0) {
      const s = healthData.soul;
      console.log(`\n${render.wrap(render.c.bold, "Soul")}`);
      const entries = sortSoulKeyEntries(s.byKey ?? {});
      const parts = entries.map(([k, n]: [string, number]) => `${render.wrap(render.c.cyan, escapeTerminalText(k))}:${n}`);
      const suffix = parts.length > 0
        ? ` ${render.wrap(render.c.dim, "—")} ${parts.join(render.wrap(render.c.dim, " · "))}`
        : "";
      console.log(render.kv("Entries", `${render.wrap(render.c.bold, String(s.total))}${suffix}`));
    } else if (typeof healthData?.soulEntries === "number" && healthData.soulEntries > 0) {
      console.log(`\n${render.wrap(render.c.bold, "Soul")}`);
      console.log(render.kv("Entries", String(healthData.soulEntries)));
    }

    if (healthData?.rem) {
      const r = healthData.rem;
      console.log(`\n${render.wrap(render.c.bold, "REM")}`);
      if (r.lastLightAt) console.log(render.kv("Last light", render.relativeTime(r.lastLightAt)));
      if (r.lastRapidAt) console.log(render.kv("Last rapid", render.relativeTime(r.lastRapidAt)));
      if (r.lastRestorativeAt) console.log(render.kv("Last restorative", render.relativeTime(r.lastRestorativeAt)));
      const nightlyTxt = r.nightlyEnabled === true
        ? render.wrap(render.c.green, "enabled")
        : r.nightlyEnabled === false
          ? render.wrap(render.c.dim, "disabled")
          : render.wrap(render.c.dim, "unknown (check on its host: flair rem nightly status)");
      console.log(render.kv("Nightly", nightlyElsewhere(r) ?? nightlyTxt));
      if (r.nightlyEnabled && r.lastNightlyAt) console.log(render.kv("Last nightly", render.relativeTime(r.lastNightlyAt) + nightlyEnding(r)));
      const ds = distillationStaleness(r);
      if (typeof r.pendingCandidates === "number") {
        console.log(render.kv("Pending candidates", render.wrap(ds.stale || r.pendingCandidates > 0 ? render.c.yellow : render.c.dim, String(r.pendingCandidates))));
      }
      if (typeof r.pendingCandidates === "number" || ds.lastDistilledAt || ds.stale) {
        const text = distillStalenessLine(ds, render.relativeTime);
        console.log(render.kv("Last distilled", ds.stale ? render.wrap(render.c.yellow, text) : render.wrap(render.c.dim, text)));
      }
    }

    if (healthData?.federation) {
      const f = healthData.federation;
      console.log(`\n${render.wrap(render.c.bold, "Federation")}`);
      if (f.instance) {
        const statusColor = f.instance.status === "active" ? render.c.green : render.c.yellow;
        console.log(render.kv("Instance", `${escapeTerminalText(String(f.instance.id ?? ""))}  ${render.wrap(render.c.dim, "(")}${escapeTerminalText(String(f.instance.role ?? "—"))}${render.wrap(render.c.dim, ", ")}${render.wrap(statusColor, escapeTerminalText(String(f.instance.status ?? "—")))}${render.wrap(render.c.dim, ")")}`));
      }
      if (f.peers) {
        const parts = federationPeerCountParts(f.peers);
        console.log(render.kv("Peers", `${render.wrap(render.c.bold, String(f.peers.total))} ${render.wrap(render.c.dim, "—")} ${parts.join(render.wrap(render.c.dim, " · "))}`));
      }
      if (f.pendingTokens > 0) console.log(render.kv("Pairing", `${render.wrap(render.c.yellow, String(f.pendingTokens))} unconsumed token(s)`));
    } else {
      console.log(`\n${render.wrap(render.c.bold, "Federation")}  ${render.wrap(render.c.dim, "not configured")}`);
    }

    if (healthData?.oauth) {
      const lines = oauthSummaryLines(healthData.oauth);
      // Tweak the "OAuth:" header to bold; downstream lines are aligned k/v which already look fine
      for (const line of lines) {
        if (line.trim() === "OAuth:") console.log(`\n${render.wrap(render.c.bold, "OAuth")}`);
        else console.log(line);
      }
    }

    if (healthData?.bridges) {
      const b = healthData.bridges;
      console.log(`\n${render.wrap(render.c.bold, "Bridges")}`);
      if (Array.isArray(b.installed) && b.installed.length > 0) console.log(render.kv("Installed", b.installed.map((n: string) => escapeTerminalText(n)).join(render.wrap(render.c.dim, ", "))));
      if (b.lastImport) console.log(render.kv("Last import", render.relativeTime(b.lastImport)));
      if (b.lastExport) console.log(render.kv("Last export", render.relativeTime(b.lastExport)));
    } else {
      console.log(`\n${render.wrap(render.c.bold, "Bridges")}  ${render.wrap(render.c.dim, "none installed")}`);
    }

    if (healthData?.disk) {
      const d = healthData.disk;
      console.log(`\n${render.wrap(render.c.bold, "Disk")}`);
      console.log(render.kv("Data", `${render.wrap(render.c.dim, escapeTerminalText(String(d.dataDir ?? "")))} ${render.wrap(render.c.dim, "—")} ${render.wrap(render.c.bold, render.humanBytes(d.dataBytes ?? 0))}`));
      console.log(render.kv("Snapshots", `${render.wrap(render.c.dim, escapeTerminalText(String(d.snapshotDir ?? "")))} ${render.wrap(render.c.dim, "—")} ${render.wrap(render.c.bold, render.humanBytes(d.snapshotBytes ?? 0))}`));
    }

    console.log("");
    if (scopedWarnings.length > 0) {
      console.log(`  ${render.icons.warn} ${render.wrap(render.c.yellow, `${scopedWarnings.length} warning${scopedWarnings.length === 1 ? "" : "s"}`)}`);
    } else {
      console.log(`  ${render.icons.ok} ${render.wrap(render.c.green, "all checks passing")}`);
    }
  });


statusCmd
  .command("rem")
  .description("Show REM (memory hygiene) subsystem status")
  .action(async function (this: Command) {
    const opts = this.optsWithGlobals();
    const { healthy, baseUrl, healthData } = await fetchHealthDetail(opts);
    await askNightly(opts, baseUrl, healthData);
    const mode = render.resolveOutputMode(opts);
    if (mode === "json") {
      console.log(render.asJSON({ healthy, rem: healthData?.rem ?? null }));
      if (!healthy) process.exit(1);
      return;
    }
    if (!healthy) {
      console.log(`${render.icons.error} ${render.wrap(render.c.red, "unreachable")}`);
      process.exit(1);
    }
    const r = healthData?.rem;
    if (!r) {
      console.log(`${render.wrap(render.c.bold, "REM")}  ${render.wrap(render.c.dim, "unknown (the server gave no REM state)")}`);
      return;
    }
    console.log(render.wrap(render.c.bold, "REM"));
    console.log(render.kv("Last light", render.relativeTime(r.lastLightAt), 18));
    console.log(render.kv("Last rapid", render.relativeTime(r.lastRapidAt), 18));
    console.log(render.kv("Last restorative", render.relativeTime(r.lastRestorativeAt), 18));
    const nightlyTxt = r.nightlyEnabled === true
      ? render.wrap(render.c.green, "enabled")
      : r.nightlyEnabled === false
        ? render.wrap(render.c.dim, "disabled")
        : render.wrap(render.c.dim, "unknown (check on its host: flair rem nightly status)");
    console.log(render.kv("Nightly", nightlyElsewhere(r) ?? nightlyTxt, 18));
    if (r.lastNightlyAt) {
      console.log(render.kv("Last nightly", `${render.relativeTime(r.lastNightlyAt)} ${render.wrap(render.c.dim, `(${escapeTerminalText(String(r.lastNightlyAt))})`)}${nightlyEnding(r)}`, 18));
    }
    const ds = distillationStaleness(r);
    if (typeof r.pendingCandidates === "number") {
      const pendingColor = ds.stale || r.pendingCandidates > 0 ? render.c.yellow : render.c.dim;
      console.log(render.kv("Pending candidates", render.wrap(pendingColor, String(r.pendingCandidates)), 18));
    } else {
      console.log(render.kv("Pending candidates", render.wrap(render.c.dim, "— (schema not available)"), 18));
    }
    if (typeof r.pendingCandidates === "number" || ds.lastDistilledAt || ds.stale) {
      const text = distillStalenessLine(ds, render.relativeTime);
      console.log(render.kv("Last distilled", ds.stale ? render.wrap(render.c.yellow, text) : render.wrap(render.c.dim, text), 18));
    }
  });


statusCmd
  .command("federation")
  .description("Show federation subsystem status")
  .action(async function (this: Command) {
    const opts = this.optsWithGlobals();
    const { healthy, healthData } = await fetchHealthDetail(opts);
    const mode = render.resolveOutputMode(opts);
    if (mode === "json") {
      console.log(render.asJSON({ healthy, federation: healthData?.federation ?? null }));
      if (!healthy) process.exit(1);
      return;
    }
    if (!healthy) {
      console.log(`${render.icons.error} ${render.wrap(render.c.red, "unreachable")}`);
      process.exit(1);
    }
    const f = healthData?.federation;
    if (!f) {
      console.log(`${render.wrap(render.c.bold, "Federation")}  ${render.wrap(render.c.dim, "not configured")}`);
      return;
    }
    console.log(render.wrap(render.c.bold, "Federation"));
    if (f.instance) {
      const statusColor = f.instance.status === "active" ? render.c.green : render.c.yellow;
      console.log(render.kv("Instance", `${escapeTerminalText(String(f.instance.id ?? ""))}  ${render.wrap(render.c.dim, "(")}${escapeTerminalText(String(f.instance.role ?? "—"))}${render.wrap(render.c.dim, ", ")}${render.wrap(statusColor, escapeTerminalText(String(f.instance.status ?? "—")))}${render.wrap(render.c.dim, ")")}`));
    } else {
      console.log(render.kv("Instance", render.wrap(render.c.dim, "—")));
    }
    if (f.peers) {
      const parts = federationPeerCountParts(f.peers);
      console.log(render.kv("Peers", `${render.wrap(render.c.bold, String(f.peers.total))} ${render.wrap(render.c.dim, "—")} ${parts.join(render.wrap(render.c.dim, " · "))}`));
    }
    if (typeof f.pendingTokens === "number" && f.pendingTokens > 0) {
      console.log(render.kv("Pairing", `${render.wrap(render.c.yellow, String(f.pendingTokens))} unconsumed token(s)`));
    }
    if (Array.isArray(f.peerList) && f.peerList.length > 0) {
      console.log();
      const cols: render.TableColumn[] = [
        { label: "peer", key: "id", format: (v) => escapeTerminalText(String(v ?? "—")) },
        { label: "role", key: "role", format: (v) => escapeTerminalText(String(v ?? "—")) },
        {
          label: "status",
          key: "status",
          format: (v) => {
            const s = String(v ?? "—");
            const color = s === "paired" || s === "connected" ? render.c.green : s === "revoked" ? render.c.red : render.c.yellow;
            return render.wrap(color, escapeTerminalText(s));
          },
        },
        {
          label: "liveness",
          key: "liveness",
          format: (v) => {
            const s = String(v ?? "—");
            const color = s === "connected" ? render.c.green : s === "disconnected" ? render.c.yellow : s === "revoked" ? render.c.red : render.c.dim;
            return render.wrap(color, escapeTerminalText(s));
          },
        },
        {
          label: "last_sync",
          key: "lastSyncAt",
          format: (v) => {
            const iso = v as string | null;
            if (!iso) return render.wrap(render.c.dim, "never");
            return `${render.relativeTime(iso)} ${render.wrap(render.c.dim, `(${escapeTerminalText(String(iso))})`)}`;
          },
        },
      ];
      console.log(render.table(cols, f.peerList as Array<Record<string, unknown>>));
    }
  });


statusCmd
  .command("auth")
  .description("Show OAuth / IdP subsystem status")
  .action(async function (this: Command) {
    const opts = this.optsWithGlobals();
    const { healthy, healthData } = await fetchHealthDetail(opts);
    const mode = render.resolveOutputMode(opts);
    if (mode === "json") {
      console.log(render.asJSON({ healthy, oauth: healthData?.oauth ?? null }));
      if (!healthy) process.exit(1);
      return;
    }
    if (!healthy) {
      console.log(`${render.icons.error} ${render.wrap(render.c.red, "unreachable")}`);
      process.exit(1);
    }
    const o = healthData?.oauth;
    if (!o) {
      console.log(`${render.wrap(render.c.bold, "OAuth")}  ${render.wrap(render.c.dim, "not configured")}`);
      return;
    }
    console.log(render.wrap(render.c.bold, "OAuth"));
    console.log(render.kv("Clients", render.wrap(render.c.bold, String(Number(o?.clients ?? 0)))));
    console.log(render.kv("IdP configs", String(Number(o?.idpConfigs ?? 0))));
    const tokenColor = Number(o?.activeTokens ?? 0) > 0 ? render.c.green : render.c.dim;
    console.log(render.kv("Active tokens", render.wrap(tokenColor, String(Number(o?.activeTokens ?? 0)))));
    if (Array.isArray(o?.clientList) && o.clientList.length > 0) {
      console.log(`\n  ${render.wrap(render.c.dim, "Clients")}`);
      const cols: render.TableColumn[] = [
        { label: "id", key: "id", format: (v) => escapeTerminalText(String(v ?? "")) },
        { label: "name", key: "name", format: (v) => escapeTerminalText(String(v ?? "—")) },
        { label: "registered_by", key: "registeredBy", format: (v) => escapeTerminalText(String(v ?? "—")) },
        { label: "created_at", key: "createdAt", format: (v) => escapeTerminalText(String(v ?? "—")) },
      ];
      console.log(render.table(cols, o.clientList as Array<Record<string, unknown>>));
    }
    if (Array.isArray(o?.idpList) && o.idpList.length > 0) {
      console.log(`\n  ${render.wrap(render.c.dim, "IdPs")}`);
      const cols: render.TableColumn[] = [
        { label: "id", key: "id", format: (v) => escapeTerminalText(String(v ?? "")) },
        { label: "name", key: "name", format: (v) => escapeTerminalText(String(v ?? "—")) },
        { label: "issuer", key: "issuer", format: (v) => escapeTerminalText(String(v ?? "—")) },
      ];
      console.log(render.table(cols, o.idpList as Array<Record<string, unknown>>));
    }
  });


statusCmd
  .command("bridges")
  .description("Show memory bridges subsystem status")
  .action(async function (this: Command) {
    const opts = this.optsWithGlobals();
    const { healthy, healthData } = await fetchHealthDetail(opts);
    const mode = render.resolveOutputMode(opts);
    if (mode === "json") {
      console.log(render.asJSON({ healthy, bridges: healthData?.bridges ?? null }));
      if (!healthy) process.exit(1);
      return;
    }
    if (!healthy) {
      console.log(`${render.icons.error} ${render.wrap(render.c.red, "unreachable")}`);
      process.exit(1);
    }
    const b = healthData?.bridges;
    if (!b) {
      console.log(`${render.wrap(render.c.bold, "Bridges")}  ${render.wrap(render.c.dim, "none installed (no flair-bridge-* packages found)")}`);
      return;
    }
    console.log(render.wrap(render.c.bold, "Bridges"));
    if (Array.isArray(b.installed) && b.installed.length > 0) {
      console.log(render.kv("Installed", b.installed.join(render.wrap(render.c.dim, ", "))));
    }
    if (b.lastImport) console.log(render.kv("Last import", render.relativeTime(b.lastImport)));
    if (b.lastExport) console.log(render.kv("Last export", render.relativeTime(b.lastExport)));
  });

// `flair status deep` adds verbose sections. Its optional `--bootstrap` posts to
// `/BootstrapMemories` for each selected agent to measure context size.
//
// Plain status summarizes instance health; deep status shows additional
// per-section details and optional bootstrap measurements.


statusCmd
  .command("deep")
  .description("Verbose status + optional bootstrap context size per agent (ops-yph)")
  .option("--bootstrap", "Also measure bootstrap context bytes per agent (slow; admin auth required)")
  .option("--max-tokens <n>", "Bootstrap maxTokens cap when --bootstrap is set", "4000")
  .action(async function (this: Command) {
    const opts = this.optsWithGlobals();
    const { healthy, baseUrl, healthData, detailSigner } = await fetchHealthDetail(opts);
    await askNightly(opts, baseUrl, healthData);

    // `flair status deep` reports the same local install warnings as plain status.
    const localWarnings = [...localOpsApiWarnings(baseUrl), ...localKeyModeWarnings(baseUrl)];

    if (!healthy) {
      if (opts.json) {
        console.log(JSON.stringify({ healthy: false, url: baseUrl, error: "unreachable", warnings: localWarnings }, null, 2));
      } else {
        console.log(`Flair v${__pkgVersion} — 🔴 unreachable`);
        console.log(`  URL:  ${baseUrl}`);
        for (const warning of localWarnings) console.log(`  ⚠ ${escapeTerminalText(warning.message)}`);
        console.log(`\n  Run: flair start  or  flair doctor`);
      }
      process.exit(1);
    }

    // Optional: per-agent bootstrap context bytes. Calls /BootstrapMemories
    // with admin auth (so we can measure on behalf of any agent without holding
    // their keys). 15s timeout per call — bootstrap can be expensive on cold
    // caches or large memory sets. The admin password goes only through the
    // command's credential guard (flair#3232). A refused password yields to the
    // signature of the key whose signed /HealthDetail read got a 2xx answer
    // (else the pinned agent's key), for that agent's own bootstrap only; every
    // other agent is reported not measured, and nothing is sent for it.
    const agentList: string[] =
      (Array.isArray(healthData?.agents?.names) && healthData.agents.names.length > 0
        ? healthData.agents.names
        : Array.isArray(healthData?.agents?.perAgent)
          ? healthData.agents.perAgent.map((r: any) => r.id).filter(Boolean)
          : []) as string[];
    const bootstrapBytes: Record<string, { bytes: number; tokenEstimate?: number; memoriesIncluded?: number; error?: string }> = {};
    // Agents a signed fallback cannot measure (another agent's records), with the reason.
    const bootstrapNotMeasured: Record<string, string> = {};
    let signedAs: string | undefined;
    if (opts.bootstrap && agentList.length > 0) {
      const adminPass = process.env.HDB_ADMIN_PASSWORD || process.env.FLAIR_ADMIN_PASS;
      // The variable the credential came from, which the credential check names (flair#3232).
      const adminPassSource = process.env.HDB_ADMIN_PASSWORD ? "HDB_ADMIN_PASSWORD" : "FLAIR_ADMIN_PASS";
      if (!adminPass) {
        if (!opts.json) {
          console.log("⚠ --bootstrap requires HDB_ADMIN_PASSWORD or FLAIR_ADMIN_PASS env var");
        }
      } else {
        const credential: InstanceCredential = {
          scheme: "basic",
          user: resolveAdminUser(undefined),
          secret: adminPass,
          source: adminPassSource,
        };
        const endpoints = { httpUrl: baseUrl, opsUrl: cli.credentialOpsUrl(baseUrl) };
        const maxTokens = Number.parseInt(String(opts.maxTokens ?? "4000"), 10);
        for (const agentId of agentList) {
          let text = "";
          try {
            const json = await instanceRestRequest(endpoints, credential, "POST", "/BootstrapMemories", { agentId, maxTokens }, {
              agentId: opts.agent || process.env.FLAIR_AGENT_ID,
              // After a refusal, the key that signed the /HealthDetail read signs its own agent's bootstrap (flair#3232).
              signer: detailSigner,
              ownRecordsOf: agentId,
              onSignedFallback: (signer) => { signedAs = signer; },
              deadlineMs: 15000,
              // A body that is not JSON still has a size.
              tolerateUnparsedSuccessBody: true,
              onBodyText: (body) => { text = body; },
            });
            const tokenEstimate = typeof json?.tokenEstimate === "number" ? json.tokenEstimate : undefined;
            const memoriesIncluded = typeof json?.memoriesIncluded === "number" ? json.memoriesIncluded : undefined;
            bootstrapBytes[agentId] = { bytes: Buffer.byteLength(text, "utf8"), tokenEstimate, memoriesIncluded };
          } catch (e: any) {
            if (e instanceof SignedFallbackOtherAgent) {
              signedAs = e.signer;
              bootstrapNotMeasured[agentId] = `not measured: needs admin credentials (signed as ${e.signer})`;
              continue;
            }
            // A refusal with no signed fallback ends the command (flair#3232): no
            // request goes out for the remaining agents.
            if (e instanceof InstanceGuardRefusal) {
              console.error(`Error: ${e.message}`);
              process.exit(1);
            }
            bootstrapBytes[agentId] = e instanceof ApiHttpError
              ? { bytes: Buffer.byteLength(text, "utf8"), error: `HTTP ${e.status}` }
              : { bytes: 0, error: e?.message ?? String(e) };
          }
        }
      }
    }

    if (opts.json) {
      const out: Record<string, any> = { healthy, url: baseUrl, flairVersion: __pkgVersion, ...healthData };
      if (localWarnings.length > 0) {
        out.warnings = [
          ...localWarnings,
          ...(Array.isArray(healthData?.warnings) ? healthData.warnings : []),
        ];
      }
      if (opts.bootstrap) out.bootstrapBytes = bootstrapBytes;
      if (Object.keys(bootstrapNotMeasured).length > 0) out.bootstrapNotMeasured = bootstrapNotMeasured;
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    // Human-readable verbose render.
    const uptimeSec = healthData?.uptimeSeconds;
    let uptimeStr = "";
    if (uptimeSec != null) {
      const d = Math.floor(uptimeSec / 86400);
      const h = Math.floor((uptimeSec % 86400) / 3600);
      const m = Math.floor((uptimeSec % 3600) / 60);
      uptimeStr = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
    }
    const pid = healthData?.pid ?? "?";

    console.log(`Flair v${__pkgVersion} — running (PID ${pid}${uptimeStr ? `, uptime ${uptimeStr}` : ""})`);
    console.log(`URL: ${baseUrl}`);

    const memories = healthData?.memories;
    if (memories) {
      console.log("\n═══ Memory ═══════════════════════════════════════");
      console.log(`Total:        ${memories.total}`);
      console.log(`Breakdown:    ${memories.withEmbeddings ?? 0} embedded, ${memories.hashFallback ?? 0} hash-fallback`);
      if (memories.modelCounts && memories.total > 0) {
        const entries = Object.entries(memories.modelCounts as Record<string, number>)
          .filter(([, n]) => n > 0)
          .sort((a, b) => b[1] - a[1]);
        for (const [k, n] of entries) {
          const pct = ((n / memories.total) * 100).toFixed(1);
          console.log(`  ${escapeTerminalText(k).padEnd(28)} ${String(n).padStart(6)}  (${pct}%)`);
        }
      }
      if (memories.byDurability) {
        const d = memories.byDurability;
        console.log(`Durability:   ${d.permanent ?? 0} permanent / ${d.persistent ?? 0} persistent / ${d.standard ?? 0} standard / ${d.ephemeral ?? 0} ephemeral`);
      }
      console.log(`Archived:     ${memories.archived ?? 0}`);
      console.log(`Expired:      ${memories.expired ?? 0}`);
      if (healthData?.lastWrite) console.log(`Last write:   ${relativeTime(healthData.lastWrite)} (${escapeTerminalText(String(healthData.lastWrite))})`);
    }

    const bm25DeepLine = formatBm25StatusLine(healthData?.bm25);
    if (bm25DeepLine) console.log(`BM25 index:   ${escapeTerminalText(bm25DeepLine)}`);

    const agents = healthData?.agents;
    if (agents) {
      if (agents.count > 0) {
        console.log("\n═══ Agents ═══════════════════════════════════════");
        console.log(`Total:        ${agents.count}`);
        if (Array.isArray(agents.names) && agents.names.length > 0) {
          console.log(`Names:        ${agents.names.map((n: string) => escapeTerminalText(n)).join(", ")}`);
        }
        if (Array.isArray(agents.perAgent) && agents.perAgent.length > 0) {
          const idW = Math.max(2, ...agents.perAgent.map((r: any) => escapeTerminalText(String(r.id ?? "")).length));
          console.log(`\n  ${"id".padEnd(idW)}  memories  hash_fb  24h  last_write`);
          for (const r of agents.perAgent) {
            const known = typeof r.memoryCount === "number";
            const fb = !known ? "unknown" : typeof r.hashFallback === "number" ? String(r.hashFallback) : "—";
            const w24 = !known ? "unknown" : typeof r.writes24h === "number" ? String(r.writes24h) : "—";
            const mems = known ? String(r.memoryCount).padStart(8) : "unknown".padStart(8);
            const lastWrite = known ? relativeTime(r.lastWriteAt) : "unknown";
            console.log(
              `  ${escapeTerminalText(String(r.id ?? "")).padEnd(idW)}  ${mems}  ${fb.padStart(7)}  ${w24.padStart(3)}  ${lastWrite}`,
            );
          }
        }
      }
      if (agents.unregisteredMemoryAuthors === null) {
        console.log("Unregistered memory owners: unavailable — memory scan did not complete");
      } else if (Array.isArray(agents.unregisteredMemoryAuthors) && agents.unregisteredMemoryAuthors.length > 0) {
        const owners = agents.unregisteredMemoryAuthors.map(
          (r: any) => `${escapeTerminalText(String(r.id ?? ""))} (${r.memoryCount} ${r.memoryCount === 1 ? "memory" : "memories"})`,
        );
        console.log(`Unregistered memory owners: ${owners.join(", ")}`);
      }
    }

    // Bootstrap context section — always printed so users see how to opt in.
    console.log("\n═══ Bootstrap context ═══════════════════════════");
    if (!opts.bootstrap) {
      console.log("  (not measured — pass --bootstrap to fetch per-agent context bytes)");
    } else if (Object.keys(bootstrapBytes).length === 0 && Object.keys(bootstrapNotMeasured).length === 0) {
      console.log("  (no agents found, or admin pass missing — see HDB_ADMIN_PASSWORD)");
    } else {
      if (signedAs !== undefined) {
        console.log(`  Limited to ${escapeTerminalText(signedAs)}'s own bootstrap: the admin password was refused, and requests are signed as ${escapeTerminalText(signedAs)}.`);
      }
      const ids = [...Object.keys(bootstrapBytes), ...Object.keys(bootstrapNotMeasured)];
      const idW = Math.max(5, ...ids.map((id) => id.length));
      console.log(`  ${"agent".padEnd(idW)}  ${"bytes".padStart(9)}  ${"~tokens".padStart(7)}  ${"mems".padStart(4)}  status`);
      // Sort by bytes desc so heaviest bootstraps surface first.
      const sortedEntries = Object.entries(bootstrapBytes).sort(
        (a, b) => (b[1].bytes ?? 0) - (a[1].bytes ?? 0),
      );
      for (const [agentId, info] of sortedEntries) {
        const bytesStr = info.error ? "error" : humanBytes(info.bytes);
        const tok = info.tokenEstimate != null ? String(info.tokenEstimate) : "—";
        const mems = info.memoriesIncluded != null ? String(info.memoriesIncluded) : "—";
        const status = info.error ? escapeTerminalText(info.error.slice(0, 40)) : "ok";
        console.log(`  ${escapeTerminalText(agentId).padEnd(idW)}  ${bytesStr.padStart(9)}  ${tok.padStart(7)}  ${mems.padStart(4)}  ${status}`);
      }
      for (const [agentId, reason] of Object.entries(bootstrapNotMeasured)) {
        console.log(`  ${escapeTerminalText(agentId).padEnd(idW)}  ${"—".padStart(9)}  ${"—".padStart(7)}  ${"—".padStart(4)}  ${escapeTerminalText(reason)}`);
      }
    }

    if (healthData?.relationships) {
      const r = healthData.relationships;
      console.log("\n═══ Relationships ═══════════════════════════════");
      console.log(`Total:        ${r.total} (${r.active} active)`);
    }

    if (healthData?.soul && healthData.soul.total > 0) {
      const s = healthData.soul;
      console.log("\n═══ Soul ═════════════════════════════════════════");
      console.log(`Total:        ${s.total} entries`);
      const entries = sortSoulKeyEntries(s.byKey ?? {});
      if (entries.length > 0) {
        console.log(`Keys:         ${entries.map(([k, n]: [string, number]) => `${n} ${escapeTerminalText(k)}`).join(" / ")}`);
      }
    } else if (typeof healthData?.soulEntries === "number" && healthData.soulEntries > 0) {
      console.log("\n═══ Soul ═════════════════════════════════════════");
      console.log(`Total:        ${healthData.soulEntries} entries`);
    }

    if (healthData?.rem) {
      const r = healthData.rem;
      console.log("\n═══ REM ══════════════════════════════════════════");
      console.log(`Last light:        ${relativeTime(r.lastLightAt)}`);
      console.log(`Last rapid:        ${relativeTime(r.lastRapidAt)}`);
      console.log(`Last restorative:  ${relativeTime(r.lastRestorativeAt)}`);
      const nightly = r.nightlyEnabled === true ? "enabled" : r.nightlyEnabled === false ? "disabled" : "unknown (check on its host: flair rem nightly status)";
      console.log(`Nightly:           ${nightlyElsewhere(r) ?? nightly}`);
      if (r.lastNightlyAt) console.log(`Last nightly:      ${relativeTime(r.lastNightlyAt)} (${escapeTerminalText(String(r.lastNightlyAt))})${nightlyEnding(r)}`);
      if (typeof r.pendingCandidates === "number") console.log(`Pending candidates: ${r.pendingCandidates}`);
      const ds = distillationStaleness(r);
      if (typeof r.pendingCandidates === "number" || ds.lastDistilledAt || ds.stale) {
        const base = ds.lastDistilledAt ? `${relativeTime(ds.lastDistilledAt)} (${escapeTerminalText(ds.lastDistilledAt)})` : "not observed";
        console.log(`Last distilled:     ${base} (server-local log tail)${ds.stale ? DISTILL_STALE_HINT : ""}`);
      }
    }

    if (healthData?.federation) {
      const f = healthData.federation;
      console.log("\n═══ Federation ═══════════════════════════════════");
      if (f.instance) console.log(`Instance:     ${escapeTerminalText(String(f.instance.id ?? ""))} (${escapeTerminalText(String(f.instance.role ?? "—"))}, ${escapeTerminalText(String(f.instance.status ?? "—"))})`);
      if (f.peers) {
        const unknown = Number(f.peers.unknown ?? 0);
        const unknownBit = unknown > 0 ? `, ${unknown} unknown` : "";
        console.log(`Peers:        ${f.peers.total} total (${f.peers.connected} connected, ${f.peers.disconnected} down, ${f.peers.revoked} revoked${unknownBit})`);
      }
      if (typeof f.pendingTokens === "number" && f.pendingTokens > 0) console.log(`Pairing:      ${f.pendingTokens} unconsumed token(s)`);
      if (Array.isArray(f.peerList) && f.peerList.length > 0) {
        const idW = Math.max(4, ...f.peerList.map((p: any) => escapeTerminalText(String(p.id ?? "")).length));
        console.log(`\n  ${"peer".padEnd(idW)}  ${"role".padEnd(5)}  ${"status".padEnd(13)}  ${"liveness".padEnd(13)}  last_sync`);
        for (const p of f.peerList) {
          console.log(`  ${escapeTerminalText(String(p.id ?? "")).padEnd(idW)}  ${escapeTerminalText(String(p.role ?? "—")).padEnd(5)}  ${escapeTerminalText(String(p.status ?? "—")).padEnd(13)}  ${escapeTerminalText(String(p.liveness ?? "—")).padEnd(13)}  ${p.lastSyncAt ? `${relativeTime(p.lastSyncAt)} (${escapeTerminalText(String(p.lastSyncAt))})` : "never"}`);
        }
      }
    } else {
      console.log("\n═══ Federation ═══════════════════════════════════");
      console.log("  not configured");
    }

    if (healthData?.oauth) {
      const o = healthData.oauth;
      console.log("\n═══ OAuth / IdP ══════════════════════════════════");
      console.log(`Clients:       ${o.clients}`);
      console.log(`IdP configs:   ${o.idpConfigs}`);
      console.log(`Active tokens: ${o.activeTokens}`);
      if (Array.isArray(o.clientList) && o.clientList.length > 0) {
        console.log(`\n  Clients:`);
        for (const c of o.clientList) {
          console.log(`    ${escapeTerminalText(String(c.id ?? ""))}  ${escapeTerminalText(String(c.name ?? "—"))}  ${escapeTerminalText(String(c.registeredBy ?? "—"))}  ${escapeTerminalText(String(c.createdAt ?? "—"))}`);
        }
      }
    }

    if (healthData?.bridges) {
      const b = healthData.bridges;
      console.log("\n═══ Bridges ══════════════════════════════════════");
      if (Array.isArray(b.installed) && b.installed.length > 0) console.log(`Installed:    ${b.installed.map((n: string) => escapeTerminalText(n)).join(", ")}`);
      if (b.lastImport) console.log(`Last import:  ${relativeTime(b.lastImport)}`);
      if (b.lastExport) console.log(`Last export:  ${relativeTime(b.lastExport)}`);
    }

    if (healthData?.disk) {
      const d = healthData.disk;
      console.log("\n═══ Disk ═════════════════════════════════════════");
      console.log(`Data:         ${escapeTerminalText(String(d.dataDir ?? ""))} — ${humanBytes(d.dataBytes ?? 0)}`);
      console.log(`Snapshots:    ${escapeTerminalText(String(d.snapshotDir ?? ""))} — ${humanBytes(d.snapshotBytes ?? 0)}`);
      console.log(`Total:        ${humanBytes((d.dataBytes ?? 0) + (d.snapshotBytes ?? 0))}`);
    }

    const warnings: Array<{ level: string; message: string }> = [
      ...localWarnings,
      ...(Array.isArray(healthData?.warnings) ? healthData.warnings : []),
    ];
    if (warnings.length > 0) {
      console.log("\n═══ Warnings ═════════════════════════════════════");
      for (const w of warnings) console.log(`  ${w.level === "warn" ? "⚠" : "ℹ"} ${escapeTerminalText(w.message)}`);
    } else {
      console.log("\n✅ no warnings");
    }
  });

}
